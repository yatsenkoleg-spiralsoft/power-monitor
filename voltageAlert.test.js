const assert = require('assert');
const {
    classifyReading,
    computeVoltageTransition,
    blankState,
    buildMessageText,
    readConfig,
    OUTAGE_BELOW_V,
} = require('./voltageAlert');

const CFG = { low: 195, high: 250, cooldownMin: 10, recoveryMin: 5 };
const M = 60 * 1000;
const online = (v) => ({ isOnline: true, voltageV: v, error: null });
const offline = { isOnline: false, voltageV: null, error: null };
const tuyaErr = { isOnline: false, voltageV: null, error: 'Timeout' };

function types(actions) {
    return actions.map((a) => a.type);
}

// --- classifyReading ---
assert.strictEqual(classifyReading(online(230), CFG), 'normal');
assert.strictEqual(classifyReading(online(187), CFG), 'low');
assert.strictEqual(classifyReading(online(256), CFG), 'high');
assert.strictEqual(classifyReading(online(0), CFG), 'outage');
assert.strictEqual(classifyReading(online(null), CFG), 'outage');
assert.strictEqual(classifyReading(online(OUTAGE_BELOW_V - 1), CFG), 'outage');
assert.strictEqual(classifyReading(online(49.9), CFG), 'outage');
assert.strictEqual(classifyReading(online(50), CFG), 'low'); // 50 <= v < 195 → low, not outage
assert.strictEqual(classifyReading(offline, CFG), 'outage');
assert.strictEqual(classifyReading(tuyaErr, CFG), 'outage');
assert.strictEqual(classifyReading({ isOnline: true, voltageV: undefined }, CFG), 'outage');

// --- idle: normal stays idle ---
{
    const r = computeVoltageTransition(null, online(230), 0, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    assert.deepStrictEqual(types(r.actions), []);
}

// --- single spike: one abnormal poll does NOT alert ---
{
    let r = computeVoltageTransition(null, online(187), 0, CFG);
    assert.strictEqual(r.next.phase, 'confirming');
    assert.strictEqual(r.next.abnormalStreak, 1);
    assert.deepStrictEqual(types(r.actions), []);

    // next poll normal → reset
    r = computeVoltageTransition(r.next, online(230), M, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    assert.strictEqual(r.next.abnormalStreak, 0);
    assert.deepStrictEqual(types(r.actions), []);
}

// --- sustained low: 2 consecutive polls → send ---
{
    let p = null;
    let r = computeVoltageTransition(p, online(187), 0, CFG);
    p = r.next;
    assert.deepStrictEqual(types(r.actions), []);
    r = computeVoltageTransition(p, online(185), M, CFG);
    p = r.next;
    assert.strictEqual(p.phase, 'active');
    assert.strictEqual(p.kind, 'low');
    assert.strictEqual(p.minV, 185);
    assert.strictEqual(p.maxV, 187);
    assert.deepStrictEqual(types(r.actions), ['send']);
    assert.strictEqual(r.actions[0].text, '⚠️ 185 В');
}

// --- sustained high ---
{
    let r = computeVoltageTransition(null, online(256), 0, CFG);
    r = computeVoltageTransition(r.next, online(260), M, CFG);
    assert.strictEqual(r.next.phase, 'active');
    assert.strictEqual(r.next.kind, 'high');
    assert.deepStrictEqual(types(r.actions), ['send']);
    assert.strictEqual(r.actions[0].text, '⚠️ 260 В');
}

// --- outage / zero never alerts (even twice) ---
{
    let r = computeVoltageTransition(null, online(0), 0, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    r = computeVoltageTransition(r.next, online(0), M, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    assert.deepStrictEqual(types(r.actions), []);

    r = computeVoltageTransition(null, offline, 0, CFG);
    r = computeVoltageTransition(r.next, tuyaErr, M, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    assert.deepStrictEqual(types(r.actions), []);

    // abnormal then outage → streak resets, no alert
    r = computeVoltageTransition(null, online(180), 0, CFG);
    assert.strictEqual(r.next.phase, 'confirming');
    r = computeVoltageTransition(r.next, online(0), M, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    assert.deepStrictEqual(types(r.actions), []);
}

// --- active episode: edit only when voltage value changes ---
{
    let r = computeVoltageTransition(null, online(180), 0, CFG);
    r = computeVoltageTransition(r.next, online(180), M, CFG);
    assert.deepStrictEqual(types(r.actions), ['send']);
    assert.strictEqual(r.actions[0].text, '⚠️ 180 В');
    // simulate persisted message_id after send
    let st = { ...r.next, messageId: 42, lastText: r.actions[0].text };

    // same voltage, later poll → skip edit
    r = computeVoltageTransition(st, online(180), 2 * M, CFG);
    assert.deepStrictEqual(types(r.actions), []);
    assert.strictEqual(r.next.lastText, '⚠️ 180 В');
    st = { ...r.next, messageId: 42 };

    // voltage changed → edit
    r = computeVoltageTransition(st, online(170), 3 * M, CFG);
    assert.deepStrictEqual(types(r.actions), ['edit']);
    assert.strictEqual(r.actions[0].text, '⚠️ 170 В');
    assert.strictEqual(r.next.lastText, '⚠️ 170 В');
}

// --- min/max during episode ---
{
    let r = computeVoltageTransition(null, online(190), 0, CFG);
    r = computeVoltageTransition(r.next, online(190), M, CFG);
    let st = { ...r.next, messageId: 7, lastText: r.actions[0].text };
    r = computeVoltageTransition(st, online(170), 2 * M, CFG);
    assert.strictEqual(r.next.minV, 170);
    assert.strictEqual(r.next.maxV, 190);
    r = computeVoltageTransition({ ...r.next, messageId: 7 }, online(200), 3 * M, CFG);
    // 200 is normal — recovering; no warning emoji while in range
    assert.strictEqual(r.next.phase, 'recovering');
    assert.strictEqual(r.next.minV, 170);
    assert.strictEqual(r.next.maxV, 190);
    assert.strictEqual(r.next.lastText, '200 В');
    assert.deepStrictEqual(types(r.actions), ['edit']);
}

// --- abnormal again during recovering → same episode ---
{
    let r = computeVoltageTransition(null, online(180), 0, CFG);
    r = computeVoltageTransition(r.next, online(180), M, CFG);
    let st = { ...r.next, messageId: 9, lastText: 'x' };
    r = computeVoltageTransition(st, online(220), 2 * M, CFG);
    assert.strictEqual(r.next.phase, 'recovering');
    r = computeVoltageTransition({ ...r.next, messageId: 9 }, online(180), 3 * M, CFG);
    assert.strictEqual(r.next.phase, 'active');
    assert.strictEqual(r.next.normalSinceMs, null);
    assert.strictEqual(r.next.episodeStartMs, st.episodeStartMs);
}

// --- outage during episode: not normal, not abnormal; keeps message ---
{
    let r = computeVoltageTransition(null, online(180), 0, CFG);
    r = computeVoltageTransition(r.next, online(180), M, CFG);
    let st = { ...r.next, messageId: 11, lastText: 'x' };
    r = computeVoltageTransition(st, online(220), 2 * M, CFG);
    assert.strictEqual(r.next.phase, 'recovering');
    const normalSince = r.next.normalSinceMs;
    r = computeVoltageTransition({ ...r.next, messageId: 11 }, offline, 3 * M, CFG);
    assert.strictEqual(r.next.phase, 'active'); // recovering interrupted
    assert.strictEqual(r.next.normalSinceMs, null);
    assert.strictEqual(r.next.messageId, 11);
    assert.deepStrictEqual(types(r.actions), []);
    // long outage — still waiting
    r = computeVoltageTransition({ ...r.next, messageId: 11 }, online(0), 20 * M, CFG);
    assert.strictEqual(r.next.phase, 'active');
    assert.strictEqual(r.next.messageId, 11);
    // resume normal — recovery clock restarts (continuous normal required)
    r = computeVoltageTransition({ ...r.next, messageId: 11 }, online(220), 21 * M, CFG);
    assert.strictEqual(r.next.phase, 'recovering');
    assert.ok(r.next.normalSinceMs >= 21 * M);
    assert.notStrictEqual(r.next.normalSinceMs, normalSince);
}

// --- recovery > 5 min → delete + cooldown ---
{
    let r = computeVoltageTransition(null, online(180), 0, CFG);
    r = computeVoltageTransition(r.next, online(180), M, CFG);
    let st = { ...r.next, messageId: 15, lastText: 'x' };
    r = computeVoltageTransition(st, online(220), 2 * M, CFG);
    assert.strictEqual(r.next.phase, 'recovering');
    st = { ...r.next, messageId: 15 };
    // 4 more minutes of normal — not yet
    r = computeVoltageTransition(st, online(221), 2 * M + 4 * M, CFG);
    assert.strictEqual(r.next.phase, 'recovering');
    assert.ok(!types(r.actions).includes('delete'));
    st = { ...r.next, messageId: 15 };
    // >= 5 min continuous normal
    r = computeVoltageTransition(st, online(222), 2 * M + 5 * M, CFG);
    assert.strictEqual(r.next.phase, 'cooldown');
    assert.deepStrictEqual(types(r.actions), ['delete']);
    assert.strictEqual(r.next.messageId, null);
    assert.ok(r.next.cooldownUntilMs === 2 * M + 5 * M + 10 * M);
}

// --- cooldown 10 min: no new send; after end alert if still abnormal ---
{
    const cooldownUntil = 100 * M;
    let st = {
        ...blankState(),
        phase: 'cooldown',
        cooldownUntilMs: cooldownUntil,
        abnormalStreak: 0,
    };
    // abnormal during cooldown — no send
    let r = computeVoltageTransition(st, online(180), cooldownUntil - 2 * M, CFG);
    assert.strictEqual(r.next.phase, 'cooldown');
    assert.strictEqual(r.next.abnormalStreak, 1);
    assert.deepStrictEqual(types(r.actions), []);
    r = computeVoltageTransition(r.next, online(180), cooldownUntil - M, CFG);
    assert.strictEqual(r.next.phase, 'cooldown');
    assert.strictEqual(r.next.abnormalStreak, 2);
    assert.deepStrictEqual(types(r.actions), []);

    // cooldown ends, still abnormal with streak>=2 → send immediately
    r = computeVoltageTransition(r.next, online(180), cooldownUntil, CFG);
    assert.strictEqual(r.next.phase, 'active');
    assert.deepStrictEqual(types(r.actions), ['send']);
}

// --- cooldown ends on normal → idle ---
{
    const cooldownUntil = 50 * M;
    let st = { ...blankState(), phase: 'cooldown', cooldownUntilMs: cooldownUntil, abnormalStreak: 3 };
    let r = computeVoltageTransition(st, online(230), cooldownUntil, CFG);
    assert.strictEqual(r.next.phase, 'idle');
    assert.strictEqual(r.next.abnormalStreak, 0);
    assert.deepStrictEqual(types(r.actions), []);
}

// --- buildMessageText: ⚠️ only when outside thresholds ---
{
    assert.strictEqual(buildMessageText({ lastV: 187 }, CFG), '⚠️ 187 В');
    assert.strictEqual(buildMessageText({ lastV: 230 }, CFG), '230 В');
    assert.strictEqual(buildMessageText({ lastV: 256.5 }, CFG), '⚠️ 256.5 В');
    assert.strictEqual(buildMessageText({ lastV: 184.7 }, CFG), '⚠️ 184.7 В');
    // live-like thresholds 175/255
    const live = { low: 175, high: 255 };
    assert.strictEqual(buildMessageText({ lastV: 180 }, live), '180 В');
    assert.strictEqual(buildMessageText({ lastV: 170 }, live), '⚠️ 170 В');
    assert.strictEqual(buildMessageText({ lastV: 260 }, live), '⚠️ 260 В');
    assert.strictEqual(buildMessageText({ lastV: 230 }, live), '230 В');
}

// --- recovering → normal text without emoji; abnormal again restores ⚠️ ---
{
    let r = computeVoltageTransition(null, online(180), 0, CFG);
    r = computeVoltageTransition(r.next, online(180), M, CFG);
    let st = { ...r.next, messageId: 21, lastText: r.actions[0].text };
    assert.strictEqual(st.lastText, '⚠️ 180 В');
    r = computeVoltageTransition(st, online(220), 2 * M, CFG);
    assert.strictEqual(r.next.phase, 'recovering');
    assert.strictEqual(r.next.lastText, '220 В');
    assert.deepStrictEqual(types(r.actions), ['edit']);
    r = computeVoltageTransition({ ...r.next, messageId: 21 }, online(180), 3 * M, CFG);
    assert.strictEqual(r.next.phase, 'active');
    assert.strictEqual(r.next.lastText, '⚠️ 180 В');
}

{
    const c = readConfig({
        VOLTAGE_LOW: '200',
        VOLTAGE_HIGH: '240',
        VOLTAGE_ALERT_COOLDOWN_MIN: '15',
        TELEGRAM_BOT_TOKEN: 'tok',
        TELEGRAM_VOLTAGE_CHAT_ID: '@ch',
    });
    assert.strictEqual(c.low, 200);
    assert.strictEqual(c.high, 240);
    assert.strictEqual(c.cooldownMin, 15);
    assert.strictEqual(c.enabled, true);
    assert.strictEqual(readConfig({}).enabled, false);
}

console.log('voltageAlert tests OK');
