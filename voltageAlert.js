/**
 * Telegram-алерт по напряжению на розетке «ввод» (физически SOCKET1 / bf3c70a960958bcf11ruml,
 * в БД — obogrevatel / «Обогреватель»). Вызывается из POST /monitor после опроса Tuya.
 *
 * Порог «аномалия»: voltage < VOLTAGE_LOW или > VOLTAGE_HIGH (env, по умолчанию 195 / 250).
 * Ложное срабатывание: 0 / null / offlineфлайн / ошибка Tuya / voltage < OUTAGE_BELOW_V (50 В)
 * считаются отключением или отсутствием данных — НЕ низким напряжением, алерт не шлётся.
 * Нужны CONFIRM_POLLS (2) подряд аномальных опросов.
 *
 * Эпизод: одно silent sendMessage; дальше editMessageText на каждом опросе (skip если текст
 * тот же; «message is not modified» глотаем). Возврат в норму → «в норме с HH:MM»; повторная
 * аномалия в том же эпизоде продолжает его. Непрерывная норма > RECOVERY_MIN мин → deleteMessage.
 *
 * Отключение во время эпизода не считает ни нормой, ни аномалией: сообщение оставляем,
 * таймер восстановления сбрасывается (нужна непрерывная норма). Долгое отключение — ждём.
 *
 * После удаления — cooldown VOLTAGE_ALERT_COOLDOWN_MIN (по умолчанию 10). Аномалия в cooldown
 * не шлёт сообщение; после окончания cooldown алертим, если условие всё ещё аномально
 * (с учётом 2 подряд).
 *
 * Состояние в MySQL (voltage_alert_state), оптимистичная запись — несколько инстансов Cloud Run
 * не дублируют sendMessage. Без TELEGRAM_BOT_TOKEN / TELEGRAM_VOLTAGE_CHAT_ID фича выключена
 * (один лог), токен никогда не логируем.
 */
const axios = require('axios');

const STATE_KEY = 'voltage_vvod';
const OUTAGE_BELOW_V = 50;
const CONFIRM_POLLS = 2;
const RECOVERY_MIN_DEFAULT = 5;
const KYIV_TZ = 'Europe/Kiev';

function readConfig(env = process.env) {
    const low = Number(env.VOLTAGE_LOW != null ? env.VOLTAGE_LOW : 195);
    const high = Number(env.VOLTAGE_HIGH != null ? env.VOLTAGE_HIGH : 250);
    const cooldownMin = Math.max(0, parseInt(env.VOLTAGE_ALERT_COOLDOWN_MIN || '10', 10) || 10);
    const recoveryMin = Math.max(1, parseInt(env.VOLTAGE_ALERT_RECOVERY_MIN || String(RECOVERY_MIN_DEFAULT), 10) || RECOVERY_MIN_DEFAULT);
    const token = (env.TELEGRAM_BOT_TOKEN || '').trim();
    const chatId = (env.TELEGRAM_VOLTAGE_CHAT_ID || '').trim();
    return {
        low: Number.isFinite(low) ? low : 195,
        high: Number.isFinite(high) ? high : 250,
        cooldownMin,
        recoveryMin,
        token,
        chatId,
        enabled: Boolean(token && chatId),
    };
}

/**
 * @param {{ isOnline?: boolean, voltageV?: number|null, error?: string|null }} reading
 * @param {{ low: number, high: number }} cfg
 * @returns {'outage'|'low'|'high'|'normal'}
 */
function classifyReading(reading, cfg) {
    if (!reading || reading.error || reading.isOnline !== true) return 'outage';
    const v = reading.voltageV;
    if (v === null || v === undefined || Number.isNaN(Number(v))) return 'outage';
    const n = Number(v);
    if (n < OUTAGE_BELOW_V) return 'outage';
    if (n < cfg.low) return 'low';
    if (n > cfg.high) return 'high';
    return 'normal';
}

function formatKyivTime(ms) {
    if (ms == null || !Number.isFinite(ms)) return '—';
    return new Intl.DateTimeFormat('uk-UA', {
        timeZone: KYIV_TZ,
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
    }).format(new Date(ms));
}

function formatVolts(v) {
    if (v == null || Number.isNaN(Number(v))) return '—';
    const n = Number(v);
    return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * Текст Telegram-сообщения эпизода (русский).
 * @param {object} st
 * @param {{ recovering?: boolean }} opts
 */
function buildMessageText(st, opts = {}) {
    const kindLabel = st.kind === 'high' ? 'Высокое напряжение' : 'Низкое напряжение';
    const lines = [
        `⚠️ ${kindLabel}: ${formatVolts(st.lastV)} В`,
        `Мин: ${formatVolts(st.minV)} В, макс: ${formatVolts(st.maxV)} В`,
        `Начало: ${formatKyivTime(st.episodeStartMs)}`,
    ];
    if (opts.recovering || st.phase === 'recovering') {
        lines.push(`В норме с ${formatKyivTime(st.normalSinceMs)}`);
    }
    lines.push(`Обновлено: ${formatKyivTime(st.lastUpdateMs)}`);
    return lines.join('\n');
}

function blankState() {
    return {
        phase: 'idle',
        messageId: null,
        kind: null,
        episodeStartMs: null,
        minV: null,
        maxV: null,
        lastV: null,
        lastUpdateMs: null,
        normalSinceMs: null,
        abnormalStreak: 0,
        cooldownUntilMs: null,
        lastText: null,
    };
}

function applyAbnormalStats(st, voltage, now, kind) {
    const v = Number(voltage);
    st.kind = kind;
    st.lastV = v;
    st.lastUpdateMs = now;
    st.minV = st.minV == null ? v : Math.min(st.minV, v);
    st.maxV = st.maxV == null ? v : Math.max(st.maxV, v);
}

/**
 * Чистая функция переходов.
 * @param {object|null} prev
 * @param {{ isOnline?: boolean, voltageV?: number|null, error?: string|null }} reading
 * @param {number} now
 * @param {object} cfg from readConfig()
 * @returns {{ next: object, actions: Array<{type:string, text?:string, messageId?:number}> }}
 */
function computeVoltageTransition(prev, reading, now = Date.now(), cfg = readConfig()) {
    const st = prev ? { ...blankState(), ...prev } : blankState();
    const cls = classifyReading(reading, cfg);
    const actions = [];
    const voltage = reading && reading.voltageV != null ? Number(reading.voltageV) : null;

    // Cooldown: ждём до cooldownUntilMs, копим streak; по истечении — как idle с учётом streak.
    if (st.phase === 'cooldown') {
        if (now < (st.cooldownUntilMs || 0)) {
            if (cls === 'low' || cls === 'high') {
                st.abnormalStreak = (st.abnormalStreak || 0) + 1;
                st.kind = cls;
                st.lastV = voltage;
                st.lastUpdateMs = now;
            } else {
                st.abnormalStreak = 0;
                if (cls === 'normal' && voltage != null) {
                    st.lastV = voltage;
                    st.lastUpdateMs = now;
                }
            }
            return { next: st, actions };
        }
        // cooldown закончился
        st.phase = 'idle';
        st.cooldownUntilMs = null;
        st.messageId = null;
        st.lastText = null;
        st.episodeStartMs = null;
        st.minV = null;
        st.maxV = null;
        st.normalSinceMs = null;
        // fall through with preserved abnormalStreak / kind / lastV
    }

    const startEpisode = (kind) => {
        applyAbnormalStats(st, voltage, now, kind);
        if (st.episodeStartMs == null) st.episodeStartMs = now;
        st.phase = 'active';
        st.normalSinceMs = null;
        st.abnormalStreak = CONFIRM_POLLS;
        const text = buildMessageText(st);
        st.lastText = text;
        if (st.messageId == null) {
            actions.push({ type: 'send', text });
        } else if (text !== prev?.lastText) {
            actions.push({ type: 'edit', messageId: st.messageId, text });
        }
    };

    const editIfChanged = () => {
        const recovering = st.phase === 'recovering';
        const text = buildMessageText(st, { recovering });
        if (st.messageId != null && text !== st.lastText) {
            actions.push({ type: 'edit', messageId: st.messageId, text });
            st.lastText = text;
        } else {
            st.lastText = text;
        }
    };

    if (st.phase === 'idle' || st.phase === 'confirming') {
        if (cls === 'low' || cls === 'high') {
            st.abnormalStreak = (st.abnormalStreak || 0) + 1;
            st.kind = cls;
            st.lastV = voltage;
            st.lastUpdateMs = now;
            st.minV = st.minV == null ? voltage : Math.min(st.minV, voltage);
            st.maxV = st.maxV == null ? voltage : Math.max(st.maxV, voltage);
            if (st.abnormalStreak >= CONFIRM_POLLS) {
                st.episodeStartMs = now;
                startEpisode(cls);
            } else {
                st.phase = 'confirming';
            }
        } else {
            st.abnormalStreak = 0;
            st.phase = 'idle';
            st.minV = null;
            st.maxV = null;
            if (cls === 'normal' && voltage != null) {
                st.lastV = voltage;
                st.lastUpdateMs = now;
            }
        }
        return { next: st, actions };
    }

    if (st.phase === 'active' || st.phase === 'recovering') {
        // Повторная отправка, если предыдущий инстанс успел записать phase, но не message_id
        if (st.messageId == null && (st.phase === 'active' || st.phase === 'recovering')) {
            const text = buildMessageText(st, { recovering: st.phase === 'recovering' });
            st.lastText = text;
            actions.push({ type: 'send', text });
        }

        if (cls === 'outage') {
            // Не норма и не аномалия: сообщение оставляем, непрерывность нормы рвём.
            st.normalSinceMs = null;
            if (st.phase === 'recovering') st.phase = 'active';
            return { next: st, actions };
        }

        if (cls === 'low' || cls === 'high') {
            applyAbnormalStats(st, voltage, now, cls);
            st.phase = 'active';
            st.normalSinceMs = null;
            st.abnormalStreak = CONFIRM_POLLS;
            editIfChanged();
            return { next: st, actions };
        }

        // normal
        st.lastV = voltage;
        st.lastUpdateMs = now;
        if (st.phase !== 'recovering' || st.normalSinceMs == null) {
            st.normalSinceMs = now;
        }
        st.phase = 'recovering';
        st.abnormalStreak = 0;
        editIfChanged();

        const recoveryMs = cfg.recoveryMin * 60 * 1000;
        if (st.normalSinceMs != null && now - st.normalSinceMs >= recoveryMs) {
            if (st.messageId != null) {
                actions.push({ type: 'delete', messageId: st.messageId });
            }
            // убрать send/edit этого же тика — удаляем
            for (let i = actions.length - 1; i >= 0; i--) {
                if (actions[i].type === 'edit' || actions[i].type === 'send') actions.splice(i, 1);
            }
            const cooldownUntil = now + cfg.cooldownMin * 60 * 1000;
            return {
                next: {
                    ...blankState(),
                    phase: 'cooldown',
                    cooldownUntilMs: cooldownUntil,
                    lastV: voltage,
                    lastUpdateMs: now,
                    abnormalStreak: 0,
                },
                actions,
            };
        }
        return { next: st, actions };
    }

    return { next: st, actions };
}

function createMysqlVoltageAlertStateRepo(getPool) {
    let ensured = null;
    const pool = () => getPool();
    function ensure() {
        if (!ensured) {
            ensured = pool().query(
                `CREATE TABLE IF NOT EXISTS voltage_alert_state (
                    state_key VARCHAR(32) PRIMARY KEY,
                    state_json TEXT NOT NULL,
                    updated_at DATETIME NOT NULL COMMENT 'UTC'
                )`
            ).catch((e) => { ensured = null; throw e; });
        }
        return ensured;
    }
    async function load(key) {
        await ensure();
        const [rows] = await pool().query(
            'SELECT state_json FROM voltage_alert_state WHERE state_key = ?',
            [key]
        );
        if (!rows.length) return { exists: false, raw: null, state: null };
        let state = null;
        try { state = JSON.parse(rows[0].state_json); } catch (_) { state = null; }
        return { exists: true, raw: rows[0].state_json, state };
    }
    /** Оптимистичная запись: true, если никто не обновил строку между load и save. */
    async function save(key, prevRaw, next) {
        await ensure();
        const json = JSON.stringify(next);
        if (prevRaw == null) {
            const [r] = await pool().query(
                'INSERT IGNORE INTO voltage_alert_state (state_key, state_json, updated_at) VALUES (?, ?, UTC_TIMESTAMP())',
                [key, json]
            );
            return r.affectedRows > 0;
        }
        const [r] = await pool().query(
            'UPDATE voltage_alert_state SET state_json = ?, updated_at = UTC_TIMESTAMP() WHERE state_key = ? AND state_json = ?',
            [json, key, prevRaw]
        );
        return r.affectedRows > 0;
    }
    /** Безусловная запись после успешного sendMessage (чтобы не потерять message_id). */
    async function saveForce(key, next) {
        await ensure();
        await pool().query(
            `INSERT INTO voltage_alert_state (state_key, state_json, updated_at) VALUES (?, ?, UTC_TIMESTAMP())
             ON DUPLICATE KEY UPDATE state_json = VALUES(state_json), updated_at = UTC_TIMESTAMP()`,
            [key, JSON.stringify(next)]
        );
        return true;
    }
    return { load, save, saveForce };
}

function createTelegramClient({ token, chatId, httpPost } = {}) {
    const post = httpPost || (async (method, body) => {
        const url = `https://api.telegram.org/bot${token}/${method}`;
        const res = await axios.post(url, body, {
            timeout: 10000,
            validateStatus: () => true,
        });
        return res.data;
    });

    async function sendMessage(text) {
        const data = await post('sendMessage', {
            chat_id: chatId,
            text,
            disable_notification: true,
            disable_web_page_preview: true,
        });
        if (!data || data.ok !== true) {
            const desc = data && data.description ? data.description : 'unknown';
            throw new Error(`Telegram sendMessage failed: ${desc}`);
        }
        return data.result && data.result.message_id;
    }

    async function editMessageText(messageId, text) {
        const data = await post('editMessageText', {
            chat_id: chatId,
            message_id: messageId,
            text,
            disable_web_page_preview: true,
        });
        if (data && data.ok === true) return true;
        const desc = (data && data.description) || '';
        if (/message is not modified/i.test(desc)) return false;
        throw new Error(`Telegram editMessageText failed: ${desc || 'unknown'}`);
    }

    async function deleteMessage(messageId) {
        const data = await post('deleteMessage', {
            chat_id: chatId,
            message_id: messageId,
        });
        if (data && data.ok === true) return true;
        const desc = (data && data.description) || '';
        // уже удалено / слишком старое — считаем успехом для state machine
        if (/message to delete not found/i.test(desc) || /message can't be deleted/i.test(desc)) {
            return false;
        }
        throw new Error(`Telegram deleteMessage failed: ${desc || 'unknown'}`);
    }

    return { sendMessage, editMessageText, deleteMessage };
}

function createVoltageAlertService({ stateRepo, telegram, config, key = STATE_KEY }) {
    const cfg = config || readConfig();
    let disabledLogged = false;

    async function check(reading, now = Date.now()) {
        if (!cfg.enabled) {
            if (!disabledLogged) {
                console.log('Voltage alert: disabled (TELEGRAM_BOT_TOKEN / TELEGRAM_VOLTAGE_CHAT_ID not set)');
                disabledLogged = true;
            }
            return { skipped: 'disabled' };
        }

        const loaded = await stateRepo.load(key);
        const { next, actions } = computeVoltageTransition(loaded.state, reading, now, cfg);

        // delete: сначала Telegram, потом state — иначе при сбое delete останется «сирота» в канале
        // с phase=cooldown. send/edit: сначала claim state (антидубликат), потом API.
        const deleteActions = actions.filter((a) => a.type === 'delete');
        const otherActions = actions.filter((a) => a.type !== 'delete');
        const executed = [];
        let state = next;

        for (const action of deleteActions) {
            try {
                await telegram.deleteMessage(action.messageId);
                executed.push({ type: 'delete', messageId: action.messageId });
                console.log(`Voltage alert: deleted message_id=${action.messageId}`);
            } catch (e) {
                console.error(`Voltage alert: delete failed: ${e.message}`);
                executed.push({ type: 'delete', error: e.message });
                // не переходим в cooldown, если удалить не удалось — оставим эпизод
                return { state: loaded.state, actions: executed, error: e.message };
            }
        }

        const saved = await stateRepo.save(key, loaded.exists ? loaded.raw : null, state);
        if (!saved) return { skipped: 'concurrent_update', actions: executed };

        for (const action of otherActions) {
            try {
                if (action.type === 'send') {
                    const messageId = await telegram.sendMessage(action.text);
                    state = { ...state, messageId, lastText: action.text };
                    if (typeof stateRepo.saveForce === 'function') {
                        await stateRepo.saveForce(key, state);
                    } else {
                        await stateRepo.save(key, JSON.stringify(next), state);
                    }
                    executed.push({ type: 'send', messageId });
                    console.log(`Voltage alert: sent message_id=${messageId}`);
                } else if (action.type === 'edit') {
                    await telegram.editMessageText(action.messageId, action.text);
                    executed.push({ type: 'edit', messageId: action.messageId });
                }
            } catch (e) {
                console.error(`Voltage alert: ${action.type} failed: ${e.message}`);
                executed.push({ type: action.type, error: e.message });
            }
        }

        return { state, actions: executed };
    }

    return { check, config: cfg };
}

module.exports = {
    STATE_KEY,
    OUTAGE_BELOW_V,
    CONFIRM_POLLS,
    KYIV_TZ,
    readConfig,
    classifyReading,
    formatKyivTime,
    formatVolts,
    buildMessageText,
    blankState,
    computeVoltageTransition,
    createMysqlVoltageAlertStateRepo,
    createTelegramClient,
    createVoltageAlertService,
};
