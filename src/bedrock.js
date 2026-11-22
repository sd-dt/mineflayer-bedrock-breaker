'use strict';
/**
 * mineflayer-bedrock-breaker —— 自动破基岩（Beta）
 *
 * 只依赖 mineflayer（运行时传入 bot）与 vec3。业务逻辑提取自实际跑通的
 * yamb 插件版，未重新设计算法；去掉了 /home、/tpa、bot 注册表、配置中心，
 * 掉虚空/死亡后的回场改为可选回调。
 *
 * @example
 * const { BedrockBreaker } = require('mineflayer-bedrock-breaker');
 * const bb = new BedrockBreaker(bot, { region: { x1: 0, y1: 255, z1: 0, x2: 7, y2: 255, z2: 7 } });
 * const r = await bb.run();
 */
const { Vec3 } = require('vec3');
const {
    DIRS,
    REACH,
    sleep,
    nameOf,
    blockAt,
    isReplaceable,
    hasSolidNeighbor,
    isDebrisName,
    isBotCell,
    lookPacketFor,
    faceIndexOf,
    sendPlace,
    sideToPlaceOn,
    findScheme,
    schemeConflicts,
    distToCell,
    reachOf,
    isUnderBot
} = require('./geometry');
const {
    countItem,
    slotsFromHotbar,
    arrangeHotbar,
    prepHotbar,
    ensureLoose,
    ensureFreeSlots,
    materialReport,
    pickaxeStatus,
    equipUsablePickaxe,
    envDebug,
    hasHaste2,
    waitForHaste,
    eatIfHungry
} = require('./inventory');
const {
    ensureFloor,
    goNearTarget,
    stepWalkTo,
    pickStandCell,
    stepOffBedrock,
    walkBackTo,
    waitOnGround
} = require('./move');
const { initPathfinder } = require('./pathing');
const { waitRespawn, recoverToRegion } = require('./recovery');
const { restockFromChest } = require('./restock');

const BETA_NOTICE = '⚠️ Beta 版本，未完成、不稳定，仅供测试';

/** 与服务器一致的最大区域体积（与 yamb 版一致） */
const MAX_VOLUME = 8192;

// ───────────────────────────── 批量确认 / 清扫 ─────────────────────────────

/** 统一轮询一批格子是否变成期望方块，返回没变的项 */
async function waitBlocks(bot, exp, ms) {
    const left = new Set(exp);
    const end = Date.now() + ms;
    while (left.size && Date.now() < end) {
        await sleep(20);
        for (const e of [...left]) {
            const b = blockAt(bot, e.pos);
            if (b && e.test(nameOf(b)))
                left.delete(e);
        }
    }
    return [...left];
}

/** 对单个残骸方块发瞬破包；不是残骸就返回 false */
function digDebris(bot, p) {
    if (!isDebrisName(nameOf(blockAt(bot, p))))
        return false;
    bot._client.write('block_dig', { status: 0, location: p, face: 1 });
    bot._client.write('block_dig', { status: 2, location: p, face: 1 });
    return true;
}

/** 等这些残骸方块消失（或超时） */
async function waitDebrisAir(bot, list, ms) {
    const end = Date.now() + ms;
    while (list.length && Date.now() < end) {
        if (!list.some((p) => isDebrisName(nameOf(blockAt(bot, p)))))
            break;
        await sleep(15);
    }
}

/** 活塞周围的火把（含方案里自己放的那支） */
function nearbyTorches(bot, pistonPos) {
    const out = [];
    for (const d of DIRS) {
        const p = pistonPos.plus(d.d);
        const n = nameOf(blockAt(bot, p));
        if (n === 'redstone_torch' || n === 'redstone_wall_torch')
            out.push(p);
    }
    return out;
}

/**
 * 就地清扫残留：上一批没挖干净的活塞/活塞头/火把/粘液块会占住后面的
 * 放置格和火把格，导致越往后失败越多。每批开工前先扫一遍脚下附近。
 */
async function sweepDebris(bot, radius, log) {
    const base = bot.entity.position;
    const cells = [];
    const cx = Math.floor(base.x), cy = Math.floor(base.y), cz = Math.floor(base.z);
    for (let x = cx - radius; x <= cx + radius; x++) {
        for (let y = cy - 1; y <= cy + 2; y++) {
            for (let z = cz - radius; z <= cz + radius; z++) {
                const b = blockAt(bot, new Vec3(x, y, z));
                if (b && isDebrisName(nameOf(b)))
                    cells.push(new Vec3(x, y, z));
            }
        }
    }
    if (!cells.length)
        return 0;
    try {
        const hs = slotsFromHotbar(bot);
        if (hs && hs.pickSlot >= 0)
            bot.setQuickBarSlot(hs.pickSlot);
    }
    catch (e) { /* 忽略 */ }
    // 先掐信号，再挖活塞本体，最后瞬挖其余
    const seenSweep = new Set();
    const digAt = (p) => {
        const k = `${p.x},${p.y},${p.z}`;
        if (seenSweep.has(k))
            return false;
        seenSweep.add(k);
        return digDebris(bot, p);
    };
    for (const p of cells) {
        if (/torch/.test(nameOf(blockAt(bot, p))))
            digAt(p);
    }
    await sleep(130);
    const bodies = cells.filter((p) => /piston/.test(nameOf(blockAt(bot, p))) && distToCell(bot, p) <= 4.3);
    for (const p of bodies)
        bot._client.write('block_dig', { status: 0, location: p, face: 1 });
    if (bodies.length) {
        await sleep(240);
        for (const p of bodies)
            bot._client.write('block_dig', { status: 2, location: p, face: 1 });
    }
    for (const p of cells)
        digAt(p);
    await waitDebrisAir(bot, cells.slice(), 140);
    if (log)
        log(`清扫残留 ${cells.length} 个方块`);
    return cells.length;
}

/**
 * 找不到现成方案时，找一个可以先用粘液块补出来的「活塞点击面」。
 * 活塞必须贴着实心面才放得上；背后是空气时先放一块粘液块，活塞就能放上去，
 * 火把底座的支撑仍由 findScheme 的 needSupport 负责。
 */
function pickSlimeHelper(bot, T, bannedD) {
    let best = null;
    for (const D of DIRS) {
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
            const ref = pistonPos.minus(F.d);
            if (ref.equals(T) || !isReplaceable(blockAt(bot, ref)))
                continue;
            if (!hasSolidNeighbor(bot, ref) || isBotCell(bot, ref))
                continue;
            const reach = Math.max(distToCell(bot, pistonPos), distToCell(bot, ref));
            if (reach > REACH)
                continue;
            if (!best || reach < best.reach)
                best = { pos: ref, reach };
        }
    }
    return best ? best.pos : null;
}

/** 放一块粘液块当活塞的点击面，确认放上返回 true */
async function placeHelperSlime(bot, pos, slots, log) {
    if (!slots || slots.slimeSlot < 0)
        return false;
    const side = sideToPlaceOn(bot, pos);
    if (!side)
        return false;
    try {
        bot.setQuickBarSlot(slots.slimeSlot);
        await sleep(60);
        sendPlace(bot, pos, side);
        const end = Date.now() + 450;
        while (Date.now() < end) {
            await sleep(30);
            if (nameOf(blockAt(bot, pos)) === 'slime_block') {
                log(`无方案：放粘液块 ${pos.x},${pos.y},${pos.z} 创造活塞放置面`);
                return true;
            }
        }
    }
    catch (e) {
        log('放粘液块失败：' + e.message);
    }
    return false;
}

// ───────────────────────────── 批量搭台 / 爆发 / 清理 ─────────────────────────────

/**
 * 批量搭台（激进发包版）：
 * 底座 -> 火把 -> 活塞(look+place) 按依赖顺序在同一个 tick 内全部发完，
 * 不再逐段等确认，最后统一轮询一次。单批省掉约 1s 的串行等待。
 */
async function prepareBatch(bot, group, slots, log, pistonGapMs) {
    // 按材料分组：同类只切一次手，靠信封到达顺序保证「底座先于火把、火把先于活塞」
    const fire = async (slot, list, fn, noSlotText, failText, wantName, gapMs = 0) => {
        if (!list.length)
            return;
        if (slot < 0) {
            for (const s of list)
                s.prepFail = noSlotText;
            return;
        }
        bot.setQuickBarSlot(slot);
        if (wantName) {
            const held = nameOf(bot.heldItem);
            if (held !== wantName) {
                for (const s of list) {
                    s.heldDesync = true;
                    s.prepFail = '手持不同步(' + (held || '空') + '≠' + wantName + ')';
                }
                return;
            }
        }
        // 大批拆两拍发：单 tick 包太多时服务端会丢掉部分放置
        const half = Math.ceil(list.length / 2);
        for (let i = 0; i < list.length; i++) {
            const s = list[i];
            try {
                fn(s);
            }
            catch (e) {
                s.prepFail = failText;
            }
            if (list.length > 3 && i + 1 === half) {
                await sleep(60);
                if (wantName && nameOf(bot.heldItem) !== wantName)
                    bot.setQuickBarSlot(slot);
            }
            // 逐拍发：同一 tick 内多个放置包服务端只认最后一个（活塞没弹出/基岩未删除的主因）
            if (gapMs && i < list.length - 1)
                await sleep(gapMs);
        }
    };
    try {
        const bar = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => {
            const it = (bot.inventory.slots || [])[36 + i];
            return it ? String(it.name).replace(/^minecraft:/, '').slice(0, 10) + 'x' + it.count : '-';
        }).join(' ');
        log('热键栏 [' + bar + '] 选中=' + bot.quickBarSlot + ' 手持=' + nameOf(bot.heldItem) + ' 槽位=' + JSON.stringify(slots));
    }
    catch (e) { /* 忽略 */ }
    // 0) 先清掉方案位置上批残留的活塞/活塞头/火把，否则这一批的放置会被服务端拒绝
    {
        const spots = new Set();
        const list = [];
        for (const s of group) {
            for (const p of [s.basePos, s.torchPos, s.pistonPos, s.headPos]) {
                const k = `${p.x},${p.y},${p.z}`;
                if (spots.has(k))
                    continue;
                spots.add(k);
                if (isDebrisName(nameOf(blockAt(bot, p))))
                    list.push(p);
            }
        }
        if (list.length) {
            for (const p of list) {
                bot._client.write('block_dig', { status: 0, location: p, face: 1 });
                bot._client.write('block_dig', { status: 2, location: p, face: 1 });
            }
            await waitDebrisAir(bot, list, 160);
            log(`清掉方案位残留 ${list.length} 个`);
        }
    }
    // 1) 粘液块底座（无朝向要求）
    await fire(slots.slimeSlot, group.filter((s) => s.needSupport), (s) => {
        const side = sideToPlaceOn(bot, s.basePos);
        if (!side)
            throw new Error('no side');
        sendPlace(bot, s.basePos, side);
    }, '快捷栏里没有粘液块', '底座没有可点击的支撑面', 'slime_block');
    // 2) 红石火把（先通电，活塞放下就弹出）
    await fire(slots.torchSlot, group.filter((s) => !s.prepFail), (s) => sendPlace(bot, s.torchPos, s.G.d), '快捷栏里没有红石火把', '火把发包失败', 'redstone_torch');
    // 3) 活塞（朝向由 look 决定：看 -F，活塞才朝 F 弹出）
    await fire(slots.pistonSlot, group.filter((s) => !s.prepFail), (s) => {
        log('活塞包 手持=' + nameOf(bot.heldItem) + ' 槽=' + bot.quickBarSlot + ' dest=' + s.pistonPos.x + ',' + s.pistonPos.y + ',' + s.pistonPos.z);
        sendPlace(bot, s.pistonPos, s.F.d, s.F.d.scaled(-1));
    }, '快捷栏里没有活塞', '活塞发包失败', 'piston', pistonGapMs);
    // 4) 统一确认：底座 / 火把 / 活塞 / 活塞头 一起轮询
    const exp = [];
    for (const s of group) {
        if (s.prepFail)
            continue;
        if (s.needSupport)
            exp.push({ pos: s.basePos, test: (n) => n === 'slime_block', s, why: '粘液块底座没放上' });
        exp.push({ pos: s.torchPos, test: (n) => /^redstone_(wall_)?torch$/.test(n), s, why: '红石火把没放上' });
        exp.push({ pos: s.pistonPos, test: (n) => n === 'piston', s, why: '活塞没放上' });
        exp.push({ pos: s.headPos, test: (n) => n === 'piston_head', s, why: '活塞没有弹出（火把未供电）' });
    }
    for (const m of await waitBlocks(bot, exp, 320)) {
        if (!m.s.prepFail)
            m.s.prepFail = m.why;
    }
    // 底座只要真的落地就记下来，后面清理阶段才挖得回
    for (const s of group) {
        if (s.needSupport && nameOf(blockAt(bot, s.basePos)) === 'slime_block') {
            s.supportPlaced = true;
            s.supportPos = s.basePos;
            s.supportItem = 'slime_block';
        }
    }
    const ready = [];
    for (const s of group) {
        if (s.prepFail) {
            s.supportPlaced = s.supportPlaced || false;
            log(`搭台失败 ${s.T.x},${s.T.y},${s.T.z}：${s.prepFail}｜底 ${s.basePos.x},${s.basePos.y},${s.basePos.z}=${nameOf(blockAt(bot, s.basePos))} 火 ${s.torchPos.x},${s.torchPos.y},${s.torchPos.z}=${nameOf(blockAt(bot, s.torchPos))} 塞 ${s.pistonPos.x},${s.pistonPos.y},${s.pistonPos.z}=${nameOf(blockAt(bot, s.pistonPos))} 头 ${s.headPos.x},${s.headPos.y},${s.headPos.z}=${nameOf(blockAt(bot, s.headPos))} 点击面 ${s.pistonPos.x - s.F.d.x},${s.pistonPos.y - s.F.d.y},${s.pistonPos.z - s.F.d.z}=${nameOf(blockAt(bot, s.pistonPos.minus(s.F.d)))}｜bot ${bot.entity.position.x.toFixed(1)},${bot.entity.position.y.toFixed(1)},${bot.entity.position.z.toFixed(1)}`);
        }
        else {
            ready.push(s);
        }
    }
    return ready;
}

/**
 * 同一 tick 里把一批活塞全部瞬破并朝各自基岩重放，再轮询基岩是否消失。
 * 每块基岩重放前单独发 look 包改朝向，所以一批里可以有不同朝向。
 */
async function burstBatch(bot, group, slots, log) {
    const out = new Map();
    const failAll = (reason) => {
        for (const s of group)
            out.set(s.T, { ok: false, reason });
        return out;
    };
    if (!hasHaste2(bot))
        return failAll('缺少急迫 II');
    if (!(await waitOnGround(bot, 1500)))
        return failAll('bot 还在空中，落地后才能瞬挖活塞');
    if (slots.pickSlot < 0 || slots.pistonSlot < 0)
        return failAll('快捷栏槽位异常');

    const dug = new Set();
    const dig = (p) => {
        const k = `${p.x},${p.y},${p.z}`;
        if (dug.has(k))
            return;
        dug.add(k);
        bot._client.write('block_dig', { status: 0, location: p, face: 1 });
        bot._client.write('block_dig', { status: 2, location: p, face: 1 });
    };
    try {
        // 用 setQuickBarSlot：发包同时更新 bot.quickBarSlot，
        // 否则客户端记的槽位和服务端不一致，瞬挖会用错工具。
        // 大批拆拍：一次塞太多包服务端会漏处理，每拍最多 3 块。
        const waves = [];
        for (let i = 0; i < group.length; i += 3)
            waves.push(group.slice(i, i + 3));
        for (let w = 0; w < waves.length; w++) {
            const wave = waves[w];
            if (w > 0)
                await sleep(60);
            bot.setQuickBarSlot(slots.pickSlot);
            for (const s of wave) {
                dig(s.torchPos);
                for (const p of nearbyTorches(bot, s.pistonPos))
                    dig(p);
            }
            for (const s of wave)
                dig(s.pistonPos);
            bot.setQuickBarSlot(slots.pistonSlot);
            // 同一 tick 内服务端只认最后一次视角：按方向分组，避免 up 活塞被上一条视角带歪
            const byDir = new Map();
            for (const s of wave) {
                const k = `${s.D.d.x},${s.D.d.y},${s.D.d.z}`;
                if (!byDir.has(k))
                    byDir.set(k, []);
                byDir.get(k).push(s);
            }
            const dirs = [...byDir.values()];
            for (let i = 0; i < dirs.length; i++) {
                const list = dirs[i];
                // 不同朝向分拍发：同一 tick 里反复改视角，服务端只会认最后一次
                if (i > 0)
                    await sleep(70);
                lookPacketFor(bot, list[0].D.d); // 服务端用「看向的反方向」作为新活塞朝向
                for (const s of list) {
                    bot._client.write('block_place', {
                        hand: 0,
                        location: s.T, // 被点击的支撑方块 = 基岩本身
                        direction: faceIndexOf(s.D.d),
                        cursorX: 0.5,
                        cursorY: 0.5,
                        cursorZ: 0.5,
                        insideBlock: false,
                        worldBorderHit: false,
                        sequence: 0
                    });
                }
            }
        }
    }
    catch (e) {
        return failAll('发包失败：' + e.message);
    }

    const pending = new Set(group);
    // 20ms 一档、上限 500ms：基岩正常 2~3 个 tick 内就消失，早结束早返回
    for (let i = 0; i < 25 && pending.size; i++) {
        await sleep(20);
        for (const s of [...pending]) {
            const cur = blockAt(bot, s.T);
            if (!cur || nameOf(cur) !== 'bedrock') {
                out.set(s.T, { ok: true, reason: '' });
                pending.delete(s);
            }
        }
    }
    // 少数基岩第一次没被删：就地补一发（只重放火把+活塞，省掉整批重来）
    if (pending.size && pending.size < group.length) {
        try {
            const dg2 = (p) => {
                if (!isDebrisName(nameOf(blockAt(bot, p))))
                    return;
                bot._client.write('block_dig', { status: 0, location: p, face: 1 });
                bot._client.write('block_dig', { status: 2, location: p, face: 1 });
            };
            bot.setQuickBarSlot(slots.pickSlot);
            for (const s of pending) {
                dg2(s.torchPos);
                for (const p of nearbyTorches(bot, s.pistonPos))
                    dg2(p);
                dg2(s.pistonPos);
            }
            await sleep(40);
            bot.setQuickBarSlot(slots.pistonSlot);
            const byDir2 = new Map();
            for (const s of pending) {
                const k = `${s.D.d.x},${s.D.d.y},${s.D.d.z}`;
                if (!byDir2.has(k))
                    byDir2.set(k, []);
                byDir2.get(k).push(s);
            }
            for (const list of byDir2.values()) {
                lookPacketFor(bot, list[0].D.d);
                for (const s of list) {
                    bot._client.write('block_place', {
                        hand: 0,
                        location: s.T,
                        direction: faceIndexOf(s.D.d),
                        cursorX: 0.5,
                        cursorY: 0.5,
                        cursorZ: 0.5,
                        insideBlock: false,
                        worldBorderHit: false,
                        sequence: 0
                    });
                }
            }
            for (let i = 0; i < 20 && pending.size; i++) {
                await sleep(20);
                for (const s of [...pending]) {
                    const cur = blockAt(bot, s.T);
                    if (!cur || nameOf(cur) !== 'bedrock') {
                        out.set(s.T, { ok: true, reason: '' });
                        pending.delete(s);
                    }
                }
            }
        }
        catch (e) { /* 补发失败就走外层重试 */ }
    }
    for (const s of pending) {
        log(`爆发未生效 ${s.T.x},${s.T.y},${s.T.z} 向${s.D && s.D.name} 活塞${s.pistonPos.x},${s.pistonPos.y},${s.pistonPos.z}=${nameOf(blockAt(bot, s.pistonPos))} 头=${nameOf(blockAt(bot, s.headPos))} 火=${nameOf(blockAt(bot, s.torchPos))} 距=${distToCell(bot, s.T).toFixed(1)} 手持=${nameOf(bot.heldItem)}/${bot.quickBarSlot}`);
        out.set(s.T, { ok: false, reason: '基岩未被删除（服务端未触发）' });
    }
    return out;
}

async function cleanupBatch(bot, group, slots, log) {
    if (slots.pickSlot < 0)
        return;
    try {
        bot.setQuickBarSlot(slots.pickSlot);
    }
    catch (e) { /* 忽略 */ }
    const isDebris = (n) => /^(piston|piston_head|redstone_torch|redstone_wall_torch|slime_block)$/.test(n);
    const seen = new Set();
    const sentList = [];
    const sendDig = (p) => {
        const k = `${p.x},${p.y},${p.z}`;
        if (seen.has(k))
            return false;
        seen.add(k);
        if (!isDebris(nameOf(blockAt(bot, p))))
            return false;
        bot._client.write('block_dig', { status: 0, location: p, face: 1 });
        bot._client.write('block_dig', { status: 2, location: p, face: 1 });
        sentList.push(p);
        return true;
    };
    const waitAir = async (list, ms) => {
        const end = Date.now() + ms;
        while (list.length && Date.now() < end) {
            if (!list.some((p) => isDebris(nameOf(blockAt(bot, p)))))
                break;
            await sleep(15);
        }
    };
    // 1) 先断红石信号（火把）
    const torches = [];
    for (const s of group) {
        for (const p of [s.torchPos, ...nearbyTorches(bot, s.pistonPos)])
            torches.push(p);
    }
    for (const p of torches)
        sendDig(p);
    await sleep(60);
    // 2) 活塞本体直接持续挖掘（伸出的活塞瞬破不掉），挖矿过程覆盖缩回动画；
    //    所有活塞并发开挖，只等一次
    const timed = [];
    for (const s of group) {
        if (distToCell(bot, s.pistonPos) > 4.5)
            continue;
        const n = nameOf(blockAt(bot, s.pistonPos));
        if (n !== 'piston' && n !== 'piston_head')
            continue;
        bot._client.write('block_dig', { status: 0, location: s.pistonPos, face: 1 });
        timed.push(s.pistonPos);
    }
    if (timed.length) {
        // 挖到就停，不等满 300ms（效率 V 通常 100~150ms 就挖掉）
        const end = Date.now() + 300;
        while (Date.now() < end) {
            await sleep(20);
            const still = timed.some((p) => {
                const n = nameOf(blockAt(bot, p));
                return n === 'piston' || n === 'piston_head';
            });
            if (!still)
                break;
        }
        for (const p of timed)
            bot._client.write('block_dig', { status: 2, location: p, face: 1 });
    }
    // 3) 底座/活塞头/火把等零硬度方块瞬挖补齐
    const rest = [];
    for (const s of group) {
        rest.push(s.pistonPos, s.headPos, s.torchPos);
        if (s.supportPlaced && !s.keepSupport && s.supportPos)
            rest.push(s.supportPos);
    }
    for (const p of rest)
        sendDig(p);
    await waitAir(rest.slice(), 90);
    // 4) 还有残留：先补断红石信号让伸出的活塞缩回，再补挖活塞本体；
    //    只看 'piston' 会漏掉还伸着的 piston_head，导致下批「活塞没放上」
    const bodyName = (s) => nameOf(blockAt(bot, s.pistonPos));
    const headName = (s) => nameOf(blockAt(bot, s.headPos));
    const leftOver = () => group.filter((s) => bodyName(s) === 'piston' || bodyName(s) === 'piston_head'
        || headName(s) === 'piston_head');
    let left = leftOver();
    let rounds = 0;
    for (; rounds < 2 && left.length; rounds++) {
        for (const s of left) {
            for (const p of [s.torchPos, ...nearbyTorches(bot, s.pistonPos)]) {
                if (distToCell(bot, p) <= 4.5)
                    sendDig(p);
            }
        }
        for (const s of left) {
            for (let dx = -1; dx <= 1; dx++) {
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dz = -1; dz <= 1; dz++) {
                        const p = s.pistonPos.offset(dx, dy, dz);
                        if (distToCell(bot, p) > 4.5)
                            continue;
                        sendDig(p);
                    }
                }
            }
        }
        // 伸出的活塞瞬破不掉，直接用持续挖掘；所有残留并发开挖只等一次
        const timedLeft = [];
        for (const s of left) {
            if (distToCell(bot, s.pistonPos) > 4.5 || bodyName(s) !== 'piston')
                continue;
            bot._client.write('block_dig', { status: 0, location: s.pistonPos, face: 1 });
            timedLeft.push(s);
        }
        if (timedLeft.length) {
            await sleep(320);
            for (const s of timedLeft)
                bot._client.write('block_dig', { status: 2, location: s.pistonPos, face: 1 });
            await sleep(120);
        }
        else {
            await sleep(140);
        }
        left = leftOver();
    }
    if (rounds > 1)
        log(`清理补刀 ${rounds} 轮`);
    if (left.length)
        log(`清理未完成：${left.length} 处仍有 ${left.map((s) => bodyName(s) + '/' + headName(s)).join(',')}`);
}

function clampToRegion(p, lo, hi) {
    return new Vec3(
        Math.min(Math.max(p.x, lo.x), hi.x),
        Math.min(Math.max(p.y, lo.y), hi.y),
        Math.min(Math.max(p.z, lo.z), hi.z)
    );
}

// ───────────────────────────── 对外 API ─────────────────────────────

class BedrockBreaker {
    /**
     * @param {object} bot mineflayer bot（需已 spawn，最好已加载目标区块）
     * @param {object} opts region / batchMax / pistonGapMs / maxRetries / onLog / onProgress /
     *                      onDeath / onOutOfRegion / recovery / restock（见 README）
     */
    constructor(bot, opts = {}) {
        if (!bot)
            throw new Error('BedrockBreaker: 需要传入 mineflayer bot 实例');

        const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => { };
        this.onLog = onLog;
        this.onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
        this.onDeath = typeof opts.onDeath === 'function' ? opts.onDeath : null;
        this.onOutOfRegion = typeof opts.onOutOfRegion === 'function' ? opts.onOutOfRegion : null;
        this.log(BETA_NOTICE);

        const r = opts.region || {};
        const nums = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2'].map((k) => Number(r[k]));
        if (nums.some((n) => !Number.isFinite(n)))
            throw new Error('BedrockBreaker: region 需要 { x1, y1, z1, x2, y2, z2 } 六个数字');
        const [x1, y1, z1, x2, y2, z2] = nums;
        const lo = new Vec3(Math.min(x1, x2), Math.min(y1, y2), Math.min(z1, z2));
        const hi = new Vec3(Math.max(x1, x2), Math.max(y1, y2), Math.max(z1, z2));
        const volume = (hi.x - lo.x + 1) * (hi.y - lo.y + 1) * (hi.z - lo.z + 1);
        if (volume > MAX_VOLUME)
            throw new Error(`BedrockBreaker: 区域太大（${volume} 格），请控制在 ${MAX_VOLUME} 格以内`);
        this.region = { x1, y1, z1, x2, y2, z2, lo, hi, volume };

        this.batchMax = Number.isFinite(opts.batchMax) && opts.batchMax >= 1 ? Math.floor(opts.batchMax) : 4;
        this.pistonGapMs = Number.isFinite(opts.pistonGapMs) && opts.pistonGapMs >= 0 ? opts.pistonGapMs : 45;
        this.maxRetries = Number.isFinite(opts.maxRetries) && opts.maxRetries >= 0 ? Math.floor(opts.maxRetries) : 3;
        this.respawnWaitMs = Number.isFinite(opts.respawnWaitMs) ? opts.respawnWaitMs : 4000;
        this.foodItem = opts.foodItem || 'golden_carrot';

        // 服内回场：/home + /tpa，默认关闭
        const rc = opts.recovery || {};
        this.recovery = {
            enabled: !!rc.enabled,
            homeName: rc.homeName != null ? String(rc.homeName) : '1',
            anchorBot: rc.anchorBot ? String(rc.anchorBot) : null,
            maxTries: Number.isFinite(rc.maxTries) && rc.maxTries >= 1 ? Math.floor(rc.maxTries) : 2
        };

        // 自动取货：材料不足时去箱子补，默认关闭
        const rs = opts.restock || {};
        const rsPos = rs.chestPos;
        const hasPos = rsPos && Number.isFinite(Number(rsPos.x)) && Number.isFinite(Number(rsPos.y)) && Number.isFinite(Number(rsPos.z));
        this.restock = {
            enabled: !!rs.enabled,
            chestPos: hasPos ? { x: Number(rsPos.x), y: Number(rsPos.y), z: Number(rsPos.z) } : null,
            radius: Number.isFinite(Number(rs.radius)) ? Number(rs.radius) : 8,
            homeName: rs.homeName != null ? String(rs.homeName) : null,
            items: Object.assign({ piston: 64, redstone_torch: 16, slime_block: 8 }, rs.items || {})
        };

        // 可选依赖：装了 mineflayer-pathfinder 就用 A* 寻路，没装静默退化为本地行走
        this.pathfinder = initPathfinder(bot);
        this.log(this.pathfinder
            ? '寻路：使用 mineflayer-pathfinder'
            : '寻路：未安装 mineflayer-pathfinder，退化为本地直线行走');
        if (this.recovery.enabled && !this.recovery.homeName && !this.recovery.anchorBot)
            this.log('recovery 已启用，但没有配置 homeName/anchorBot，只能退化为本地走回');

        this.bot = bot;
        this.stopped = false;
        this.running = false;
    }

    log(msg) {
        try {
            this.onLog(String(msg));
        }
        catch (e) { /* 用户回调异常不影响主流程 */ }
    }

    /** 可随时中止当前 run()/sweep() */
    stop() {
        this.stopped = true;
    }

    emitProgress(done, failed, total) {
        if (!this.onProgress)
            return;
        try {
            this.onProgress({ done, failed, total });
        }
        catch (e) { /* 忽略 */ }
    }

    safeCall(fn, arg) {
        if (!fn)
            return;
        try {
            fn(arg);
        }
        catch (e) {
            this.log('回调异常：' + e.message);
        }
    }

    /**
     * 执行破基岩。
     * @returns {Promise<{done:number, failed:number, elapsedMs:number, rate:number, stopped:boolean, failures:string[], error?:string}>}
     */
    async run() {
        if (this.running)
            throw new Error('BedrockBreaker: 同一个实例不能并发 run()，请先 stop() 或等待上一次结束');
        this.running = true;
        this.stopped = false;
        const runStart = Date.now();
        const bot = this.bot;
        const { lo, hi, volume } = this.region;
        const log = (t) => this.log(t);
        const shouldStop = () => this.stopped;
        const moveOpts = { minY: lo.y - 12, shouldStop };

        let okCount = 0;
        let failCount = 0;
        let stopped = false;
        let retried = 0;
        let noHaste = 0;
        let slimeRefilled = false;
        let totalTargets = 0;
        const fails = [];

        const finish = (error) => {
            this.running = false;
            const elapsedMs = Date.now() - runStart;
            const rate = elapsedMs > 0 ? okCount / (elapsedMs / 1000) : 0;
            if (error)
                log(error);
            log(`破基岩${stopped ? '已停止' : '结束'}：成功 ${okCount}，失败 ${failCount}`
                + (elapsedMs > 0 ? `，用时 ${(elapsedMs / 1000).toFixed(1)}s（${rate.toFixed(2)} 块/秒）` : ''));
            this.emitProgress(okCount, failCount, totalTargets || (okCount + failCount));
            const out = {
                done: okCount,
                failed: failCount,
                elapsedMs,
                rate,
                stopped,
                failures: fails.slice()
            };
            if (error)
                out.error = error;
            return out;
        };

        try {
            if (!bot.entity)
                return finish('bot 未就绪（缺少 bot.entity，请等待 spawn 后再调用）');

            // 环境校验：镐子必须一开始就达标；急迫 II 可能要走近信标才吃到，放到每块基岩前再检查
            const pick = pickaxeStatus(bot);
            if (!pick.best || pick.best.eff < 5) {
                const miss = [];
                if (!pick.best)
                    miss.push('钻石/下界合金镐');
                else if (pick.best.eff < 5)
                    miss.push('效率 5');
                return finish('环境不满足，需要：活塞、红石火把、粘液块、钻石/下界合金镐（效率 5）、急迫 II 信标。\n缺少：'
                    + miss.join('、') + '\n诊断：' + envDebug(bot));
            }

            // 盒装的材料先拿出来放到背包（一次最多取 3 组），否则散装为 0 时会被误判成「材料不足」
            if (countItem(bot, 'piston') < 64)
                await ensureLoose(bot, 'piston', 64, log);
            if (countItem(bot, 'redstone_torch') < 128)
                await ensureLoose(bot, 'redstone_torch', 128, log);
            if (countItem(bot, 'slime_block') < 32)
                await ensureLoose(bot, 'slime_block', 32, log);
            // 开局先用潜影盒窗口把快捷栏整理成服务端真实状态，避免客户端/服务端背包错位
            await arrangeHotbar(bot, log);

            const center = new Vec3((lo.x + hi.x) / 2, (lo.y + hi.y) / 2, (lo.z + hi.z) / 2);
            const awayOf = () => (bot.entity ? bot.entity.position.distanceTo(center) : Infinity);

            /** 材料缺口描述 */
            const lackOf = (m) => {
                const lack = [];
                if (m.piston < 2)
                    lack.push(`活塞 ${m.piston}/2`);
                if (m.torch < 1)
                    lack.push(`红石火把 ${m.torch}/1`);
                if (m.slime < 1)
                    lack.push(`粘液块 ${m.slime}/1`);
                return lack;
            };
            /** 自动取货 +（可选）取完回场；restock / recovery 默认都关闭 */
            const tryRestock = async () => {
                if (!this.restock.enabled)
                    return false;
                const r = await restockFromChest(bot, this.restock, this.region, log, shouldStop);
                if (!r.ok)
                    log('自动取货未完成：' + (r.reason || '箱内材料不足'));
                if (this.recovery.enabled && awayOf() > 48) {
                    log(`取货后距工作区 ${Math.round(awayOf())} 格，尝试回场`);
                    const back = await recoverToRegion(bot, this.recovery, center, log, shouldStop);
                    if (!back.ok)
                        log('回场失败');
                }
                return true;
            };

            const mat0 = materialReport(bot);
            if (mat0.piston < 2 || mat0.torch < 1 || mat0.slime < 1) {
                if (this.restock.enabled) {
                    log('材料不足，尝试自动取货');
                    await tryRestock();
                    const m1 = materialReport(bot);
                    const lack1 = lackOf(m1);
                    if (lack1.length)
                        return finish(`材料不足（取货后仍缺 ${lack1.join('、')}）`);
                }
                else {
                    return finish(`材料不足：活塞 ${mat0.piston} / 红石火把 ${mat0.torch} / 粘液块 ${mat0.slime}`
                        + '（破 1 块基岩至少需要 2 个活塞和 1 块底座支撑）');
                }
            }

            // 开局先确认人在现场：死亡回出生点/被传送时区块没加载，扫描会误报「没有基岩」
            {
                const d0 = awayOf();
                if (d0 > 48) {
                    log(`距区域 ${Math.round(d0)} 格（疑似死亡回出生点或被传送），尝试回场`);
                    this.safeCall(this.onOutOfRegion, { distance: d0, region: this.region, reason: 'start' });
                    let back = false;
                    if (this.recovery.enabled) {
                        const rec = await recoverToRegion(bot, this.recovery, center, log, shouldStop);
                        back = rec.ok;
                    }
                    if (!back)
                        await walkBackTo(bot, center, log, moveOpts);
                    if (awayOf() > 48)
                        log(`仍距区域 ${Math.round(awayOf())} 格`);
                }
            }

            // 扫描区域内基岩
            const scan = () => {
                const out = [];
                for (let x = lo.x; x <= hi.x; x++) {
                    for (let y = lo.y; y <= hi.y; y++) {
                        for (let z = lo.z; z <= hi.z; z++) {
                            const b = blockAt(bot, new Vec3(x, y, z));
                            if (b && b.name === 'bedrock')
                                out.push(new Vec3(x, y, z));
                        }
                    }
                }
                return out;
            };
            let targets = scan();
            if (!targets.length && awayOf() > 48) {
                // 不在现场：回场后重扫一次（/home、/tpa 仅在 recovery.enabled 时使用）
                this.safeCall(this.onOutOfRegion, { distance: awayOf(), region: this.region, reason: 'no-blocks' });
                let back = false;
                if (this.recovery.enabled) {
                    const rec = await recoverToRegion(bot, this.recovery, center, log, shouldStop);
                    back = rec.ok;
                }
                if (!back)
                    await walkBackTo(bot, center, log, moveOpts);
                targets = scan();
            }
            if (!targets.length) {
                if (awayOf() > 48)
                    return finish(`该区域没有加载（距 bot ${Math.round(awayOf())} 格）：先让 bot 走到现场附近再执行`);
                return finish('该区域内没有基岩');
            }
            targets.sort((a, b) => a.distanceTo(bot.entity.position) - b.distanceTo(bot.entity.position));
            totalTargets = targets.length;
            log(`开始破基岩：区域 ${volume} 格，基岩 ${targets.length} 个`);
            this.emitProgress(okCount, failCount, targets.length);

            /** 每个目标已经尝试的次数（最多 maxRetries+1 次） */
            const attempts = new Map();
            /** 目标已经失败过的方向（活塞方位），重试时换方向 */
            const bannedDirs = new Map();
            const keyOf = (p) => `${p.x},${p.y},${p.z}`;
            let pending = targets.slice();

            const addFail = (T, reason) => {
                // 复核目标格：可能爆炸已经生效、只是判定时客户端还没收到方块更新。
                // 已经不是基岩就直接按成功计，避免「明明破了却记失败、还反复重破空气」。
                const b = blockAt(bot, T);
                if (b && b.name && !/bedrock/i.test(String(b.name))) {
                    okCount++;
                    log(`基岩 ${T.x},${T.y},${T.z} 复核已不是基岩（${nameOf(b)}），按成功计`);
                    return;
                }
                failCount++;
                if (fails.length < 8)
                    fails.push(`${T.x},${T.y},${T.z}（${reason}）`);
                log(`基岩 ${T.x},${T.y},${T.z} 失败：${reason}`);
            };
            /** 失败计数 + 重试排队：reAdd=true 表示该目标已被摘出待办，需要放回去重试 */
            const bump = (T, reason, reAdd, dirName) => {
                const k = keyOf(T);
                const n = (attempts.get(k) || 0) + 1;
                attempts.set(k, n);
                if (dirName) {
                    if (!bannedDirs.has(k))
                        bannedDirs.set(k, new Set());
                    bannedDirs.get(k).add(dirName);
                }
                // 失败的基岩最多再破 3 次（共 4 次机会）：不再对「放置方案/过不去/急迫」只给 1 次
                const maxTry = Math.max(4, this.maxRetries + 1);
                if (n < maxTry) {
                    retried++;
                    log(`目标 ${k} ${reason}，重试 ${n}/${maxTry - 1}`);
                    if (reAdd && !pending.some((p) => keyOf(p) === k))
                        pending.push(T);
                    return;
                }
                pending = pending.filter((p) => keyOf(p) !== k);
                addFail(T, `${reason}（重试 ${n} 次仍失败）`);
            };

            let slots = null;
            /** 本次任务里因背包/手持不同步而重同步的次数 */
            let desyncFix = 0;
            /** 「活塞没放上」连续失败次数（达到阈值就重同步一次） */
            let pistonFail = 0;
            let pistonResynced = false;
            /** 每个目标已经试过的站位（换位重算时跳过，避免反复站回同一格） */
            const standTried = new Map();
            /** 已经用粘液块补过一次点击面的目标（避免反复放） */
            const slimeHelperTried = new Set();

            while (pending.length) {
                const iterT = Date.now();
                let msGo = 0, msHaste = 0, msEat = 0, msMat = 0, msArr = 0, msSweep = 0, msStep = 0;
                if (shouldStop()) {
                    stopped = true;
                    break;
                }
                // 饱食度低于能疾跑的阈值就先吃饭
                {
                    const t = Date.now();
                    await eatIfHungry(bot, log, this.foodItem);
                    msEat = Date.now() - t;
                }
                // 死亡/掉虚空分开判定：只有「在下界且 y 明显低于基岩层」才算掉虚空；
                // 被怪打死会复活到出生点，不能当成虚空处理。回场交给 onDeath/onOutOfRegion。
                {
                    const dim = String((bot.game && bot.game.dimension) || bot.dimension || '');
                    const py = bot.entity ? bot.entity.position.y : (lo.y + hi.y) / 2;
                    if (dim.includes('nether') && py < lo.y - 20) {
                        this.safeCall(this.onDeath, { cause: '掉进虚空', position: bot.entity.position.clone(), void: true });
                        log('bot 掉进虚空，中止任务（如需 /home 撤离请在 onDeath 回调里自行处理）');
                        stopped = true;
                        break;
                    }
                    if (typeof bot.health === 'number' && bot.health <= 0) {
                        const why = bot._deathCause || '未知';
                        this.safeCall(this.onDeath, { cause: why, void: false });
                        log(`bot 已死亡（${why}），等待复活后继续`);
                        bot._deathCause = '';
                        if (this.recovery.enabled) {
                            // 等 respawn 完成再用 /home + /tpa 回场
                            await waitRespawn(bot, Math.max(15000, this.respawnWaitMs));
                            const rec = await recoverToRegion(bot, this.recovery, center, log, shouldStop);
                            if (!rec.ok)
                                log('死亡后回场失败，继续本地走回');
                        }
                        else {
                            await sleep(this.respawnWaitMs);
                        }
                        continue;
                    }
                }
                // 按当前站位重新排序，最近的先处理（每轮重排，走位后不会还用旧顺序）
                // 等距时优先靠选区中心，再按格子哈希打散：否则稳定排序会固定偏向 -z（北），
                // 表现为每批都往北挪一点、走到边缘再折返
                const midX = (lo.x + hi.x) / 2;
                const midZ = (lo.z + hi.z) / 2;
                const cellHash = (p) => ((p.x * 73856093) ^ (p.z * 19349663)) & 0xffff;
                pending.sort((a, b) => {
                    const da = distToCell(bot, a);
                    const db = distToCell(bot, b);
                    if (Math.abs(da - db) > 0.3)
                        return da - db;
                    const ca = Math.abs(a.x - midX) + Math.abs(a.z - midZ);
                    const cb = Math.abs(b.x - midX) + Math.abs(b.z - midZ);
                    if (ca !== cb)
                        return ca - cb;
                    return cellHash(a) - cellHash(b);
                });
                const T0 = pending[0];
                // bot 掉虚空被传送走 / 被人拉走：先走回现场，走不回就中止
                const away = bot.entity.position.distanceTo(T0);
                if (away > 64) {
                    log(`距现场 ${Math.round(away)} 格，尝试回场`);
                    this.safeCall(this.onOutOfRegion, { distance: away, target: T0.clone(), reason: 'far' });
                    let back = false;
                    if (this.recovery.enabled) {
                        const rec = await recoverToRegion(bot, this.recovery, center, log, shouldStop);
                        back = rec.ok;
                        if (!back)
                            log('回场失败，改为本地走回');
                    }
                    if (back) {
                        log('回场成功，继续');
                        continue;
                    }
                    if (await walkBackTo(bot, T0, log, moveOpts)) {
                        log('已走回现场，继续');
                        continue;
                    }
                    log(`bot 已不在现场（距目标 ${Math.round(bot.entity.position.distanceTo(T0))} 格）且走不回来，中止；已破坏 ${okCount} 个`);
                    break;
                }
                // 背包里快用完就从潜影盒补（散装够就直接返回）
                {
                    const t = Date.now();
                    if (countItem(bot, 'piston') < 24)
                        await ensureLoose(bot, 'piston', 64, log);
                    if (countItem(bot, 'redstone_torch') < 16)
                        await ensureLoose(bot, 'redstone_torch', 64, log);
                    // 粘液块只尝试补一次：部分服务端开盒读不到内容，反复尝试每批要白等
                    if (countItem(bot, 'slime_block') < 8 && !slimeRefilled) {
                        slimeRefilled = true;
                        const before = countItem(bot, 'slime_block');
                        await ensureLoose(bot, 'slime_block', 32, log);
                        log(`补粘液块 ${before} -> ${countItem(bot, 'slime_block')}`);
                    }
                    msMat = Date.now() - t;
                }
                if (countItem(bot, 'piston') < 2 || countItem(bot, 'redstone_torch') < 1) {
                    const m = materialReport(bot);
                    log(`材料不足（活塞 ${m.piston}/火把 ${m.torch}/粘液块 ${m.slime}），已破坏 ${okCount} 个`);
                    if (!this.restock.enabled)
                        break;
                    log('尝试自动取货');
                    await tryRestock();
                    const m2 = materialReport(bot);
                    const lack2 = lackOf(m2);
                    if (lack2.length)
                        return finish(`材料不足（取货后仍缺 ${lack2.join('、')}）`);
                    continue;
                }
                // 直接从当前快捷栏解析槽位，缺了才重新整理（省掉每批 200ms 的装镐等待）
                slots = slotsFromHotbar(bot);
                if (!slots || (slots.slimeSlot < 0 && countItem(bot, 'slime_block') > 0)) {
                    const t = Date.now();
                    slots = (await arrangeHotbar(bot, log)) || (await prepHotbar(bot));
                    msArr = Date.now() - t;
                    if (!slots || slots.pistonSlot < 0 || slots.torchSlot < 0) {
                        log('快捷栏放不下镐/活塞/火把，先整理背包再试');
                        break;
                    }
                }
                // 别站在要挖的基岩正上方：挖掉后会直接掉进虚空
                {
                    const t = Date.now();
                    await sweepDebris(bot, 5, log);
                    msSweep = Date.now() - t;
                    const t2 = Date.now();
                    await stepOffBedrock(bot, T0, log, lo, hi, moveOpts);
                    msStep = Date.now() - t2;
                }
                // 吸取地面掉落物需要空间：每轮保证至少 3 个空格子
                await ensureFreeSlots(bot, 3, log);
                // 先靠近基岩，findScheme 才能找到够得到的方案
                {
                    const goT = Date.now();
                    const needGo = distToCell(bot, T0) > 4.3;
                    // 只朝「最近的目标格」走，不再朝整簇中心走（簇中心在远处会导致来回折返）
                    const anchor = clampToRegion(T0, lo, hi);
                    const bad = needGo && !(await goNearTarget(bot, anchor, log, moveOpts));
                    msGo = Date.now() - goT;
                    if (bad) {
                        bump(T0, '过不去', false);
                        continue;
                    }
                }
                // 赶到目标附近后确认吃到急迫 II（信标范围可能只有站点附近才有）
                const hasteT = Date.now();
                const hasH = await waitForHaste(bot, 1200);
                msHaste = Date.now() - hasteT;
                if (!hasH) {
                    bump(T0, '没有急迫 II', false);
                    if (++noHaste >= 2) {
                        log('站到目标附近也没有急迫 II：请确认 bot 在信标范围内，且信标选择的是「急迫 II」'
                            + '\n诊断：' + envDebug(bot));
                        break;
                    }
                    continue;
                }
                // 当前站位一次能处理的所有基岩：整批一起摆、同一 tick 爆发
                const buildGroup = () => {
                    const cap = Math.max(1, Math.min(this.batchMax, Math.floor(countItem(bot, 'piston') / 2), countItem(bot, 'redstone_torch')));
                    let slimeAvail = countItem(bot, 'slime_block');
                    const list = [];
                    for (const T of pending) {
                        if (list.length >= cap)
                            break;
                        // 只处理真正够得着的（按眼睛算的服务端 reach 换算成脚距）
                        if (reachOf(bot, T) > REACH)
                            continue;
                        if (isUnderBot(bot, T))
                            continue;
                        // 贴着 bot 站位的格子先跳过：bot 自己的身体会挡住活塞/火把的放置
                        if (distToCell(bot, T) < 1.5)
                            continue;
                        const s = findScheme(bot, T, bannedDirs.get(keyOf(T)));
                        if (!s)
                            continue;
                        if (s.needSupport && slimeAvail < 1)
                            continue;
                        if (schemeConflicts(list, s))
                            continue;
                        if (s.needSupport)
                            slimeAvail -= 1;
                        list.push(s);
                    }
                    return list;
                };
                let group = buildGroup();
                if (!group.length) {
                    // 当前站位没有可用方案：先换一个没试过的站位重算。
                    // 原地反复 findScheme 必然还是失败；只换一次位就判死会跳过很多明明能破的基岩
                    const k0 = keyOf(T0);
                    let tried = standTried.get(k0);
                    if (!tried) {
                        tried = new Set();
                        standTried.set(k0, tried);
                    }
                    const cell = tried.size < 4 ? pickStandCell(bot, T0, tried) : null;
                    if (cell) {
                        tried.add(`${cell.x},${cell.y},${cell.z}`);
                        const from = `${bot.entity.position.x.toFixed(1)},${bot.entity.position.z.toFixed(1)}`;
                        log(`目标 ${k0} 当前站位没有可用方案，换站位 ${cell.x},${cell.y},${cell.z} 重算（${tried.size}/4）`);
                        await stepWalkTo(bot, { x: cell.x + 0.5, z: cell.z + 0.5 }, log, 6000);
                        await ensureFloor(bot, log);
                        log(`[MOVE] ${from} → 重算站位 ${cell.x},${cell.z}（目标 ${k0}）`);
                        continue;
                    }
                    // 换位都不行：用粘液块给活塞补一个点击面，放完立刻重算。
                    // 不能等下一轮——每轮开头的 sweepDebris 会把这类残留清掉。
                    if (!slimeHelperTried.has(k0) && countItem(bot, 'slime_block') >= 1) {
                        const hp = pickSlimeHelper(bot, T0, bannedDirs.get(k0));
                        if (hp) {
                            slimeHelperTried.add(k0);
                            if (await placeHelperSlime(bot, hp, slots, log)) {
                                const g2 = buildGroup();
                                if (g2.length)
                                    group = g2;
                            }
                        }
                    }
                    if (!group.length) {
                        bump(T0, '找不到放置方案', false);
                        continue;
                    }
                }
                // 先摘出待办；失败的目标按次数重新排队
                const gkeys = new Set(group.map((s) => keyOf(s.T)));
                pending = pending.filter((p) => !gkeys.has(keyOf(p)));
                if (group.length > 1)
                    log(`本批同时破 ${group.length} 块：` + group.map((g) => `${g.T.x},${g.T.y},${g.T.z}(${g.D.name})`).join(' '));
                const t0 = Date.now();
                const ready = await prepareBatch(bot, group, slots, log, this.pistonGapMs);
                const prepMs = Date.now() - t0;
                // 手持物品与服务端不一致：先同步背包再重来，本轮不计失败次数
                const desync = group.filter((s) => s.heldDesync);
                if (desync.length) {
                    for (const s of group) {
                        s.prepFail = '';
                        s.heldDesync = false;
                    }
                    if (desyncFix < 5) {
                        desyncFix++;
                        log(`背包/手持不同步（${desync.length} 个目标），重新同步快捷栏后重试（${desyncFix}/5）`);
                        const fixed = await arrangeHotbar(bot, log);
                        if (fixed)
                            slots = fixed;
                        for (const s of group) {
                            if (!pending.some((p) => keyOf(p) === keyOf(s.T)))
                                pending.push(s.T);
                        }
                        try {
                            await cleanupBatch(bot, group, slots, log);
                        }
                        catch (e) { /* 忽略 */ }
                        continue;
                    }
                    for (const s of group)
                        s.prepFail = '背包与快捷栏不同步（同步 5 次仍未恢复）';
                }
                const burstT = Date.now();
                // 摆完台再确认一次够不够得着：走位后可能仍有边缘目标超出 reach，
                // 这种硬发必被服务端拒绝，直接留到下批（不计失败次数）
                const burstList = ready.filter((s) => reachOf(bot, s.T) <= REACH);
                for (const s of ready) {
                    if (burstList.includes(s))
                        continue;
                    s.prepFail = '';
                    log(`够不着 ${s.T.x},${s.T.y},${s.T.z}（${reachOf(bot, s.T).toFixed(1)} 格），留到下批`);
                    if (!pending.some((p) => keyOf(p) === keyOf(s.T)))
                        pending.push(s.T);
                }
                if (burstList.length) {
                    let results = new Map();
                    try {
                        results = await burstBatch(bot, burstList, slots, log);
                    }
                    catch (e) {
                        for (const s of burstList)
                            results.set(s.T, { ok: false, reason: '异常：' + e.message });
                    }
                    for (const s of burstList) {
                        const r = results.get(s.T) || { ok: false, reason: '未知' };
                        if (r.ok)
                            okCount++;
                        else
                            bump(s.T, r.reason, true, s.D && s.D.name);
                    }
                }
                const burstMs = Date.now() - burstT;
                for (const s of group) {
                    if (s.prepFail && /活塞没放上/.test(s.prepFail))
                        pistonFail++;
                }
                if (pistonFail >= 4 && !pistonResynced) {
                    pistonResynced = true;
                    log('活塞连续没放上，怀疑快捷栏与服务端错位，重新同步背包');
                    const fixed = await arrangeHotbar(bot, log);
                    if (fixed)
                        slots = fixed;
                }
                for (const s of group) {
                    if (s.prepFail)
                        bump(s.T, s.prepFail, true, s.D && s.D.name);
                    // 底座一律挖回：复用会留下「刚放下、客户端还没同步」的粘液块，
                    // 下一批 findScheme 把它误判成空气，整批活塞都会被服务端拒绝。
                    if (s.supportPlaced)
                        s.keepSupport = false;
                }
                const cleanT = Date.now();
                try {
                    await cleanupBatch(bot, group, slots, log);
                }
                catch (e) { /* 忽略 */ }
                const dt = (Date.now() - t0) / 1000;
                log(`本批 ${group.length} 块用时 ${dt.toFixed(2)}s（${dt > 0 ? (group.length / dt).toFixed(2) : '-'} 块/秒，搭台${prepMs}ms 爆发${burstMs}ms 清理${Date.now() - cleanT}ms，本轮合计${((Date.now() - iterT) / 1000).toFixed(2)}s，准备${t0 - iterT}ms(吃${msEat}/料${msMat}/栏${msArr}/清${msSweep}/挪${msStep}/走${msGo}/急迫${msHaste})），累计成功 ${okCount} 失败 ${failCount} 重试 ${retried}`);
                this.emitProgress(okCount, failCount, targets.length);
                if (shouldStop()) {
                    stopped = true;
                    break;
                }
            }

            // 收尾汇总
            const m2 = materialReport(bot);
            log(`剩余：活塞 ${m2.piston} / 红石火把 ${m2.torch} / 粘液块 ${m2.slime}`);
            const totalSec = (Date.now() - runStart) / 1000;
            if (okCount > 0 && totalSec > 0)
                log(`平均速度：${(okCount / totalSec).toFixed(2)} 块/秒（${totalSec.toFixed(1)}s，重试 ${retried} 次）`);
            if (fails.length)
                log('失败明细：' + fails.join('；'));
            if (!okCount && failCount)
                log('诊断：' + envDebug(bot));

            return finish();
        }
        catch (e) {
            return finish('破基岩异常：' + (e && e.message ? e.message : e));
        }
    }

    /**
     * 清扫区域内的残骸（活塞/活塞头/红石火把/粘液块）。
     * 破基岩本体已自带清理，异常中断时可调用本方法收尾。
     */
    async sweep() {
        if (this.running)
            throw new Error('BedrockBreaker: 同一个实例不能并发执行');
        this.running = true;
        this.stopped = false;
        const bot = this.bot;
        const { lo, hi } = this.region;
        const log = (t) => this.log(t);
        const isDebris = (n) => isDebrisName(n);
        const scan = () => {
            const out = [];
            for (let x = lo.x; x <= hi.x; x++) {
                for (let y = lo.y; y <= hi.y; y++) {
                    for (let z = lo.z; z <= hi.z; z++) {
                        const p = new Vec3(x, y, z);
                        if (isDebris(nameOf(blockAt(bot, p))))
                            out.push(p);
                    }
                }
            }
            return out;
        };
        try {
            if (!bot.entity)
                throw new Error('bot 未就绪（缺少 bot.entity）');
            let remain = scan();
            const found = remain.length;
            if (!found) {
                log('该区域内没有需要清理的活塞/火把/粘液块');
                return { done: 0, remaining: 0, found: 0 };
            }
            log(`发现 ${found} 个残骸`);
            const pick = await equipUsablePickaxe(bot);
            if (!pick.ok)
                log('没有可用镐，残骸可能挖不掉：' + pick.message);
            let done = 0;
            for (let round = 0; round < 40 && remain.length; round++) {
                if (this.stopped)
                    break;
                let near = remain.filter((p) => distToCell(bot, p) <= 4.2);
                if (!near.length) {
                    let T = remain[0];
                    for (const p of remain) {
                        if (distToCell(bot, p) < distToCell(bot, T))
                            T = p;
                    }
                    await goNearTarget(bot, T, log, { minY: lo.y - 12, shouldStop: () => this.stopped });
                    near = remain.filter((p) => distToCell(bot, p) <= 4.2);
                    if (!near.length)
                        break;
                }
                for (const p of near) {
                    bot._client.write('block_dig', { status: 0, location: p, face: 1 });
                    bot._client.write('block_dig', { status: 2, location: p, face: 1 });
                }
                await sleep(200);
                const before = remain.length;
                remain = scan();
                done += Math.max(0, before - remain.length);
            }
            log(`清理完成：发现 ${found} 个，已挖 ${done} 个，剩余 ${remain.length} 个`);
            return { done, remaining: remain.length, found };
        }
        finally {
            this.running = false;
        }
    }
}

module.exports = { BedrockBreaker, BETA_NOTICE };
