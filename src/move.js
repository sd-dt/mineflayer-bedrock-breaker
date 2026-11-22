'use strict';
/**
 * 本地移动实现（替代 yamb 的 entity-utils.walkDirectTo / pathing.gotoSmart）。
 * 装了 mineflayer-pathfinder 时优先用它的 A* 寻路；没装则静默退化为
 * 「直线走 + 简单绕行 + 防掉坑检查」，长距离/复杂地形可能走不到。
 */
const { Vec3 } = require('vec3');
const {
    REACH,
    sleep,
    DIRS,
    blockAt,
    isSolid,
    isReplaceable,
    placeAny,
    distToCell
} = require('./geometry');
const { countItem, findItem } = require('./inventory');
const { gotoNear } = require('./pathing');

const PAD_MATERIALS = ['slime_block', 'cobblestone', 'stone', 'dirt', 'netherrack', 'deepslate', 'andesite', 'diorite', 'granite', 'oak_planks'];

/** 脚下不是实心方块时，用背包方块垫一块，避免掉虚空 */
async function ensureFloor(bot, log) {
    const p = bot.entity.position.floored();
    const below = p.offset(0, -1, 0);
    const b = blockAt(bot, below);
    if (isSolid(b))
        return true;
    if (!isReplaceable(b) && b)
        return true;
    const material = PAD_MATERIALS.find((n) => countItem(bot, n) > 0);
    if (!material) {
        log('脚下是空的，且背包没有垫脚方块');
        return false;
    }
    const item = findItem(bot, material);
    const r = await placeAny(bot, below, item, material);
    if (r.ok) {
        log(`已垫脚 ${material} @ ${below.x},${below.y},${below.z}`);
        return true;
    }
    return false;
}

/**
 * 朝目标行走。装了寻路插件时优先用 A* 走到附近；否则/失败后退化为直线走。
 * opts: { range, timeoutMs, guardVoid, minY, shouldStop, usePathfinder }
 */
async function walkDirectTo(bot, dest, opts = {}) {
    const range = Number.isFinite(opts.range) ? opts.range : 1.5;
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 4000;
    const guardVoid = opts.guardVoid !== false;
    const minY = Number.isFinite(opts.minY) ? opts.minY : null;
    const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
    // 优先寻路插件（不可用时 gotoNear 返回 null）
    if (opts.usePathfinder !== false) {
        const pf = await gotoNear(bot, dest, range, Math.min(timeoutMs, 10000), shouldStop);
        if (pf === true)
            return true;
    }
    const deadline = Date.now() + timeoutMs;
    let last = Infinity;
    let stuck = 0;
    let ok = false;
    try {
        while (Date.now() < deadline) {
            if (shouldStop())
                break;
            const p = bot.entity.position;
            if (minY != null && p.y < minY)
                break;
            const dx = dest.x - p.x;
            const dz = dest.z - p.z;
            const d = Math.hypot(dx, dz);
            if (d <= range) {
                ok = true;
                break;
            }
            if (d > last - 0.05)
                stuck++;
            else
                stuck = 0;
            last = d;
            if (stuck >= 12)
                break;
            // 转向目标（yaw 0 朝 +z，90° 朝 -x）
            try {
                const yaw = Math.atan2(-dx, dz);
                if (Number.isFinite(yaw)) {
                    const r = bot.look(yaw, 0, true);
                    if (r && typeof r.catch === 'function')
                        r.catch(() => { });
                }
            }
            catch (e) { /* 忽略 */ }
            // 防掉坑：下一个格子脚下没有实心块就停下，等上层垫脚/换路
            if (guardVoid) {
                const feetX = Math.floor(p.x);
                const feetZ = Math.floor(p.z);
                const fx = Math.floor(p.x + (dx / d) * 0.9);
                const fz = Math.floor(p.z + (dz / d) * 0.9);
                if ((fx !== feetX || fz !== feetZ) && !isSolid(blockAt(bot, new Vec3(fx, Math.floor(p.y) - 1, fz))))
                    break;
            }
            bot.setControlState('forward', true);
            if (stuck >= 5 && bot.entity.onGround) {
                bot.setControlState('jump', true);
                setTimeout(() => {
                    try {
                        bot.setControlState('jump', false);
                    }
                    catch (e) { /* 忽略 */ }
                }, 250);
            }
            await sleep(80);
        }
    }
    finally {
        try {
            bot.setControlState('forward', false);
            bot.setControlState('jump', false);
        }
        catch (e) { /* 忽略 */ }
    }
    return ok;
}

/**
 * 简化版「智能寻路」：优先用寻路插件走到附近；不可用/失败后
 * 退化为直线走 + 左右侧移 2 格重试。
 */
async function gotoSmart(bot, target, opts = {}) {
    const range = Number.isFinite(opts.range) ? opts.range : 2;
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 9000;
    const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
    const minY = opts.minY;
    const start = Date.now();
    const pf = await gotoNear(bot, target, range, Math.min(timeoutMs, 6000), shouldStop);
    if (pf === true)
        return { ok: true };
    if (Date.now() - start >= timeoutMs)
        return { ok: false };
    const walk = (dest, o) => walkDirectTo(bot, dest, Object.assign({
        guardVoid: true,
        minY,
        shouldStop,
        usePathfinder: false
    }, o));
    if (await walk(target, { range, timeoutMs: Math.min(6000, timeoutMs - (Date.now() - start)) }))
        return { ok: true };
    for (const sign of [1, -1]) {
        if (shouldStop() || Date.now() - start > timeoutMs)
            break;
        const p = bot.entity.position;
        const dx = target.x - p.x;
        const dz = target.z - p.z;
        const d = Math.hypot(dx, dz) || 1;
        const side = new Vec3(p.x + (-dz / d) * 2 * sign, target.y, p.z + (dx / d) * 2 * sign);
        await walk(side, { range: 0.8, timeoutMs: 1600 });
        if (shouldStop() || Date.now() - start > timeoutMs)
            break;
        if (await walk(target, { range, timeoutMs: 4000 }))
            return { ok: true };
    }
    const p = bot.entity.position;
    return { ok: Math.hypot(target.x - p.x, target.z - p.z) <= range + 1.5 };
}

/**
 * 走到基岩附近。替代原来的寻路插件（限制下落高度、禁跑酷）：
 * 这里用带防掉坑检查的直线行走，走不到就返回 false。
 */
async function goNearTarget(bot, T, log, opts = {}) {
    try {
        if (!(await ensureFloor(bot, log)))
            return false;
        const r = await gotoSmart(bot, T, Object.assign({ range: 2.5, timeoutMs: 9000 }, opts));
        if (!r.ok)
            log('寻路未完全到位，尝试直走');
        if (distToCell(bot, T) > 3.2)
            await walkDirectTo(bot, T.offset(0.5, 0.5, 0.5), Object.assign({ range: 2.5, timeoutMs: 2500 }, opts, { guardVoid: true, usePathfinder: false }));
        await ensureFloor(bot, log);
        const d = distToCell(bot, T);
        if (d > REACH) {
            log(`无法靠近基岩（还剩 ${d.toFixed(1)} 格）`);
            return false;
        }
        return true;
    }
    catch (e) {
        log('靠近基岩异常：' + e.message);
        return false;
    }
}

/**
 * 从远处走回现场：按 8 格一小段推进。
 * 直接走远点会因为目标区块没加载而失败，分段走就不会。
 */
async function walkBackTo(bot, dest, log, opts = {}) {
    const minY = Number.isFinite(opts.minY) ? opts.minY : null;
    const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
    const deadline = Date.now() + (Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 240000);
    let stuck = 0;
    let lastD = Infinity;
    log(`开始走回现场（目标 ${dest.x},${dest.y},${dest.z}）`);
    while (Date.now() < deadline) {
        if (shouldStop())
            return false;
        const p = bot.entity.position;
        if (minY != null && p.y < minY) {
            log('回场途中掉出平台，停止');
            return false;
        }
        const dx = dest.x - p.x;
        const dz = dest.z - p.z;
        const d = Math.hypot(dx, dz);
        if (d <= 10)
            return true;
        if (d > lastD - 1)
            stuck++;
        else
            stuck = 0;
        lastD = d;
        if (stuck >= 6) {
            log(`回场卡住（还剩 ${Math.round(d)} 格）`);
            return false;
        }
        const step = Math.min(8, d);
        const wp = new Vec3(p.x + (dx / d) * step, p.y, p.z + (dz / d) * step);
        let ok = false;
        try {
            const r = await gotoSmart(bot, wp, { range: 2, timeoutMs: 9000, minY, shouldStop });
            ok = !!r.ok;
        }
        catch (e) { /* 忽略 */ }
        if (!ok) {
            try {
                await walkDirectTo(bot, wp.offset(0.5, 0, 0.5), { range: 1.2, timeoutMs: 4000, minY, shouldStop, usePathfinder: false });
            }
            catch (e) { /* 忽略 */ }
        }
        const now = bot.entity.position;
        const nd = Math.hypot(dest.x - now.x, dest.z - now.z);
        if (Math.round(nd) % 40 === 0 || nd < 30)
            log(`回场中：还剩 ${Math.round(nd)} 格`);
    }
    return Math.hypot(dest.x - bot.entity.position.x, dest.z - bot.entity.position.z) <= 12;
}

/** 如果正站在要挖的基岩上方，先挪到旁边有实心支撑的格子（避免挖穿自己脚下的地板掉虚空） */
async function stepOffBedrock(bot, T, log, lo, hi, opts = {}) {
    const feet = bot.entity.position.floored();
    if (!feet.offset(0, -1, 0).equals(T))
        return true;
    // 四个方向的落脚点里，优先选「离选区中心更近」的，避免每次都固定往北走再折返
    const cx = lo ? (lo.x + hi.x) / 2 : feet.x;
    const cz = lo ? (lo.z + hi.z) / 2 : feet.z;
    const cands = [];
    for (const d of DIRS) {
        if (d.name === 'up' || d.name === 'down')
            continue;
        const p = feet.plus(d.d);
        if (p.equals(T) || !isSolid(blockAt(bot, p.offset(0, -1, 0))))
            continue;
        cands.push({ p, score: Math.abs(p.x - cx) + Math.abs(p.z - cz) });
    }
    cands.sort((a, b) => a.score - b.score);
    for (const c of cands) {
        try {
            await walkDirectTo(bot, c.p.offset(0.5, 0, 0.5), Object.assign({ range: 0.9, timeoutMs: 1500 }, opts, { guardVoid: true }));
        }
        catch (e) { /* 忽略 */ }
        const now = bot.entity.position.floored();
        if (!now.offset(0, -1, 0).equals(T)) {
            log('先离开要挖的基岩上方');
            return true;
        }
    }
    return false;
}

/** 空气里挖矿速度会被除以 5，必须落地才能瞬挖活塞 */
async function waitOnGround(bot, timeoutMs) {
    if (bot.entity.onGround)
        return true;
    const end = Date.now() + (timeoutMs || 1500);
    while (Date.now() < end) {
        await sleep(120);
        if (bot.entity.onGround)
            return true;
    }
    return !!bot.entity.onGround;
}

module.exports = {
    ensureFloor,
    walkDirectTo,
    gotoSmart,
    goNearTarget,
    walkBackTo,
    stepOffBedrock,
    waitOnGround
};
