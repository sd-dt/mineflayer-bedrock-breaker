'use strict';
/**
 * 破基岩用到的方块 / 朝向 / 放置 / 方案搜索等纯逻辑。
 * 只依赖 vec3，不依赖任何 yamb 内部模块。
 */
const { Vec3 } = require('vec3');

/** 6 个朝向（与协议方向枚举顺序一致） */
const DIRS = [
    { name: 'down', d: new Vec3(0, -1, 0) },
    { name: 'up', d: new Vec3(0, 1, 0) },
    { name: 'north', d: new Vec3(0, 0, -1) },
    { name: 'south', d: new Vec3(0, 0, 1) },
    { name: 'west', d: new Vec3(-1, 0, 0) },
    { name: 'east', d: new Vec3(1, 0, 0) }
];

/** 有效作业距离：脚到方块中心超过这个值服务端就不再受理放置/挖掘 */
const REACH = 3.0;

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function vec(p) {
    return new Vec3(p.x, p.y, p.z);
}

function nameOf(b) {
    return String((b && b.name) || '').replace(/^minecraft:/, '');
}

function blockAt(bot, p) {
    try {
        return bot.blockAt(p);
    }
    catch (e) {
        return null;
    }
}

/** 可替换（空气/草/水等），水与岩浆不算可放置目标 */
function isReplaceable(b) {
    if (!b)
        return false;
    if (b.boundingBox !== 'empty')
        return false;
    return !/water|lava/.test(String(b.name || ''));
}

/** 完整碰撞方块 */
function isSolid(b) {
    return !!b && b.boundingBox === 'block';
}

/** 这个格子旁边有没有实心方块可以当放置面 */
function hasSolidNeighbor(bot, p) {
    for (const d of DIRS) {
        if (isSolid(blockAt(bot, p.plus(d.d))))
            return true;
    }
    return false;
}

function isAirName(n) {
    return /^(air|cave_air|void_air)$/.test(String(n || ''));
}

/** 协议方向枚举：0=down 1=up 2=north(-z) 3=south(+z) 4=west(-x) 5=east(+x) */
function faceIndexOf(v) {
    if (v.y > 0) return 1;
    if (v.y < 0) return 0;
    if (v.z < 0) return 2;
    if (v.z > 0) return 3;
    if (v.x < 0) return 4;
    if (v.x > 0) return 5;
    return 1;
}

/**
 * 直接发 look 包，让服务端把玩家朝向设为 d 方向。
 * 用于同一 tick 内给多个活塞分别指定朝向（不能 await，否则跨 tick）。
 */
function lookPacketFor(bot, d) {
    let yaw = 0;
    let pitch = 0;
    if (d.y > 0)
        pitch = -90;
    else if (d.y < 0)
        pitch = 90;
    else
        yaw = Math.atan2(-d.x, d.z) * 180 / Math.PI;
    try {
        bot._client.write('look', { yaw, pitch, flags: 0 });
    }
    catch (e) { /* 忽略 */ }
}

/**
 * 按参考模组的方式发包放置：
 *  location = 目标格（空气），direction = side（目标格朝向支撑方块的反方向），
 *  视线朝 -side —— 服务端据此把活塞朝向设为 side。
 * item 由调用方从背包解析后传入（本模块不关心物品检索）。
 */
async function placeWithSide(bot, dest, side, item, itemName, expect) {
    if (!item)
        return { ok: false, reason: '背包里没有 ' + itemName };
    // 手里已经是目标物品就不换手（省一包 + 一次等待）
    const heldItem = bot.heldItem;
    if (!heldItem || heldItem.type !== item.type) {
        try {
            await bot.equip(item, 'hand');
            await sleep(40);
        }
        catch (e) {
            return { ok: false, reason: '装备 ' + itemName + ' 失败' };
        }
    }
    // 被点击的支撑方块：协议 location 是「被点的那一格」，direction 是它朝向目标格的那一面；
    // 如果把空气目标格发成 location，服务端会整包丢弃。
    const refPos = dest.minus(side);
    const ref = blockAt(bot, refPos);
    if (!ref || isAirName(ref.name))
        return { ok: false, reason: `目标 ${dest.x},${dest.y},${dest.z} 旁边没有可点击的支撑方块` };
    // 视线朝 -side：服务端按「看向的反方向」决定活塞朝向
    try {
        const eyeH = bot.entity.height ? bot.entity.height * 0.9 : 1.62;
        await bot.lookAt(bot.entity.position.offset(0, eyeH, 0).plus(side.scaled(-1)), true);
    }
    catch (e) { /* 忽略 */ }
    try {
        // mineflayer 只在它记录的「上次朝向」变化时才发 look 包；爆发阶段直接发过 look 包，
        // 会让它记录的朝向和服务端真实朝向脱节，于是这里被跳过、活塞朝错方向。显式补发一次。
        const yawDeg = ((Math.PI - bot.entity.yaw) * 180 / Math.PI) % 360;
        const pitchDeg = -bot.entity.pitch * 180 / Math.PI;
        bot._client.write('look', { yaw: yawDeg, pitch: pitchDeg, flags: 0 });
        // 视线包和放置包同一 tick 连发，服务端按到达顺序处理
        bot._client.write('block_place', {
            hand: 0,
            location: refPos,
            direction: faceIndexOf(side),
            cursorX: 0.5,
            cursorY: 0.5,
            cursorZ: 0.5,
            insideBlock: false,
            worldBorderHit: false,
            sequence: 0
        });
    }
    catch (e) {
        return { ok: false, reason: '放置发包失败：' + e.message };
    }
    for (let i = 0; i < 20; i++) {
        await sleep(35);
        const b = blockAt(bot, dest);
        if (b && !isAirName(b.name)) {
            if (expect && !expect.test(nameOf(b)))
                return { ok: false, reason: `${itemName} 位置上出现了 ${nameOf(b)}` };
            return { ok: true, block: b, item };
        }
    }
    return { ok: false, reason: itemName + ' 没有放上去' };
}

/** 任意实心邻居作为支撑放置（用于粘液块、垫脚方块） */
async function placeAny(bot, dest, item, itemName, expect) {
    for (const d of DIRS) {
        const neighbor = blockAt(bot, dest.plus(d.d));
        if (!isSolid(neighbor))
            continue;
        const r = await placeWithSide(bot, dest, d.d.scaled(-1), item, itemName, expect);
        if (r.ok)
            return r;
    }
    return { ok: false, reason: itemName + ' 找不到支撑面' };
}

/** 瞬破方块（效率5+急迫2 时活塞/火把/粘液块都是一瞬间） */
async function instantBreak(bot, pos) {
    const b = blockAt(bot, pos);
    if (!b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air')
        return true;
    try {
        // 破坏不需要转视线：START + STOP 同一 tick 直接发完
        bot._client.write('block_dig', { status: 0, location: pos, face: 1 });
        bot._client.write('block_dig', { status: 2, location: pos, face: 1 });
    }
    catch (e) {
        return false;
    }
    for (let i = 0; i < 10; i++) {
        await sleep(35);
        const cur = blockAt(bot, pos);
        if (!cur || cur.name === 'air' || cur.name === 'cave_air')
            return true;
    }
    return false;
}

function distToCell(bot, p) {
    return bot.entity.position.distanceTo(p.offset(0.5, 0.5, 0.5));
}

/** 眼睛到方块中心的距离：服务端 reach 是按眼睛算的，脚算会高估 0.4~0.5 格 */
function reachOf(bot, p) {
    return bot.entity.position.offset(0, 1.62, 0).distanceTo(p.offset(0.5, 0.5, 0.5));
}

/** 放置点不能是 bot 自己站着的两格 */
function isBotCell(bot, p) {
    const feet = bot.entity.position.floored();
    return p.equals(feet) || p.equals(feet.offset(0, 1, 0));
}

/** 目标格是不是 bot 脚下踩着的方块（挖掉会直接掉下去） */
function isUnderBot(bot, p) {
    const feet = bot.entity.position.floored();
    return p.x === feet.x && p.z === feet.z && p.y === feet.y - 1;
}

/**
 * 发一个放置包。dest 是「要放置出来的那一格」，side 是支撑块指向 dest 的方向。
 * 活塞朝向由服务端按「玩家看向的反方向」决定，所以只有活塞需要额外发 look；
 * 粘液块/火把的朝向由被点击的面决定，不用 look。
 */
function sendPlace(bot, dest, side, lookDir) {
    const refPos = dest.minus(side);
    if (lookDir)
        lookPacketFor(bot, lookDir);
    bot._client.write('block_place', {
        hand: 0,
        location: refPos,
        direction: faceIndexOf(side),
        cursorX: 0.5,
        cursorY: 0.5,
        cursorZ: 0.5,
        insideBlock: false,
        worldBorderHit: false,
        sequence: 0
    });
}

/** dest 旁边找一块实心方块当放置面，返回 side（支撑块 -> dest 的方向） */
function sideToPlaceOn(bot, dest) {
    for (const d of DIRS) {
        if (isSolid(blockAt(bot, dest.plus(d.d))))
            return d.d.scaled(-1);
    }
    return null;
}

/**
 * 为基岩 T 找一个可执行方案。
 * D: T -> 活塞的方向；F: 活塞朝向（活塞头不能落在 T）；
 * E: 活塞 -> 火把方向；G: 火把朝向（火把底座 base = torchPos - G）。
 */
function findScheme(bot, T, bannedD) {
    let best = null;
    for (const D of DIRS) {
        // 失败过一次的方向不再用：换方向才有机会成功，原样重试必然再失败
        if (bannedD && bannedD.has(D.name))
            continue;
        const pistonPos = T.plus(D.d);
        if (!isReplaceable(blockAt(bot, pistonPos)))
            continue;
        for (const F of DIRS) {
            if (F.d.equals(D.d.clone().scale(-1)))
                continue;
            const headPos = pistonPos.plus(F.d);
            if (!isReplaceable(blockAt(bot, headPos)))
                continue;
            const refPiston = pistonPos.minus(F.d);
            for (const E of DIRS) {
                // 红石火把不给上方方块供电，火把在活塞正上方时活塞不会弹出
                if (E.name === 'up')
                    continue;
                if (E.d.equals(F.d) || E.d.equals(D.d))
                    continue;
                const torchPos = pistonPos.plus(E.d);
                if (torchPos.equals(headPos) || torchPos.equals(T))
                    continue;
                if (!isReplaceable(blockAt(bot, torchPos)))
                    continue;
                for (const G of DIRS) {
                    if (G.name === 'down')
                        continue;
                    const base = torchPos.minus(G.d);
                    if (base.equals(pistonPos) || base.equals(headPos) || base.equals(T))
                        continue;
                    // base 是火把的底座：本来就实心最省事；是空气时先用圆石补一块支撑
                    let needSupport = false;
                    if (isSolid(blockAt(bot, base))) {
                        needSupport = false;
                    }
                    else if (isReplaceable(blockAt(bot, base)) && G.name !== 'up') {
                        // 补底座本身也要有能点击的实心面，否则一定放不上
                        if (!hasSolidNeighbor(bot, base))
                            continue;
                        needSupport = true;
                    }
                    else {
                        continue;
                    }
                    // 活塞 / 火把 / 底座都要够得到，且不能压在 bot 自己身上
                    const reach = Math.max(distToCell(bot, pistonPos), distToCell(bot, torchPos), distToCell(bot, base));
                    if (reach > REACH)
                        continue;
                    if (isBotCell(bot, pistonPos) || isBotCell(bot, torchPos) || isBotCell(bot, base))
                        continue;
                    const solidRef = isSolid(blockAt(bot, refPiston));
                    const score = reach + (needSupport ? 0.5 : 0) + (solidRef ? 0 : 0.3) + (D.name === 'down' ? 2 : 0);
                    if (!best || score < best.score) {
                        best = {
                            T, D, F, E, G,
                            pistonPos,
                            headPos,
                            torchPos,
                            basePos: base,
                            refPiston,
                            needSupport,
                            score
                        };
                    }
                }
            }
        }
    }
    return best;
}

/** 两个方案的活塞/火把/底座格子是否冲突 */
function schemeConflicts(group, s) {
    const key = (p) => `${p.x},${p.y},${p.z}`;
    const used = new Set();
    for (const g of group) {
        for (const c of [g.pistonPos, g.headPos, g.torchPos, g.basePos])
            used.add(key(c));
    }
    for (const c of [s.pistonPos, s.headPos, s.torchPos, s.basePos]) {
        if (used.has(key(c)))
            return true;
    }
    return false;
}

/** 残骸方块名（活塞/活塞头/火把/粘液块） */
function isDebrisName(n) {
    return /^(piston|piston_head|moving_piston|redstone_torch|redstone_wall_torch|slime_block)$/.test(String(n || ''));
}

module.exports = {
    DIRS,
    REACH,
    sleep,
    vec,
    nameOf,
    blockAt,
    isReplaceable,
    isSolid,
    hasSolidNeighbor,
    isAirName,
    faceIndexOf,
    lookPacketFor,
    placeWithSide,
    placeAny,
    instantBreak,
    distToCell,
    reachOf,
    isBotCell,
    isUnderBot,
    sendPlace,
    sideToPlaceOn,
    findScheme,
    schemeConflicts,
    isDebrisName
};
