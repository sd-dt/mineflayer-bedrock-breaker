'use strict';
/**
 * 自动取货（可选，默认关闭）：材料不足时去箱子按清单补货。
 * 参考 yamb 版 handlePickup 的取货点，但去掉了 /home 硬编码与锚点传送，
 * 改为可配置的 chestPos / homeName。
 */
const { Vec3 } = require('vec3');
const { sleep, blockAt, nameOf } = require('./geometry');
const { countItem, shulkerContents } = require('./inventory');
const { gotoNear } = require('./pathing');
const { walkDirectTo } = require('./move');

const CHEST_NAMES = ['chest', 'trapped_chest', 'barrel'];

/** 找取货箱子：优先配置坐标，否则在 radius 内找最近的箱子 */
function findChest(bot, cfg) {
    const cp = cfg.chestPos;
    if (cp && Number.isFinite(Number(cp.x)) && Number.isFinite(Number(cp.y)) && Number.isFinite(Number(cp.z)))
        return new Vec3(Number(cp.x), Number(cp.y), Number(cp.z));
    const radius = Number.isFinite(Number(cfg.radius)) ? Number(cfg.radius) : 8;
    const base = bot.entity.position;
    try {
        const reg = bot.registry && bot.registry.blocksByName;
        const ids = CHEST_NAMES.map((n) => (reg && reg[n] ? reg[n].id : null)).filter((id) => Number.isFinite(id));
        if (ids.length && typeof bot.findBlocks === 'function') {
            const found = bot.findBlocks({ matching: ids, maxDistance: radius, count: 8 }) || [];
            if (found.length) {
                found.sort((a, b) => a.distanceTo(base) - b.distanceTo(base));
                return found[0];
            }
        }
    }
    catch (e) { /* 退回手动扫描 */ }
    let best = null;
    let bestD = Infinity;
    const center = base.floored();
    for (let dx = -radius; dx <= radius; dx++) {
        for (let dy = -radius; dy <= radius; dy++) {
            for (let dz = -radius; dz <= radius; dz++) {
                const p = center.offset(dx, dy, dz);
                if (!CHEST_NAMES.includes(nameOf(blockAt(bot, p))))
                    continue;
                const d = p.distanceTo(base);
                if (d < bestD) {
                    bestD = d;
                    best = p;
                }
            }
        }
    }
    return best;
}

/** 走到箱子旁边；装了 pathfinder 优先用它 */
async function goToChest(bot, chest, region, log, shouldStop) {
    const target = chest.offset(0.5, 0.5, 0.5);
    if (bot.entity.position.distanceTo(target) <= 4)
        return true;
    const pf = await gotoNear(bot, chest, 2, 20000, shouldStop);
    if (pf === true)
        return true;
    const minY = region && region.lo ? region.lo.y - 12 : null;
    try {
        await walkDirectTo(bot, target, { range: 2, timeoutMs: 12000, guardVoid: true, minY, shouldStop, usePathfinder: false });
    }
    catch (e) { /* 忽略 */ }
    const d = bot.entity.position.distanceTo(target);
    if (d > 5)
        log(`走到取货箱子失败（还剩 ${d.toFixed(1)} 格）`);
    return d <= 5;
}

/**
 * 按清单取货。返回 { ok, taken, missing, reason? }。
 * ok 表示清单里每项都达到目标数量（以背包实际数量为准）。
 */
async function restockFromChest(bot, cfg, region, log, shouldStop) {
    if (!cfg || !cfg.enabled)
        return { ok: false, skipped: true, taken: {}, missing: {} };

    const needs = [];
    const items = cfg.items || {};
    for (const [name, count] of Object.entries(items)) {
        const n = Number(count);
        if (name && Number.isFinite(n) && n > 0)
            needs.push({ name, count: Math.floor(n) });
    }
    if (!needs.length) {
        log('自动取货：items 清单为空，跳过');
        return { ok: false, reason: 'empty-items', taken: {}, missing: {} };
    }

    const chest = findChest(bot, cfg);
    if (!chest) {
        log('自动取货：附近没有找到箱子（可在 restock.chestPos 指定坐标）');
        return { ok: false, reason: 'no-chest', taken: {}, missing: {} };
    }
    log(`自动取货：目标箱子 ${chest.x},${chest.y},${chest.z}`);

    // 可选先回仓库（/home 属于服内特性）
    if (cfg.homeName) {
        const before = bot.entity.position.clone();
        try {
            bot.chat('/home ' + cfg.homeName);
            log(`已发送 /home ${cfg.homeName}，等待到达仓库`);
        }
        catch (e) {
            log('发送 /home 失败：' + e.message);
        }
        for (let i = 0; i < 6; i++) {
            await sleep(500);
            if (typeof shouldStop === 'function' && shouldStop())
                break;
            if (bot.entity.position.distanceTo(before) > 8)
                break;
        }
        await sleep(500);
    }

    if (!(await goToChest(bot, chest, region, log, shouldStop)))
        return { ok: false, reason: 'unreachable', taken: {}, missing: {} };

    const block = blockAt(bot, chest);
    if (!block || /air/.test(String(block.name))) {
        log(`自动取货：${chest.x},${chest.y},${chest.z} 处没有箱子方块`);
        return { ok: false, reason: 'no-block', taken: {}, missing: {} };
    }

    const taken = {};
    let win = null;
    try {
        if (typeof bot.openContainer !== 'function')
            throw new Error('当前 mineflayer 版本没有 openContainer');
        win = await bot.openContainer(block);
        await sleep(400);
        const total = Number.isFinite(win.inventoryStart)
            ? win.inventoryStart
            : Math.max(0, (win.slots || []).length - 36);
        // 箱内的潜影盒留作后备
        const shulkers = [];
        for (let i = 0; i < total; i++) {
            const it = win.slots[i];
            if (it && it.name && /shulker_box$/.test(String(it.name)))
                shulkers.push({ slot: i, item: it, contents: shulkerContents(bot, it), taken: false });
        }

        for (const need of needs) {
            const have = countItem(bot, need.name);
            const remain = need.count - have;
            if (remain <= 0) {
                log(`${need.name} 已够（${have}/${need.count}）`);
                continue;
            }
            let got = 0;
            // 1) 直接按组取
            for (let i = 0; i < total && got < remain; i++) {
                const it = win.slots[i];
                if (!it || it.name !== need.name || !(it.count > 0))
                    continue;
                const n = Math.min(remain - got, it.count);
                try {
                    await win.withdraw(it.type, it.metadata ?? null, n);
                    await sleep(180);
                    // 以背包实际数量为准，防止背包满时多算
                    got = Math.max(0, countItem(bot, need.name) - have);
                }
                catch (e) {
                    log(`取出 ${need.name} 失败：${e.message}`);
                    break;
                }
            }
            // 2) 不够就整盒拿（Shift + 左键，按格子拿避免按类型拿错盒）
            let boxes = 0;
            if (got < remain) {
                for (const box of shulkers) {
                    if (got >= remain)
                        break;
                    if (box.taken)
                        continue;
                    const inside = box.contents
                        .filter((c) => c.name === need.name)
                        .reduce((n, c) => n + c.count, 0);
                    if (inside <= 0)
                        continue;
                    try {
                        await bot.clickWindow(box.slot, 0, 1);
                        await sleep(220);
                        if (win.slots[box.slot] && win.slots[box.slot].count > 0)
                            await win.withdraw(box.item.type, box.item.metadata ?? null, 1);
                        box.taken = true;
                        boxes++;
                        got = Math.min(remain, got + inside);
                        await sleep(220);
                        log(`${need.name} 不足，拿走潜影盒 1 个（内含 ${inside} 个）`);
                    }
                    catch (e) {
                        log(`拿潜影盒失败：${e.message}`);
                    }
                }
            }
            if (got > 0) {
                taken[need.name] = got;
                log(`取 ${need.name} ×${got}${boxes ? `（含 ${boxes} 个潜影盒）` : ''}`);
            }
            else {
                log(`${need.name} 没取到（箱内不足）`);
            }
        }
    }
    catch (e) {
        log('自动取货失败：' + e.message);
        return { ok: false, reason: 'error', error: e.message, taken, missing: {} };
    }
    finally {
        try {
            if (win)
                await bot.closeWindow(win);
        }
        catch (e) { /* 忽略 */ }
        await sleep(350);
    }

    const missing = {};
    for (const need of needs) {
        const lack = need.count - countItem(bot, need.name);
        if (lack > 0)
            missing[need.name] = lack;
    }
    const ok = Object.keys(missing).length === 0;
    if (!ok)
        log('取货后仍缺：' + Object.entries(missing).map(([k, v]) => `${k}×${v}`).join('、'));
    return { ok, taken, missing };
}

module.exports = {
    findChest,
    restockFromChest
};
