'use strict';
/**
 * 可选寻路支持：装了 mineflayer-pathfinder 就用它，没装则静默退化为本地行走。
 * mineflayer-pathfinder 是 optionalDependencies，require 失败不能影响整个包加载。
 */
const { Vec3 } = require('vec3');

let cached = null;
let loaded = false;

function getModule() {
    if (loaded)
        return cached;
    loaded = true;
    try {
        // 可选依赖：没装/装坏都只返回 null
        cached = require('mineflayer-pathfinder');
    }
    catch (e) {
        cached = null;
    }
    return cached;
}

/** 环境里是否可以加载寻路插件 */
function pathfinderAvailable() {
    return !!getModule();
}

/**
 * 在 bot 上安装并配置 pathfinder。
 * 与 yamb 原实现一致：限制下落高度、禁跑酷，尽量避免掉虚空。
 * 不可用或初始化失败返回 false（不抛错）。
 */
function initPathfinder(bot) {
    const pf = getModule();
    if (!pf || !bot)
        return false;
    try {
        if (!bot.pathfinder)
            bot.loadPlugin(pf.pathfinder);
        if (!bot.pathfinder)
            return false;
        if (!bot.__bbPathfinderReady) {
            const moves = new pf.Movements(bot);
            moves.maxDropDown = 2;
            moves.allowParkour = false;
            bot.pathfinder.setMovements(moves);
            bot.__bbPathfinderReady = true;
        }
        return true;
    }
    catch (e) {
        return false;
    }
}

/**
 * 用 pathfinder 走到 point 附近 range 格内。
 * @returns {Promise<true|false|null>} null 表示插件不可用（调用方应退化），
 *          true 成功，false 可用但没走到/超时。
 */
async function gotoNear(bot, point, range, timeoutMs, shouldStop) {
    if (!initPathfinder(bot))
        return null;
    if (typeof shouldStop === 'function' && shouldStop())
        return false;
    if (!bot.entity)
        return false;
    const pf = getModule();
    const goal = new pf.goals.GoalNear(
        Math.floor(point.x),
        Math.floor(point.y),
        Math.floor(point.z),
        Math.max(1, Math.ceil(Number(range) || 2))
    );
    let timer = null;
    try {
        const nav = bot.pathfinder.goto(goal);
        // 超时后 race 结束，goto 的 rejection 不能让进程报未处理异常
        if (nav && typeof nav.catch === 'function')
            nav.catch(() => { });
        const timeout = new Promise((resolve) => {
            timer = setTimeout(() => resolve('__timeout__'), Math.max(1000, Number(timeoutMs) || 10000));
        });
        const r = await Promise.race([nav, timeout]);
        if (r === '__timeout__') {
            try {
                bot.pathfinder.stop();
            }
            catch (e) { /* 忽略 */ }
            return false;
        }
        return true;
    }
    catch (e) {
        return false;
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}

module.exports = {
    pathfinderAvailable,
    initPathfinder,
    gotoNear
};
