'use strict';
/**
 * 服内回场（可选，默认关闭）：/home <name> 与 /tpa <anchorBot>。
 * 这些是服内特性，需要服务端允许对应命令；开启前请自行确认。
 */
const { sleep } = require('./geometry');

/** 等 bot 复活完成（有实体且血量 > 0） */
async function waitRespawn(bot, timeoutMs) {
    const end = Date.now() + (Number(timeoutMs) || 15000);
    while (Date.now() < end) {
        if (bot.entity && (typeof bot.health !== 'number' || bot.health > 0))
            return true;
        await sleep(300);
    }
    return !!bot.entity;
}

/**
 * 尝试回到工作区。
 * 顺序：/home <homeName>（等 2.5s）→ /tpa <anchorBot> ×maxTries（每次等 6s）。
 * 本端只负责发 /tpa，tpaccept 由对方 bot/玩家完成。
 * @returns {Promise<{ok:boolean, via:string, skipped?:boolean}>}
 */
async function recoverToRegion(bot, cfg, center, log, shouldStop, within) {
    if (!cfg || !cfg.enabled)
        return { ok: false, via: '', skipped: true };
    const radius = Number.isFinite(within) ? within : 48;
    const isBack = () => !!bot.entity && bot.entity.position.distanceTo(center) <= radius;
    if (isBack())
        return { ok: true, via: 'already' };

    const chat = (cmd) => {
        try {
            bot.chat(cmd);
        }
        catch (e) {
            log('发送命令失败（' + cmd + '）：' + e.message);
        }
    };
    const stopped = () => (typeof shouldStop === 'function' && shouldStop());

    if (cfg.homeName) {
        chat('/home ' + cfg.homeName);
        log(`已发送 /home ${cfg.homeName}，等待回场`);
        for (let i = 0; i < 5; i++) {
            await sleep(500);
            if (stopped())
                return { ok: false, via: 'home' };
            if (isBack()) {
                log(`/home ${cfg.homeName} 回场成功`);
                return { ok: true, via: 'home' };
            }
        }
        log(`/home ${cfg.homeName} 未见回场`);
    }

    if (cfg.anchorBot) {
        const maxTries = Math.max(1, Number(cfg.maxTries) || 2);
        for (let i = 0; i < maxTries; i++) {
            if (stopped())
                break;
            chat('/tpa ' + cfg.anchorBot);
            log(`已发送 /tpa ${cfg.anchorBot}（${i + 1}/${maxTries}），等待对方 tpaccept`);
            for (let j = 0; j < 12; j++) {
                await sleep(500);
                if (stopped())
                    return { ok: false, via: 'tpa' };
                if (isBack()) {
                    log(`/tpa ${cfg.anchorBot} 回场成功`);
                    return { ok: true, via: 'tpa' };
                }
            }
            log(`/tpa ${cfg.anchorBot} 第 ${i + 1} 次未见回场`);
        }
    }

    log('回场失败（/home 与 /tpa 都没有把 bot 送回工作区）');
    return { ok: false, via: '' };
}

module.exports = {
    waitRespawn,
    recoverToRegion
};
