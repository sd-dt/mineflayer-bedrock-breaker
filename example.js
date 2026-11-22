/**
 * ⚠️ Beta 版本，未完成、不稳定，仅供测试
 *
 * 最小可跑示例：连接服务器 -> 等 spawn -> 破一块 8×8 单层区域 -> 打印结果。
 *
 * 用法：
 *   node example.js [host] [port] [username] [version] [baseX] [baseY] [baseZ]
 *
 * 例：
 *   node example.js 127.0.0.1 25565 BedrockBot 1.21.4 0 255 0
 *
 * 区域为 (baseX..baseX+7, baseY..baseY, baseZ..baseZ+7) 的单层 8×8。
 * 运行前请确认：bot 在信标急迫 II 范围内、背包有活塞/红石火把/粘液块、
 * 手持或背包里有钻石/下界合金镐（效率 5）。
 */
'use strict';
const mineflayer = require('mineflayer');
const { BedrockBreaker } = require('./src/bedrock');

const BETA = '⚠️ Beta 版本，未完成、不稳定，仅供测试';

function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
}

async function main() {
    const argv = process.argv.slice(2);
    const host = argv[0] || process.env.MC_HOST || '127.0.0.1';
    const port = num(argv[1] || process.env.MC_PORT, 25565);
    const username = argv[2] || process.env.MC_USER || 'BedrockBot';
    const version = argv[3] || process.env.MC_VERSION || '1.21.4';
    const baseX = num(argv[4], 0);
    const baseY = num(argv[5], 255);
    const baseZ = num(argv[6], 0);

    console.log(BETA);
    console.log(`连接 ${host}:${port}，用户 ${username}，版本 ${version}，区域 X${baseX}..${baseX + 7} Y${baseY} Z${baseZ}..${baseZ + 7}`);

    const bot = mineflayer.createBot({
        host,
        port,
        username,
        version,
        auth: 'offline'
    });

    bot.on('error', (e) => console.error('连接/运行错误：', e && e.message ? e.message : e));
    bot.on('kicked', (reason) => console.error('被服务器踢出：', reason));

    bot.once('spawn', async () => {
        console.log(`已 spawn，当前位置 ${bot.entity.position}`);

        const bb = new BedrockBreaker(bot, {
            region: { x1: baseX, y1: baseY, z1: baseZ, x2: baseX + 7, y2: baseY, z2: baseZ + 7 },
            batchMax: 4,
            pistonGapMs: 45,
            maxRetries: 3,
            onLog: (msg) => console.log('[bb]', msg),
            onProgress: ({ done, failed, total }) => console.log(`[进度] 成功 ${done}，失败 ${failed}，共 ${total}`),
            onDeath: (info) => console.warn('[死亡]', info),
            onOutOfRegion: (info) => console.warn('[离场]', info)
        });

        process.on('SIGINT', () => {
            console.log('收到中断信号，停止破基岩…');
            bb.stop();
        });

        try {
            const result = await bb.run();
            console.log('运行结果：', result);
        }
        catch (e) {
            console.error('运行失败：', e && e.message ? e.message : e);
        }
        finally {
            console.log(BETA);
            bot.quit('bedrock-breaker 示例结束');
            setTimeout(() => process.exit(0), 800);
        }
    });
}

main();
