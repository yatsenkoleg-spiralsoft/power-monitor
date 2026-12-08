/* Запуск: node --test test/   - без сети/MySQL. История очередей: 58.1 до 07.12.2026, 57.1 с 08.12.2026 (00:00 Киев). */
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../schedules');
const SP = require('../schedulePush');
const { createQueueHistory } = require('../queueHistory');
const { createMemoryRepo } = require('./memoryRepo');

const quiet = { error() {}, log() {} };
const row = (date, group, a, b) => ({ date, group, source: 'yasno', status: 'ScheduleApplies', slots: [{ start: a, end: b, type: 'off' }], sourceUpdatedAt: null });

test('groupForDate: до 08.12 - 58.1, с 08.12 - 57.1, до 05.11 - 49.1', () => {
    const h = createQueueHistory();
    assert.equal(h.groupForDate('2026-11-04'), '49.1');
    assert.equal(h.groupForDate('2026-11-05'), '58.1');
    assert.equal(h.groupForDate('2026-12-07'), '58.1');
    assert.equal(h.groupForDate('2026-12-08'), '57.1');
    assert.equal(h.groupForDate('2027-01-01'), '57.1');
    // граница суток по Киеву: 07.12 23:59:59 (UTC+2) = 21:59:59Z - еще 58.1; полночь - уже 57.1
    assert.equal(h.currentGroup(new Date('2026-12-07T21:59:59Z')), '58.1');
    assert.equal(h.currentGroup(new Date('2026-12-07T22:00:00Z')), '57.1');
});

test('from можно задать ISO-временем со смещением; порядок записей не важен', () => {
    const h = createQueueHistory([{ from: '2026-12-08T00:00+02:00', group: '57.1' }, { from: '2026-11-05', group: '58.1' }]);
    assert.deepEqual(h.entries, [{ from: '2026-11-05', group: '58.1' }, { from: '2026-12-08', group: '57.1' }]);
    assert.throws(() => createQueueHistory([{ from: '2026-11-05', group: 'x' }]));
    assert.throws(() => createQueueHistory([{ from: '2026-11-05', group: '1.1' }, { from: '2026-11-05', group: '2.1' }]));
});

test('segments режет период по сменам очереди', () => {
    const h = createQueueHistory();
    assert.deepEqual(h.segments('2026-12-01', '2026-12-09'), [
        { group: '58.1', start: '2026-12-01', end: '2026-12-07' }, { group: '57.1', start: '2026-12-08', end: '2026-12-09' }]);
    assert.deepEqual(h.segments('2026-12-08', '2026-12-09'), [{ group: '57.1', start: '2026-12-08', end: '2026-12-09' }]);
    assert.deepEqual(h.segments('2026-10-01', '2026-12-09').map((s) => s.group), ['49.1', '58.1', '57.1']);
    assert.deepEqual(h.segments('2026-12-09', '2026-12-08'), []);
});

test('queryHistory: прошлые дни по 58.1, с 08.12 по 57.1', async () => {
    const repo = createMemoryRepo();
    const svc = S.createScheduleService({ repo, now: () => new Date('2026-12-08T09:00:00Z'), log: quiet });
    await svc.store([
        row('2026-12-06', '58.1', 60, 120), row('2026-12-07', '58.1', 120, 180),
        row('2026-12-07', '57.1', 600, 660),                          // чужая очередь за прошлый день - не должна попасть
        row('2026-12-08', '57.1', 240, 300), row('2026-12-08', '58.1', 900, 960),   // 58.1 за новый день - не должна попасть
        row('2026-12-09', '57.1', 0, 90),
    ]);
    const r = await svc.queryHistory({ startDate: '2026-12-06', endDate: '2026-12-09' });
    assert.equal(r.group, '57.1');
    assert.deepEqual(r.groups, ['58.1', '57.1']);
    assert.deepEqual(r.dayGroups, { '2026-12-06': '58.1', '2026-12-07': '58.1', '2026-12-08': '57.1', '2026-12-09': '57.1' });
    assert.deepEqual(r.days['2026-12-07'].yasno.slots, [{ start: 120, end: 180, type: 'off' }]);
    assert.deepEqual(r.days['2026-12-08'].yasno.slots, [{ start: 240, end: 300, type: 'off' }]);
    // период по умолчанию (последние 7 дней + завтра) тоже работает
    const d = await svc.queryHistory({});
    assert.equal(d.endDate, '2026-12-09');
    assert.equal(d.group, '57.1');
});

test('GET /api/schedules без group идет по истории, с group - как раньше', async () => {
    const repo = createMemoryRepo();
    const svc = S.createScheduleService({ repo, now: () => new Date('2026-12-08T09:00:00Z'), log: quiet });
    await svc.store([row('2026-12-07', '58.1', 120, 180), row('2026-12-08', '57.1', 240, 300)]);
    const routes = {};
    S.registerScheduleRoutes({ get: (p, h) => { routes[p] = h; } }, svc);
    const call = async (query) => { let out; await routes['/api/schedules']({ query }, { json: (x) => { out = x; }, status() { return { json: (x) => { out = x; } }; } }); return out; };
    const hist = await call({ startDate: '2026-12-07', endDate: '2026-12-08' });
    assert.deepEqual(hist.dayGroups, { '2026-12-07': '58.1', '2026-12-08': '57.1' });
    const fixed = await call({ group: '58.1', startDate: '2026-12-07', endDate: '2026-12-08' });
    assert.equal(fixed.group, '58.1');
    assert.deepEqual(Object.keys(fixed.days), ['2026-12-07']);
});

test('schedule push: ключ и group в пуше - очередь на сегодня; смена очереди в полночь не шлет ложный пуш', async () => {
    let t = new Date('2026-12-07T20:00:00Z');   // 22:00 07.12 по Киеву
    const clock = () => t;
    const repo = createMemoryRepo();
    const svc = S.createScheduleService({ repo, now: clock, log: quiet });
    await svc.store([row('2026-12-07', '58.1', 120, 180), row('2026-12-08', '57.1', 240, 300)]);
    const sent = [];
    const state = SP.createMemoryPushStateRepo(clock);
    const push = SP.createSchedulePushService({
        scheduleService: svc, stateRepo: state, sendPush: async (p) => { sent.push(p); return { sent: 1, failed: 0 }; },
        group: null, debounceMinutes: 5, now: clock, log: quiet,
    });
    assert.equal((await push.check()).reason, 'initialized');
    assert.ok('schedule:58.1' in state.state);
    t = new Date('2026-12-07T22:30:00Z');       // 00:30 08.12: сегодня 57.1
    await svc.store([row('2026-12-09', '57.1', 0, 90)]);
    assert.equal((await push.check()).reason, 'initialized');   // новый ключ schedule:57.1 - только запоминаем, пуша нет
    assert.ok('schedule:57.1' in state.state);
    assert.equal(sent.length, 0);
    t = new Date('2026-12-07T22:45:00Z');
    await svc.store([row('2026-12-09', '57.1', 0, 120)]);       // реальное изменение графика на завтра
    const r = await push.check();
    assert.equal(r.pushed, true);
    assert.equal(sent[0].group, '57.1');
    assert.equal(sent[0].date, '2026-12-08');
});