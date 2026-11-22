# mineflayer-bedrock-breaker

> ## ⚠️ 测试版（Beta）——未完成、不稳定
>
> - 本包为**实验性提取版**，功能未完整验证，可能随时改动接口或行为；
> - 实际只在 **1.21.x + 特定服务器（Paper 系、需要急迫 II 信标）** 上跑过，其他版本 / 服务端不保证可用；
> - 已知不稳定点：
>   - 偶发「服务端未触发」（基岩未被删除）；
>   - 偶发因服务器 `chat_command_signed` 解码失败被踢；
>   - 未安装 `mineflayer-pathfinder` 时寻路为简化实现（长距离可能走不到）；
> - **自动取货与 `/home`、`/tpa` 回场属于服内特性，默认关闭，开启前请自行确认服务端允许。**
> - **禁止用于生产 / 自动化挂机，仅供测试与研究。**

把「自动破基岩」从 yamb 插件里剥离出来的独立包。只依赖 `mineflayer`（运行时传入 bot）与 `vec3`，不依赖任何 yamb 内部模块。寻路依赖 `mineflayer-pathfinder` 作为**可选依赖**：装了就用它的 A*，没装则静默退化为包内直线行走。

---

## 原理

核心是 Minecraft 活塞「瞬破（instant break）」套路，与源实现一致：

1. 扫描区域内所有基岩，按距离从近到远排序。
2. 站到交互距离内，为每块基岩搜索放置方案：活塞贴在基岩某一侧，活塞头不能落在基岩格；红石火把放在活塞侧面给它供电；火把需要一个底座（实心方块，或是先放一块粘液块 / 圆石补支撑）。
3. 按依赖顺序搭台：**粘液块底座 → 红石火把（通电）→ 活塞**。活塞朝向由服务端按「玩家视线反方向」决定，因此每次放活塞前都会补发 look 包。
4. 活塞弹出后，在同一个 tick 内瞬破活塞、并立刻朝基岩方向重新放置活塞：新活塞占据基岩所在格，服务端删除原基岩。
5. 一批最多同时处理 4 块基岩（`batchMax`），批内活塞放置间隔 45ms（`pistonGapMs`），避免服务端丢包。爆发没生效时会就地补发一次，仍失败则按「换一个方向」重试。
6. 每批开工前先清扫现场残留（活塞 / 活塞头 / 火把 / 粘液块）；清理阶段把这些残骸瞬破回收。

几个从源码保留的关键行为：

- 只处理**眼距够得着**的目标：组内筛选和爆发前复检都用 `reachOf <= REACH`（`REACH = 3.0` 脚距）；够不着的留到下一批，不计失败。
- 每块基岩最多 4 次机会（`maxRetries` 默认 3）；所有失败原因统一重试，不再对「放置方案 / 过不去 / 急迫」只给 1 次。
- 走位用逐格贴地走（`stepWalkTo`）：同层优先、可上一格台阶、可向下 1~3 格；短按前进降速，避免冲过头或踩空；南北朝向用 `atan2(-dx, -dz)` 换算。
- 当前站位找不到方案时：先换站位（每目标最多 4 个）重算，仍不行就放一块粘液块给活塞补「点击面」后立刻重算，最后才计失败。
- 每轮确保背包至少 3 个空格子：多余材料（活塞/火把/粘液块每种留 2 组）存进潜影盒，不够再丢明确垃圾，给磁铁吸取掉落物留空间。
- 失败过的活塞方向会被拉黑，重试时换方向。
- `stepOffBedrock`：脚下正好是要挖的基岩时，先侧移一格；候选方向按「离选区中心更近」优先。
- 每批结束都会把粘液块底座挖回，不复用（避免客户端未同步导致下一批整批被拒）。

---

## 安装

```bash
npm install mineflayer vec3
# 可选，强烈建议：装了就用 A* 寻路，不装也能跑
npm install mineflayer-pathfinder
```

本包尚未发布到 npm，当前把目录放到项目里直接引用即可：

```js
const { BedrockBreaker } = require('./bedrock-standalone/src/bedrock');
```

`package.json` 的依赖只有 `mineflayer` 与 `vec3`；`mineflayer-pathfinder` 放在 `optionalDependencies` 里，装了更好，不装也会静默退化（`require` 失败不会影响本包加载）。附魔名 / 物品名解析会优先用 `bot.registry`，解析不到时再尝试 `minecraft-data`（它是 mineflayer 的传递依赖，属于可选，缺失不影响运行）。

Node.js >= 16。

---

## 快速开始

```js
const mineflayer = require('mineflayer');
const { BedrockBreaker } = require('./src/bedrock');

const bot = mineflayer.createBot({
  host: '127.0.0.1',
  port: 25565,
  username: 'BedrockBot',
  version: '1.21.4',
  auth: 'offline',
});

bot.once('spawn', async () => {
  const bb = new BedrockBreaker(bot, {
    region: { x1: 0, y1: 255, z1: 0, x2: 7, y2: 255, z2: 7 },
    onLog: (msg) => console.log('[bb]', msg),
    onProgress: ({ done, failed, total }) => console.log('[进度]', done, failed, total),
  });

  const result = await bb.run();
  console.log(result); // { done, failed, elapsedMs, rate, ... }
});
```

完整可跑示例见 `example.js`：

```bash
node example.js 127.0.0.1 25565 BedrockBot 1.21.4 0 255 0
```

参数依次为 `host port username version baseX baseY baseZ`，区域固定为 `(baseX..baseX+7, baseY, baseZ..baseZ+7)` 的 8×8 单层。

---

## API

### `new BedrockBreaker(bot, options)`

| 参数 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `region` | `{x1,y1,z1,x2,y2,z2}` | **必填** | 处理范围（闭区间，自动取 min/max）。体积上限 8192 格，一次建议 8×8 以内。 |
| `batchMax` | `number` | `4` | 一批同时处理的基岩数上限，还会被「活塞数 / 2」「火把数」进一步限制。 |
| `pistonGapMs` | `number` | `45` | 批内两次活塞放置的间隔（毫秒）。 |
| `maxRetries` | `number` | `3` | 同格失败后的最大重试次数（总尝试次数 = `maxRetries + 1`）；结构性失败固定只再试 1 次。 |
| `onLog` | `(msg: string) => void` | `() => {}` | 日志回调，所有内部诊断都走这里。 |
| `onProgress` | `({done, failed, total}) => void` | `null` | 进度回调，每批结束和收尾时触发。 |
| `onDeath` | `({cause, void?, position?}) => void` | `null` | bot 死亡 / 掉虚空时触发。只有 `recovery.enabled` 时本包才会执行 `/home`、`/tpa`，否则回场需自行处理。 |
| `onOutOfRegion` | `({distance, region?, target?, reason}) => void` | `null` | bot 离现场太远（开局 > 48 格，或运行中距目标 > 64 格）时触发。`recovery` 关闭时本包会先尝试本地走回，失败则中止。 |
| `respawnWaitMs` | `number` | `4000` | 检测到死亡后等待多久再继续（未开启 `recovery` 时使用）。 |
| `foodItem` | `string` | `'golden_carrot'` | 饱食度 ≤ 6 时自动进食的物品名。 |
| `recovery` | `{enabled, homeName, anchorBot, maxTries}` | `{enabled:false, homeName:'1', anchorBot:null, maxTries:2}` | 服内回场：`/home <homeName>` → `/tpa <anchorBot>`。**默认关闭**。 |
| `restock` | `{enabled, chestPos, radius, homeName, items}` | `{enabled:false, chestPos:null, radius:8, homeName:null, items:{piston:64, redstone_torch:16, slime_block:8}}` | 材料不足时去箱子自动补货。**默认关闭**。 |

构造函数会通过 `onLog` 打印一行 `⚠️ Beta 版本，未完成、不稳定，仅供测试`。

#### `recovery`（服内回场，默认关闭）

```js
recovery: {
  enabled: true,
  homeName: '1',        // /home <name>，传 null 可跳过
  anchorBot: 'AnchorBot',  // /tpa <anchorBot>，建议放一个常驻现场的 bot 或小号
  maxTries: 2,
}
```

- 触发：死亡（先等 respawn 完成）之后、以及距区域 > 48 格（含开局与运行中）时；
- 顺序：`/home <homeName>` → 等 2.5s 检查是否回场 → `/tpa <anchorBot>` × `maxTries`（每次等 6s）；
- 本端只发 `/tpa`，`tpaccept` 由对方 bot / 玩家完成；全部失败会通过 `onLog` 报「回场失败」，随后退回本地走回；
- 所有命令都走 `bot.chat('/home ...')`。需要服务端允许 `/home` 与 `/tpa`。

#### `restock`（自动取货，默认关闭）

```js
restock: {
  enabled: true,
  chestPos: { x: 100, y: 64, z: 200 }, // 可选；不给则在 radius 内找最近的箱子
  radius: 8,
  homeName: '1',                       // 可选：先去 /home 再取货
  items: { piston: 64, redstone_torch: 16, slime_block: 8 },
}
```

- 触发：一批开始前（以及开局）检测到材料不足且 `restock.enabled`；
- 流程：可选 `/home <homeName>` → 寻路到 `chestPos`（或半径内最近的箱子 / 木桶）→ 开箱 → 按 `items` 缺多少取多少（直接按组取，不够则整盒拿走含该物品的潜影盒）→ 关箱；
- 取完若距工作区 > 48 格且 `recovery.enabled`，会走一次回场流程；否则由主循环的「距目标过远」分支走回；
- 仍不够时返回 `error: '材料不足（取货后仍缺 活塞 x/2、…）'`。

### `await bb.run()`

执行破基岩，返回：

```js
{
  done,       // 成功破坏的基岩数
  failed,     // 失败的基岩数
  elapsedMs,  // 总耗时（毫秒）
  rate,       // 块/秒
  stopped,    // 是否被 stop() 中止
  failures,   // 失败明细（最多 8 条）
  error,      // 仅在提前结束（环境不满足 / 材料不足 / 区域无基岩等）时存在
}
```

同一个实例不允许并发调用；需要中止时调用 `bb.stop()`，循环会在下一个检查点退出。

### `bb.stop()`

请求中止当前 `run()` / `sweep()`。可在任意时刻调用（例如 SIGINT、外部看门狗）。

### `await bb.sweep()`

可选的收尾方法：把区域内残留的活塞 / 活塞头 / 红石火把 / 粘液块清掉，返回 `{ done, remaining, found }`。异常中断后可用它保证现场不留东西。

---

## 材料与前置条件

以下都是从源码里读出来的事实，缺一不可：

- **急迫 II（信标）**：本包只有「瞬破」路径。`burstBatch` 进入时会检查 `hasHaste2`，没有急迫 II 会直接把整批判失败（`缺少急迫 II`），**不会**自动退化成慢速挖掘。信标效果可能是无限时长，不校验剩余时间。
- **镐子**：钻石镐或下界合金镐，且**效率 5**（`pickaxeStatus` 校验）。开跑前就会检查，不满足直接返回 `error`。
- **消耗品**：
  - 活塞：破 1 块基岩约消耗 2 个（放置 1 + 重放 1）；
  - 红石火把：每块基岩 1 支（结束后回收）；
  - 粘液块：作为火把底座支撑，方案需要时消耗 1 块（结束后回收）。
  - 至少要有 2 个活塞、1 支火把、1 块粘液块才能开始。
- **目标层**：建议 **y=255 的单层基岩**。更深的基岩四面被包，物理上放不下活塞，脚本会一直报「找不到放置方案」。
- **站位**：如果脚下正好是要挖的基岩，会先侧移一格再动手；否则挖掉直接掉虚空。
- **区域大小**：一次建议 8×8 以内，脚本会自动分批（每批 ≤ `batchMax`，默认 4）。
- **快捷栏**：会自动把镐 / 活塞 / 火把 / 粘液块整理到快捷栏（0~8 槽）。整理依赖「在背包里右键潜影盒打开窗口」这一服务端特性；没有潜影盒或服务端不支持时会退化到常规 `moveSlotItem` 整理。
- **饥饿**：饱食度 ≤ 6 时会自动吃 `foodItem`（默认金胡萝卜），需要有存货。

---

## 常见问题

**1. 一直提示「站到目标附近也没有急迫 II」**

确认 bot 在信标范围内、信标选的是「急迫 II」（放大器 ≥ 1）。本包不会自己搭信标，也不会慢速挖。

**2. 提示「基岩未被删除（服务端未触发）」**

瞬破偶发失败，属于已知不稳定点。脚本会先就地补发一次，再换活塞方向重试。可尝试：确认 bot 已落地（空中挖矿速度会被除以 5）、缩短单批数量、确认没有别的插件干扰方块放置。

**3. 偶发被踢，提示 `chat_command_signed` 解码失败**

已知问题，与本包无关（本包不主动发聊天命令），但会导致任务中断。重连后重新调用 `run()` 即可。

**4. bot 走不到目标**

装了 `mineflayer-pathfinder` 时会优先用 A*（限制下落 2 格、禁跑酷）；没装则退化为包内直线行走 + 简单绕行，长距离/复杂地形可能走不到。建议安装 pathfinder，或先用其他方式把 bot 带到目标区域附近（距区域 < 48 格）再执行。

**5. 报「材料不足」**

只统计背包与潜影盒（若服务端能读到盒子内容）。开启 `restock.enabled` 后会自动去箱子补货；补完仍缺会返回 `error: '材料不足（取货后仍缺 …）'`。未开启时请手动确认活塞 ≥ 2、火把 ≥ 1、粘液块 ≥ 1。

**6. 掉进虚空 / 死亡后任务中止**

开启 `recovery.enabled` 后，死亡（等 respawn）或离现场 > 48 格时会自动执行 `/home` → `/tpa` 回场；默认关闭。关闭时也可以自己在 `onDeath` / `onOutOfRegion` 回调里处理（例如用别的传送插件）。

---

## 与 yamb 版的差异（剥离说明）

依赖处理：

| 原依赖 | 处理方式 |
| --- | --- |
| `platform/sleep` | 包内本地 `sleep` |
| `actions/shared/entity-utils`（`walkDirectTo`、`ensurePathfinder`、`teleportToPlayer`） | `src/move.js`：装了 `mineflayer-pathfinder` 走 A*，否则用本地 `bot.look` + `setControlState` 直线走；`teleportToPlayer` 未移植 |
| `actions/shared/pathing`（`gotoSmart`） | `src/move.js`：优先 pathfinder，退化时直线走 + 左右侧移 2 格重试 |
| `platform/bot-registry` | 删除（不再有全局 bot 单例、忙碌锁、锚点 bot 查找） |
| `config/loader` | 删除（配置改为构造函数参数） |

已经加回（都是可选，默认关闭）：

1. **寻路**：`mineflayer-pathfinder` 作为 `optionalDependencies`。可用时 `loadPlugin` 并 `setMovements(new Movements(bot))`，限制 `maxDropDown=2`、禁跑酷；`walkDirectTo` / `gotoSmart` 优先 `bot.pathfinder.goto(new GoalNear(...))`。不可用时静默退化为本地行走，`require('./src/bedrock')` 不会失败。
2. **服内回场**：`recovery.enabled`（默认 `false`）。开启后死亡（等 respawn）或距区域 > 48 格时执行 `/home <homeName>` → 等 2.5s → `/tpa <anchorBot>` × `maxTries`（每次等 6s）。
3. **自动取货**：`restock.enabled`（默认 `false`）。材料不足时到 `chestPos` 或半径内最近的箱子，按 `items` 清单直接取 / 整盒拿走潜影盒，取完可按需回场；仍不够则返回 `error: '材料不足（取货后仍缺 …）'`。

仍然存在、或有意保留的差异：

- **没有慢速挖掘分支**：无急迫 II 时 `burstBatch` 直接判整批失败，不会自动慢速挖。
- **眼距阈值**：`REACH = 3.0`（脚距），组内筛选与爆发前复检一致，不再有 3.6 / 3.65 双阈值。
- **取货细节**：原版取货前会 `/tpahere` 把锚点 bot 拉到身边，本包未移植；`/home`、`/tpa` 只在 `recovery` / `restock.homeName` 开启时使用，不再硬编码 `/home 1`。
- **快捷栏整理**：仍依赖「背包里右键潜影盒打开窗口」这一服务端特性，不支持时会退化到常规 `moveSlotItem`。
- **修了一处原实现 bug**：原 `burstBatch` 的「就地补发」分支引用了未定义的 `isDebris`，必抛 `ReferenceError` 且被吞掉，导致补发从未生效；本包补上了该函数，补发分支现在可用（属于修 bug，不是改算法）。
