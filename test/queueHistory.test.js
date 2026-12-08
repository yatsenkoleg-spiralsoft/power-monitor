/* Запуск: node --test test/   - без сети/MySQL. История очередей по умолчанию: 49.1, с 05.11.2026 - 58.1
 * (переход на 57.1 с 08.12.2026 отменен). Механизм истории проверяется на своей истории с условной сменой 58.1 -> 57.1. */
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../schedules');
const SP = require('../schedulePush');
const { createQueueHistory } = require('../queueHistory');
const { createMemoryRepo } = require('./memoryRepo');

const quiet = { error() {}, log() {} };
const row = (date, group, a, b) => ({ date, group, source: 'yasno', status: 'ScheduleApplies', slots: [{ start: a, end: b, type: 'off' }], sourceUpdatedAt: null });
const SWITCH = [{ from: '2000-01-01', group: '49.1' }, { from: '2026-11-05', group: '58.1' }, { from: '2026-12-08', group: '57.1' }];

test('история по умолчанию: 49.1 до 04.11, 58.1 с 05.11, и 08-09.12 тоже 58.1 (57.1 отменена)', () => {
    const h = createQueueHistory();
    assert.deepEqual(h.entries, [{ from: '2000-01-01', group: '49.1' }, { from: '2026-11-05', group: '58.1' }]);
    assert.equal(h.groupForDate('2026-11-04'), '49.1');
    for (const d of ['2026-11-05', '2026-12-07', '2026-12-08', '2026-12-09', '2027-01-01']) assert.equal(h.groupForDate(d), '58.1', d);
    assert.deepEqual(h.segments('2026-12-06', '2026-12-09'), [{ group: '58.1', start: '2026-12-06', end: '2026-12-09' }]);
});

test('механизм истории: своя история со сменой очереди; from можно задать ISO-временем со смещением', () => {
    const h = createQueueHistory([{ from: '2026-12-08T00:00+02:00', group: '57.1' }, { from: '2026-11-05', group: '58.1' }, { from: '2000-01-01', group: '49.1' }]);
    assert.deepEqual(h.entries, SWITCH);
    assert.equal(h.groupForDate('2026-12-07'), '58.1');
    assert.equal(h.groupForDate('2026-12-08'), '57.1');
    // граница суток по Киеву
    assert.equal(h.currentGroup(new Date('2026-12-07T21:59:59Z')), '58.1');
    assert.equal(h.currentGroup(new Date('2026-12-07T22:00:00Z')), '57.1');
    assert.deepEqual(h.segments('2026-12-01', '2026-12-09'), [
        { group: '58.1', start: '2026-12-01', end: '2026-12-07' }, { group: '57.1', start: '2026-12-08', end: '2026-12-09' }]);
    assert.deepEqual(h.segments('2026-10-01', '2026-12-09').map((s) => s.group), ['49.1', '58.1', '57.1']);
    assert.deepEqual(h.segments('2026-12-09', '2026-12-08'), []);
    assert.throws(() => createQueueHistory([{ from: '2026-11-05', group: 'x' }]));
    assert.throws(() => createQueueHistory([{ from: '2026-11-05', group: '1.1' }, { from: '2026-11-05', group: '2.1' }]));
});

test('queryHistory по умолчанию: 06-09.12 все по 58.1', async () => {
    const repo = createMemoryRepo();
    const svc = S.createScheduleService({ repo, now: () => new Date('2026-12-08T09:00:00Z'), log: quiet });
    await svc.store([
        row('2026-12-06', '58.1', 60, 120), row('2026-12-07', '58.1', 120, 180),
        row('2026-12-08', '58.1', 900, 960), row('2026-12-08', '57.1', 240, 300),   // 57.1 - чужая очередь
        row('2026-12-09', '58.1', 0, 90),
    ]);
    const r = await svc.queryHistory({ startDate: '2026-12-06', endDate: '2026-12-09' });
    assert.equal(r.group, '58.1');
    assert.deepEqual(r.groups, ['58.1']);
    assert.deepEqual(r.dayGroups, { '2026-12-06': '58.1', '2026-12-07': '58.1', '2026-12-08': '58.1', '2026-12-09': '58.1' });
    assert.deepEqual(r.days['2026-12-08'].yasno.slots, [{ start: 900, end: 960, type: 'off' }]);
});

test('queryHistory со своей историей: прошлые дни по 58.1, с 08.12 по 57.1', async () => {
    const repo = createMemoryRepo();
    const svc = S.createScheduleService({ repo, now: () => new Date('2026-12-08T09:00:00Z'), log: quiet, history: createQueueHistory(SWITCH) });
    await svc.store([
        row('2026-12-07', '58.1', 120, 180), row('2026-12-07', '57.1', 600, 660),
        row('2026-12-08', '57.1', 240, 300), row('2026-12-08', '58.1', 900, 960),
    ]);
    const r = await svc.queryHistory({ startDate: '2026-12-07', endDate: '2026-12-08' });
    assert.deepEqual(r.dayGroups, { '2026-12-07': '58.1', '2026-12-08': '57.1' });
    assert.deepEqual(r.days['2026-12-07'].yasno.slots, [{ start: 120, end: 180, type: 'off' }]);
    assert.deepEqual(r.days['2026-12-08'].yasno.slots, [{ start: 240, end: 300, type: 'off' }]);
});

test('GET /api/schedules без group идет по истории (по умолчанию 58.1), с group - как раньше', async () => {
    const repo = createMemoryRepo();
    const svc = S.createScheduleService({ repo, now: () => new Date('2026-12-08T09:00:00Z'), log: quiet });
    await svc.store([row('2026-12-07', '58.1', 120, 180), row('2026-12-08', '58.1', 240, 300), row('2026-12-08', '57.1', 0, 30)]);
    const routes = {};
    S.registerScheduleRoutes({ get: (p, h) => { routes[p] = h; } }, svc);
    const call = async (query) => { let out; await routes['/api/schedules']({ query }, { json: (x) => { out = x; }, status() { return { json: (x) => { out = x; } }; } }); return out; };
    const hist = await call({ startDate: '2026-12-07', endDate: '2026-12-08' });
    assert.deepEqual(hist.dayGroups, { '2026-12-07': '58.1', '2026-12-08': '58.1' });
    const fixed = await call({ group: '57.1', startDate: '2026-12-07', endDate: '2026-12-08' });
    assert.equal(fixed.group, '57.1');
    assert.deepEqual(Object.keys(fixed.days), ['2026-12-08']);
});

test('schedule push: первый запуск нового ключа - без пуша; смена очереди туда и обратно - без ложного пуша; реальное изменение - пуш', async () => {
    let t = new Date('2026-12-07T10:00:00Z');   // 07.12, очередь 58.1
    const clock = () => t;
    const repo = createMemoryRepo();
    const hist = createQueueHistory(SWITCH);      // 58.1, с 08.12 - 57.1
    const svc = S.createScheduleService({ repo, now: clock, log: quiet, history: hist });
    await svc.store([
        row('2026-12-07', '58.1', 120, 180), row('2026-12-08', '58.1', 300, 360), row('2026-12-09', '58.1', 600, 660),
        row('2026-12-08', '57.1', 0, 90), row('2026-12-09', '57.1', 700, 800),
    ]);
    const sent = [];
    const state = SP.createMemoryPushStateRepo(clock);
    const push = SP.createSchedulePushService({
        scheduleService: svc, stateRepo: state, sendPush: async (p) => { sent.push(p); return { sent: 1, failed: 0 }; },
        group: null, debounceMinutes: 5, now: clock, log: quiet,
    });
    // старое состояние прежнего ключа schedule:58.1 (как в проде до этого деплоя) не мешает
    state.state['schedule:58.1'] = { hash: 'old', lastPushAt: null };
    assert.equal((await push.check()).reason, 'initialized');    // новый ключ schedule:history:58.1
    assert.ok('schedule:history:58.1' in state.state);
    assert.equal(sent.length, 0);

    t = new Date('2026-12-08T08:00:00Z');                         // 08.12: очередь 57.1
    assert.equal((await push.check()).reason, 'initialized');    // новый ключ для 57.1 - без пуша
    assert.equal(sent.length, 0);

    t = new Date('2026-12-08T09:00:00Z');
    hist.entries.splice(2, 1);                                     // откат: 57.1 убрана, снова 58.1
    const r = await push.check();
    assert.equal(r.pushed, false);
    assert.equal(r.reason, 'queue_changed');
    assert.equal(sent.length, 0);

    t = new Date('2026-12-08T09:10:00Z');
    await svc.store([row('2026-12-09', '58.1', 600, 720)]);       // реальное изменение графика на завтра (58.1)
    const r2 = await push.check();
    assert.equal(r2.pushed, true);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].group, '58.1');
});
