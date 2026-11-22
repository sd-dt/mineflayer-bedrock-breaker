'use strict';
/**
 * 背包 / 附魔 / 状态效果 / 快捷栏 / 潜影盒相关逻辑。
 * 只依赖 vec3 与 geometry，不依赖任何 yamb 内部模块。
 */
const { nameOf } = require('./geometry');

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function itemsOf(bot) {
    try {
        return bot.inventory.items();
    }
    catch (e) {
        return [];
    }
}

function countItem(bot, name) {
    return itemsOf(bot).filter((i) => i.name === name).reduce((n, i) => n + i.count, 0);
}

function findItem(bot, name) {
    return itemsOf(bot).find((i) => i.name === name) || null;
}

/** 物品数字 id -> 名字（不同 minecraft-data 索引方式都试一遍） */
function itemNameById(bot, id) {
    const n = Number(id);
    if (!Number.isFinite(n))
        return '';
    try {
        const reg = bot.registry || {};
        for (const table of [reg.itemsById, reg.items]) {
            if (!table)
                continue;
            const e = table[n];
            if (e && e.name)
                return String(e.name).replace(/^minecraft:/, '');
        }
    }
    catch (e) { /* 忽略 */ }
    // minecraft-data 是 mineflayer 的传递依赖（可选），拿不到就返回空串
    try {
        const md = require('minecraft-data')(bot.version || '1.21.11');
        const e = (md.itemsById && md.itemsById[n]) || (md.items && md.items[n]);
        if (e && e.name)
            return String(e.name).replace(/^minecraft:/, '');
    }
    catch (e) { /* 忽略 */ }
    return '';
}

function isShulker(it) {
    return !!it && /shulker_box$/.test(String(it.name || ''));
}

/** 背包 + 潜影盒里的总库存 */
function countStock(bot, name) {
    let total = countItem(bot, name);
    for (const it of itemsOf(bot)) {
        if (!isShulker(it))
            continue;
        for (const e of shulkerContents(bot, it)) {
            if (e.name === name)
                total += e.count;
        }
    }
    return total;
}

/**
 * 打开潜影盒把指定物品整组拿到背包。
 * 本服支持「在背包里右键潜影盒」直接打开，不用放到地上：
 * 只发一个 window_click（右键）等窗口，盒子位置也不会变。
 * 一次最多取 3 组，避免把背包（回收空间）占满。
 */
async function extractFromShulker(bot, slot, name, want, log) {
    const box = bot.inventory.slots[slot];
    if (!box)
        return 0;
    let win = null;
    let got = 0;
    try {
        const waitOpen = (ms) => new Promise((resolve) => {
            const onOpen = (w) => { clearTimeout(timer); resolve(w); };
            const timer = setTimeout(() => { bot.removeListener('windowOpen', onOpen); resolve(null); }, ms);
            bot.once('windowOpen', onOpen);
        });
        try {
            if (bot.currentWindow)
                await bot.closeWindow(bot.currentWindow);
        }
        catch (e) { /* 忽略 */ }
        // 背包里右键潜影盒 = 打开
        bot.clickWindow(slot, 1, 0);
        win = await waitOpen(600);
        if (!win) {
            if (log)
                log('开盒失败：背包右键没有打开潜影盒');
            return 0;
        }
        await sleep(350);
        const take = Math.min(want, 3 * 64);
        let stacks = 0;
        for (let i = 0; i <= 26 && got < take && stacks < 3; i++) {
            const cur = win.slots[i];
            if (!cur || !cur.name || cur.name === 'air')
                continue;
            if (String(cur.name).replace(/^minecraft:/, '') !== name)
                continue;
            const before = countItem(bot, name);
            await bot.clickWindow(i, 0, 1);
            await sleep(180);
            const moved = countItem(bot, name) - before;
            if (moved <= 0)
                continue;
            got += moved;
            stacks++;
        }
        return got;
    }
    catch (e) {
        if (log)
            log('开潜影盒取料失败：' + e.message);
        return got;
    }
    finally {
        try {
            if (win)
                await bot.closeWindow(win);
        }
        catch (e) { /* 忽略 */ }
        await sleep(220);
    }
}

/** 背包里不够就从潜影盒里补（盒装材料也能用）；最多试 3 个盒子，避免每批白等 */
async function ensureLoose(bot, name, want, log) {
    if (countItem(bot, name) >= want)
        return true;
    let tries = 0;
    for (let slot = 9; slot <= 45 && tries < 3; slot++) {
        if (countItem(bot, name) >= want)
            break;
        const box = bot.inventory.slots[slot];
        if (!isShulker(box))
            continue;
        const list = shulkerContents(bot, box);
        const has = list.some((e) => e.name === name);
        if (list.length && !has)
            continue;
        tries++;
        await extractFromShulker(bot, slot, name, want - countItem(bot, name), log);
    }
    return countItem(bot, name) >= want;
}

const enchCache = new Map();

/** 附魔键归一化：兼容 {id:8} / [8] / "minecraft:efficiency" / 8 等写法 */
function enchantKeyOf(k) {
    if (k == null)
        return '';
    if (typeof k === 'object') {
        if (Array.isArray(k))
            return enchantKeyOf(k[0]);
        return enchantKeyOf(k.id ?? k.name ?? k.key ?? k.enchantment ?? k.value ?? k.enchant);
    }
    return String(k);
}

function findEnchantName(bot, raw) {
    const key = enchantKeyOf(raw);
    if (!key)
        return '';
    if (!/^-?\d+$/.test(key))
        return key.replace(/^minecraft:/, '');
    const id = Number(key);
    const version = bot.version || '1.21.11';
    let map = enchCache.get(version);
    if (!map) {
        map = new Map();
        const add = (e, idx) => {
            if (e == null)
                return;
            let nm = '';
            let rid = e;
            if (typeof e === 'string' || typeof e === 'number') {
                nm = String(e);
            }
            else {
                nm = String(e.name || e.displayName || e.key || '');
                rid = e.id != null ? e.id : idx;
            }
            nm = nm.replace(/^minecraft:/, '');
            if (!nm)
                return;
            const n = Number(typeof rid === 'object' && rid ? (rid.id ?? rid.name) : rid);
            if (Number.isFinite(n))
                map.set(n, nm);
            if (idx != null && Number.isFinite(Number(idx)))
                map.set(Number(idx), nm);
        };
        const scan = (src) => {
            if (!src)
                return;
            if (Array.isArray(src))
                src.forEach((e, i) => add(e, i));
            else if (typeof src === 'object')
                Object.entries(src).forEach(([k, v]) => add(v, /^\d+$/.test(k) ? Number(k) : null));
        };
        try {
            const reg = bot.registry || {};
            scan(reg.enchantmentsArray);
            scan(reg.enchantments);
        }
        catch (e) { /* 忽略 */ }
        if (!map.size) {
            // minecraft-data 是 mineflayer 的传递依赖（可选）
            try {
                const md = require('minecraft-data')(version);
                scan(md.enchantmentsArray);
                scan(md.enchantments);
            }
            catch (e) { /* 忽略 */ }
        }
        enchCache.set(version, map);
    }
    return map.get(Number(id)) || '';
}

/** 深度收集附魔键值对：兼容 [{id,level}]、{levels:{...}}、{"minecraft:efficiency":5} 等结构 */
function collectEnchants(data, out) {
    if (!data)
        return;
    if (Array.isArray(data)) {
        for (const it of data) {
            if (it && typeof it === 'object') {
                const key = it.id ?? it.enchantment ?? it.enchant ?? it.name ?? it.key;
                const lvl = it.level ?? it.lvl ?? it.value;
                if (key != null && lvl != null && Number.isFinite(Number(lvl)))
                    out.push({ key: enchantKeyOf(key), level: Number(lvl) });
                else
                    collectEnchants(it, out);
            }
        }
        return;
    }
    if (typeof data === 'object') {
        for (const [k, v] of Object.entries(data)) {
            // level/lvl/value 是等级字段，不能当附魔名
            if (/^(level|lvl|value)$/i.test(k))
                continue;
            if (typeof v === 'number')
                out.push({ key: enchantKeyOf(k), level: v });
            else
                collectEnchants(v, out);
        }
    }
}

/** 取出物品上所有附魔键值对（兼容 components 为数组或映射） */
function enchPairsOf(item) {
    const pairs = [];
    const comps = item && item.components;
    const list = Array.isArray(comps)
        ? comps
        : (comps && typeof comps === 'object' ? Object.entries(comps).map(([type, data]) => ({ type, data })) : []);
    for (const c of list) {
        if (!c || !/enchant/i.test(String(c.type || '')))
            continue;
        collectEnchants(c.data, pairs);
    }
    if (Array.isArray(item && item.enchants))
        collectEnchants(item.enchants, pairs);
    return pairs;
}

/**
 * 物品附魔等级（效率等），兼容组件与旧 NBT。
 * 整合包的附魔注册表 id 与 vanilla 不一致时（例如本服效率是 18 而不是 8），
 * 名称解析不出来，镐类按「唯一能到 5 级的附魔只有效率」兜底。
 */
function enchantLevel(bot, item, key) {
    const pairs = enchPairsOf(item);
    let best = 0;
    for (const p of pairs) {
        const nm = findEnchantName(bot, p.key).toLowerCase();
        if (nm && nm.includes(key))
            best = Math.max(best, p.level);
    }
    if (best === 0 && key === 'efficiency' && /_pickaxe$/.test(String((item && item.name) || ''))) {
        // 镐类附魔上限：效率 5、时运/耐久 3、精准采集/经验修补 1
        for (const p of pairs) {
            if (p.level >= 5)
                best = Math.max(best, p.level);
        }
    }
    return best;
}

function effectName(bot, id) {
    try {
        const reg = bot.registry || {};
        const arr = reg.effectsArray || reg.effects;
        if (Array.isArray(arr) && arr[id])
            return String(arr[id].name || '');
    }
    catch (e) { /* 忽略 */ }
    return '';
}

/** 急迫 II 及以上（amplifier >= 1）；信标效果可能是无限时长（duration 为 -1/0），不校验剩余时间 */
function hasHaste2(bot) {
    const effects = (bot.entity && bot.entity.effects) || {};
    for (const key of Object.keys(effects)) {
        const e = effects[key];
        if (!e)
            continue;
        const id = Number(e.id ?? key);
        const nm = effectName(bot, id);
        // 部分整合包的注册表名字是首字母大写的 "Haste"，必须忽略大小写；
        // 名字完全拿不到时才用 vanilla 的 id=3 兜底（整合服 id 可能偏移）
        const label = String(nm || e.name || '');
        const isHaste = label ? /haste|急迫/i.test(label) : id === 3;
        if (isHaste && Number(e.amplifier ?? -1) >= 1)
            return true;
    }
    return false;
}

/** 走到目标附近后等待信标急迫 II 生效（信标每秒刷新，给一点缓冲） */
async function waitForHaste(bot, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (hasHaste2(bot))
            return true;
        await sleep(250);
    }
    return hasHaste2(bot);
}

function pickaxeStatus(bot) {
    const picks = itemsOf(bot).filter((i) => /_pickaxe$/.test(i.name));
    let best = null;
    for (const p of picks) {
        const eff = enchantLevel(bot, p, 'efficiency');
        const goodType = p.name === 'diamond_pickaxe' || p.name === 'netherite_pickaxe';
        if (!goodType)
            continue;
        if (!best || eff > best.eff)
            best = { item: p, eff };
    }
    return { picks, best };
}

/** 环境诊断：镐子列表 + 每把镐解析到的效率 + bot 身上的状态效果 + 附魔组件原始结构 */
function envDebug(bot) {
    const picks = itemsOf(bot).filter((i) => /_pickaxe$/.test(i.name));
    const pdesc = picks.map((p) => `${p.name}(eff=${enchantLevel(bot, p, 'efficiency')})`).join(', ') || '无镐';
    const effects = (bot.entity && bot.entity.effects) || {};
    const edesc = Object.keys(effects).map((k) => {
        const e = effects[k] || {};
        const nm = effectName(bot, Number(e.id ?? k)) || String(e.id ?? k);
        return `${nm}:${Number(e.amplifier ?? 0) + 1}`;
    }).join(', ') || '无状态';
    let comp = '';
    const best = pickaxeStatus(bot).best;
    if (best) {
        try {
            const pairs = enchPairsOf(best.item);
            comp = pairs.slice(0, 8).map((p) => `${JSON.stringify(p.key)}=${p.level}→${findEnchantName(bot, p.key) || '?'}`).join(', ');
            if (!comp) {
                const raw = (best.item.components || []).filter((c) => /enchant/i.test(String(c && c.type)));
                comp = JSON.stringify(raw).slice(0, 300);
            }
        }
        catch (e) { /* 忽略 */ }
    }
    return `镐[${pdesc}] 状态[${edesc}]` + (comp ? ` 附魔:${comp}` : '');
}

/** 镐子快炸就换新的（耐久剩余 <= 5 视为将炸） */
async function equipUsablePickaxe(bot) {
    const { best, picks } = pickaxeStatus(bot);
    if (!best || best.eff < 5)
        return { ok: false, message: '没有「钻石/下界合金镐 + 效率 5」' };
    const max = Number(best.item.maxDurability || 0);
    const used = Number(best.item.durabilityUsed || 0);
    if (max > 0 && max - used <= 5) {
        const spare = picks.find((p) => p !== best.item && (p.name === 'diamond_pickaxe' || p.name === 'netherite_pickaxe')
            && Number(p.maxDurability || 0) - Number(p.durabilityUsed || 0) > 20);
        if (!spare)
            return { ok: false, message: '镐子快炸了，背包里没有备用镐' };
        try {
            await bot.equip(spare, 'hand');
            await sleep(250);
            return { ok: true, swapped: true, message: '已换用备用镐' };
        }
        catch (e) {
            return { ok: false, message: '换镐失败：' + e.message };
        }
    }
    try {
        await bot.equip(best.item, 'hand');
        await sleep(200);
        return { ok: true };
    }
    catch (e) {
        return { ok: false, message: '装备镐失败：' + e.message };
    }
}

async function equipItem(bot, name) {
    const it = findItem(bot, name);
    if (!it)
        throw new Error('背包里没有 ' + name);
    await bot.equip(it, 'hand');
    await sleep(180);
    return it;
}

// ───────────────────────────── 快捷栏 / 潜影盒窗口 ─────────────────────────────

/** 快捷栏 36~44 -> 0~8 */
function hotbarSlotOf(bot, predicate) {
    const slots = (bot.inventory && bot.inventory.slots) || [];
    for (let i = 36; i <= 44; i++) {
        const it = slots[i];
        if (it && predicate(it))
            return i - 36;
    }
    return -1;
}

/** 从当前快捷栏解析出镐/活塞/火把/粘液块的槽位（0~8），缺关键项返回 null */
function slotsFromHotbar(bot) {
    const pickSlot = hotbarSlotOf(bot, (it) => /_pickaxe$/.test(String(it.name)));
    const pistonSlot = hotbarSlotOf(bot, (it) => it.name === 'piston');
    const torchSlot = hotbarSlotOf(bot, (it) => it.name === 'redstone_torch');
    const slimeSlot = hotbarSlotOf(bot, (it) => it.name === 'slime_block');
    if (pickSlot < 0 || pistonSlot < 0 || torchSlot < 0)
        return null;
    return { pickSlot, pistonSlot, torchSlot, slimeSlot };
}

/** 把物品挪进快捷栏，返回 0~8；挪不进去返回 -1（avoid 是另一个必须保留的格子） */
async function ensureHotbar(bot, predicate, avoid = -1) {
    let slot = hotbarSlotOf(bot, predicate);
    if (slot >= 0 && slot !== avoid)
        return slot;
    const item = itemsOf(bot).find(predicate);
    if (!item)
        return -1;
    const slots = (bot.inventory && bot.inventory.slots) || [];
    let dest = -1;
    for (let i = 36; i <= 44; i++) {
        if (i - 36 === avoid)
            continue;
        if (!slots[i]) {
            dest = i - 36;
            break;
        }
    }
    if (dest < 0) {
        for (let i = 0; i <= 8; i++) {
            if (i !== avoid) {
                dest = i;
                break;
            }
        }
    }
    if (dest < 0)
        return -1;
    try {
        if (typeof bot.moveSlotItem !== 'function')
            throw new Error('no moveSlotItem');
        await bot.moveSlotItem(item.slot, dest + 36);
    }
    catch (e) {
        try {
            await bot.clickWindow(item.slot, 0, 0);
            await bot.clickWindow(dest + 36, 0, 0);
        }
        catch (e2) {
            return -1;
        }
    }
    await sleep(120);
    const now = hotbarSlotOf(bot, predicate);
    return now >= 0 ? now : -1;
}

/** 等容器窗口打开（超时返回 null） */
function waitWindowOpen(bot, ms) {
    return new Promise((resolve) => {
        if (bot.currentWindow)
            return resolve(bot.currentWindow);
        const onOpen = (w) => { clearTimeout(timer); resolve(w); };
        const timer = setTimeout(() => { bot.removeListener('windowOpen', onOpen); resolve(null); }, ms);
        bot.once('windowOpen', onOpen);
    });
}

/** 背包里右键打开一个潜影盒，拿到服务端权威窗口；没有盒子/打不开返回 null */
async function openShulkerWindow(bot, log) {
    const slots = (bot.inventory && bot.inventory.slots) || [];
    const cand = [];
    for (let s = 9; s <= 44; s++) {
        if (isShulker(slots[s]))
            cand.push(s);
    }
    try {
        if (bot.currentWindow)
            await bot.closeWindow(bot.currentWindow);
    }
    catch (e) { /* 忽略 */ }
    await sleep(60);
    for (const s of cand) {
        try {
            bot.clickWindow(s, 1, 0);
        }
        catch (e) {
            continue;
        }
        const win = await waitWindowOpen(bot, 2200);
        if (win)
            return win;
        await sleep(100);
    }
    if (log)
        log('没有可打开的潜影盒（背包里 ' + cand.length + ' 个），无法同步背包');
    return null;
}

/**
 * 用「已打开的潜影盒窗口」整理快捷栏：窗口里的槽位由服务端下发，点击带 stateId，
 * 服务端必定校验并回传 set_slot；关闭窗口时 mineflayer 会把窗口内的玩家背包整体拷回
 * bot.inventory。这样能修掉「客户端以为 0 号是活塞、服务端 0 号却是粘液块」的错位。
 */
async function arrangeHotbar(bot, log) {
    const win = await openShulkerWindow(bot, log);
    if (!win)
        return null;
    const invStart = win.inventoryStart;
    const winOf = (invSlot) => invStart + (invSlot - 9);
    const hotWin = (i) => invStart + 27 + i;
    const nmAt = (i) => nameOf(win.slots && win.slots[i]);
    const need = [
        { text: '镐', ok: (n) => /_pickaxe$/.test(n) },
        { text: '活塞', ok: (n) => n === 'piston' },
        { text: '红石火把', ok: (n) => n === 'redstone_torch' },
        { text: '粘液块', ok: (n) => n === 'slime_block' }
    ];
    const reserved = new Set();
    const picked = new Map();
    try {
        await sleep(120);
        // 第一遍：快捷栏里已有的直接留用
        for (const n of need) {
            for (let i = 0; i < 9; i++) {
                if (reserved.has(i))
                    continue;
                if (n.ok(nmAt(hotWin(i)))) {
                    reserved.add(i);
                    picked.set(n.text, i);
                    break;
                }
            }
        }
        // 第二遍：缺的从主背包搬进空位/可替换位
        for (const n of need) {
            if (picked.has(n.text))
                continue;
            let srcInv = -1;
            for (let s = 9; s <= 35; s++) {
                if (n.ok(nmAt(winOf(s)))) {
                    srcInv = s;
                    break;
                }
            }
            if (srcInv < 0) {
                if (n.text !== '粘液块')
                    log('整理快捷栏：背包里没有' + n.text);
                continue;
            }
            let dest = -1;
            for (let i = 0; i < 9; i++) {
                if (reserved.has(i))
                    continue;
                const cur = nmAt(hotWin(i));
                if (!cur || /shulker_box$/.test(cur) || (n.text === '活塞' && cur === 'golden_carrot')) {
                    dest = i;
                    break;
                }
            }
            if (dest < 0) {
                log('整理快捷栏：没有空位放' + n.text);
                continue;
            }
            const destHad = !!win.slots[hotWin(dest)];
            await bot.clickWindow(winOf(srcInv), 0, 0);
            await sleep(90);
            await bot.clickWindow(hotWin(dest), 0, 0);
            await sleep(110);
            // 目标格原本有东西：光标里是被换下来的方块，放回源槽
            if (destHad || !n.ok(nmAt(hotWin(dest)))) {
                await bot.clickWindow(winOf(srcInv), 0, 0);
                await sleep(110);
            }
            log('整理快捷栏：' + n.text + ' ' + srcInv + ' -> 热键栏 ' + dest + '（现=' + nmAt(hotWin(dest)) + '）');
            reserved.add(dest);
            picked.set(n.text, dest);
        }
    }
    catch (e) {
        if (log)
            log('整理快捷栏失败：' + e.message);
    }
    finally {
        try {
            await bot.closeWindow(win);
        }
        catch (e) { /* 忽略 */ }
        await sleep(260);
    }
    const slots = slotsFromHotbar(bot);
    if (log) {
        const bar = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((i) => {
            const it = (bot.inventory.slots || [])[36 + i];
            return it ? String(it.name).replace(/^minecraft:/, '').slice(0, 10) + 'x' + it.count : '-';
        }).join(' ');
        log('整理后快捷栏 [' + bar + '] 槽位=' + JSON.stringify(slots));
    }
    return slots;
}

/** 一次性确保镐、活塞、火把、粘液块都待在快捷栏，返回槽位（0~8） */
async function prepHotbar(bot) {
    const pick = await equipUsablePickaxe(bot);
    if (!pick.ok)
        return null;
    const bestPick = pickaxeStatus(bot).best;
    if (!bestPick || !bestPick.item)
        return null;
    const pickSlot = await ensureHotbar(bot, (it) => it.type === bestPick.item.type);
    if (pickSlot < 0)
        return null;
    const pistonSlot = await ensureHotbar(bot, (it) => it.name === 'piston', pickSlot);
    const torchSlot = await ensureHotbar(bot, (it) => it.name === 'redstone_torch', pistonSlot);
    const slimeSlot = await ensureHotbar(bot, (it) => it.name === 'slime_block', torchSlot);
    return { pickSlot, pistonSlot, torchSlot, slimeSlot };
}

// ───────────────────────────── 物品数据 / 进食 ─────────────────────────────

function flatContainerData(bot, data) {
    const out = [];
    if (!data)
        return out;
    const list = Array.isArray(data) ? data : (data.contents || data.items || data.slots || []);
    if (!Array.isArray(list))
        return out;
    for (const e of list) {
        if (!e)
            continue;
        const nested = e.item || e;
        let name = '';
        if (typeof nested === 'string')
            name = nested;
        else if (nested.name)
            name = String(nested.name);
        else {
            const id = nested.id ?? nested.itemId ?? nested.item;
            if (typeof id === 'string')
                name = id;
            else if (typeof id === 'number')
                name = itemNameById(bot, id);
        }
        name = String(name || '').replace(/^minecraft:/, '');
        const count = Number(nested.count ?? nested.itemCount ?? e.count ?? 0);
        if (name && count > 0)
            out.push({ name, count });
    }
    return out;
}

/** 读取潜影盒（物品组件 container）里的物品清单 */
function shulkerContents(bot, item) {
    const out = [];
    for (const c of (item && item.components) || []) {
        if (c && c.type === 'container')
            out.push(...flatContainerData(bot, c.data));
    }
    return out;
}

/** 材料统计（盒装的材料也算库存） */
function materialReport(bot) {
    return {
        piston: countStock(bot, 'piston'),
        torch: countStock(bot, 'redstone_torch'),
        slime: countStock(bot, 'slime_block')
    };
}

/** 饥饿阈值：饱食度低于 7 就不能疾跑（也无法自然回血），到点先吃饭 */
const FOOD_EAT = 6;

/** 自动进食：吃背包里的食物（默认金胡萝卜，一次只吃一个，吃完返回） */
async function eatIfHungry(bot, log, foodItem = 'golden_carrot') {
    const food = Number(bot.food);
    if (!Number.isFinite(food) || food > FOOD_EAT)
        return false;
    const it = findItem(bot, foodItem);
    if (!it) {
        log(`饱食度 ${food}，但背包里没有 ${foodItem}`);
        return false;
    }
    try {
        if (!bot.heldItem || bot.heldItem.type !== it.type)
            await bot.equip(it, 'hand');
        await bot.consume();
        log(`饱食度 ${food}，已吃 ${foodItem}（现在 ${bot.food}）`);
        return true;
    }
    catch (e) {
        log(`进食失败：${e.message}`);
        return false;
    }
}

/** 把多余的材料组塞进潜影盒：每种材料保留 keep 组，其余存箱腾空位 */
async function stowExcessToShulker(bot, log, keep = 2) {
    const plan = [];
    for (const name of ['piston', 'redstone_torch', 'slime_block']) {
        const stacks = bot.inventory.items()
            .filter((it) => it.name === name)
            .sort((a, b) => b.count - a.count);
        for (let i = keep; i < stacks.length; i++)
            plan.push(stacks[i]);
    }
    if (!plan.length)
        return 0;
    const win = await openShulkerWindow(bot, log);
    if (!win)
        return 0;
    const invStart = win.inventoryStart;
    const winOf = (s) => invStart + (s - 9);
    let moved = 0;
    try {
        await sleep(100);
        for (const it of plan) {
            let dest = -1;
            for (let d = 0; d < 27; d++) {
                const cur = win.slots[d];
                if (!cur) {
                    dest = d;
                    break;
                }
                if (nameOf(cur) === it.name && cur.count < 64) {
                    dest = d;
                    break;
                }
            }
            if (dest < 0)
                break;
            await bot.clickWindow(winOf(it.slot), 0, 0);
            await sleep(80);
            await bot.clickWindow(dest, 0, 0);
            await sleep(120);
            moved++;
        }
        if (moved)
            log(`背包太满：存入潜影盒 ${moved} 组材料，每种保留 ${keep} 组`);
    }
    catch (e) {
        log('存入潜影盒失败：' + e.message);
    }
    finally {
        try {
            await bot.closeWindow(win);
        }
        catch (e) { /* 忽略 */ }
        await sleep(260);
    }
    return moved;
}

/**
 * 保证背包至少有 n 个空格子（吸取地面掉落物需要空间）。
 * 先把自己多余的材料塞进潜影盒，再丢明确是垃圾的方块/杂物；
 * 工具、磁铁、保留的材料一律不碰。
 */
async function ensureFreeSlots(bot, n, log) {
    const countEmpty = () => {
        let empty = 0;
        for (let i = 9; i <= 44; i++) {
            if (!bot.inventory.slots[i])
                empty++;
        }
        return empty;
    };
    let empty = countEmpty();
    if (empty >= n)
        return true;
    // 1) 材料塞箱子
    if (await stowExcessToShulker(bot, log)) {
        empty = countEmpty();
        if (empty >= n)
            return true;
    }
    // 2) 仍然不够再丢垃圾
    const junk = /^(cobblestone|dirt|gravel|flint|andesite|diorite|granite|tuff|netherrack|deepslate|cobbled_deepslate|bone_meal|rotten_flesh|poisonous_potato|string|feather|lily_pad|stick|wheat_seeds|beetroot_seeds|pumpkin_seeds|melon_seeds)$/;
    let dropped = 0;
    for (const it of bot.inventory.items()) {
        if (empty >= n)
            break;
        if (!junk.test(it.name))
            continue;
        try {
            await bot.tossStack(it);
            empty++;
            dropped++;
        }
        catch (e) { /* 忽略 */ }
    }
    if (dropped)
        log(`清理背包垃圾 ${dropped} 组，留出 ${n} 个空格子（当前空位 ${empty}）`);
    if (empty < n)
        log(`警告：背包只有 ${empty} 个空格子，建议至少留 ${n} 个`);
    return empty >= n;
}

module.exports = {
    sleep,
    itemsOf,
    countItem,
    findItem,
    itemNameById,
    isShulker,
    countStock,
    extractFromShulker,
    ensureLoose,
    enchantKeyOf,
    findEnchantName,
    collectEnchants,
    enchPairsOf,
    enchantLevel,
    effectName,
    hasHaste2,
    waitForHaste,
    pickaxeStatus,
    envDebug,
    equipUsablePickaxe,
    equipItem,
    hotbarSlotOf,
    slotsFromHotbar,
    ensureHotbar,
    waitWindowOpen,
    openShulkerWindow,
    stowExcessToShulker,
    ensureFreeSlots,
    arrangeHotbar,
    prepHotbar,
    flatContainerData,
    shulkerContents,
    materialReport,
    eatIfHungry
};
