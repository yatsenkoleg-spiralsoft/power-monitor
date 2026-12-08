/**
 * История очередей отключений (Киев): с какой даты (календарь Europe/Kiev, 00:00) действует какая очередь.
 *
 * Все, что зависит от очереди (графики, пуши, статистика «план против факта»), берет очередь на конкретный день
 * отсюда, а не из одной константы: прошлые дни остаются по прежней очереди, новые идут по новой.
 *
 * Чтобы сменить очередь, добавьте запись в DEFAULT_HISTORY (или задайте env SCHEDULE_GROUP_HISTORY, JSON):
 *   [{"from":"2000-01-01","group":"49.1"},{"from":"2026-11-05","group":"58.1"}]
 * 08.12.2026: переход на 57.1 отменен (очередь осталась 58.1), запись про 57.1 убрана.
 * `from` - дата YYYY-MM-DD (полночь по Киеву) или ISO-время со смещением (например 2026-12-08T00:00+02:00,
 * тогда берется календарная дата по Киеву).
 */
const KYIV_TZ = 'Europe/Kiev';

const DEFAULT_HISTORY = [
    { from: '2000-01-01', group: '49.1' },
    { from: '2026-11-05', group: '58.1' },
];

function kyivDateKey(date) {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: KYIV_TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
    const p = {};
    f.formatToParts(date).forEach((x) => { p[x.type] = x.value; });
    return `${p.year}-${p.month}-${p.day}`;
}
function addDays(key, n) {
    const d = new Date(`${key}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function toDateKey(from) {
    const s = String(from || '').trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const t = Date.parse(s);
    if (Number.isNaN(t)) throw new Error(`queueHistory: неверная дата from: ${from}`);
    return kyivDateKey(new Date(t));
}

function normalize(list) {
    if (!Array.isArray(list) || !list.length) throw new Error('queueHistory: нужен непустой массив');
    const out = list.map((e) => {
        const group = String(e && e.group || '').trim();
        if (!/^\d+(\.\d+)?$/.test(group)) throw new Error(`queueHistory: неверная очередь: ${e && e.group}`);
        return { from: toDateKey(e.from), group };
    }).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
    for (let i = 1; i < out.length; i++) {
        if (out[i].from === out[i - 1].from) throw new Error(`queueHistory: две очереди с одной датой ${out[i].from}`);
    }
    return out;
}

function loadHistory(env = process.env) {
    if (env.SCHEDULE_GROUP_HISTORY) {
        try { return normalize(JSON.parse(env.SCHEDULE_GROUP_HISTORY)); } catch (e) {
            console.error(`SCHEDULE_GROUP_HISTORY не разобран (${e.message}), использую встроенную историю`);
        }
    }
    return normalize(DEFAULT_HISTORY);
}

function createQueueHistory(list = loadHistory()) {
    const entries = normalize(list);

    /** Очередь на календарный день по Киеву (YYYY-MM-DD). До первой записи - первая очередь. */
    function groupForDate(dateKey) {
        let g = entries[0].group;
        for (const e of entries) { if (dateKey >= e.from) g = e.group; else break; }
        return g;
    }
    /** Текущая очередь (по умолчанию - на сегодня по Киеву). */
    function currentGroup(now = new Date()) { return groupForDate(kyivDateKey(now)); }

    /** Разбивка периода на отрезки с одной очередью: [{ group, start, end }] (включительно). */
    function segments(startDate, endDate) {
        const out = [];
        if (!startDate || !endDate || startDate > endDate) return out;
        let d = startDate;
        while (d <= endDate) {
            const g = groupForDate(d);
            const last = out[out.length - 1];
            if (last && last.group === g) { last.end = d; } else { out.push({ group: g, start: d, end: d }); }
            // прыгаем сразу к следующей границе, а не по дню (период может быть до 400 дней)
            const nxt = entries.find((e) => e.from > d);
            const stop = nxt ? addDays(nxt.from, -1) : endDate;
            const jump = stop < endDate ? stop : endDate;
            if (jump > d) { out[out.length - 1].end = jump; d = jump; }
            d = addDays(d, 1);
        }
        return out;
    }

    return { entries, groupForDate, currentGroup, segments };
}

module.exports = { DEFAULT_HISTORY, loadHistory, createQueueHistory, normalize, kyivDateKey };