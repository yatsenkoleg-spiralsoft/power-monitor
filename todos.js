/**
 * Общий семейный список дел / покупок (тудушка) для Android-приложения Roz Device Monitor.
 * Одна общая таблица family_todos в той же MySQL, что и остальные данные бэкенда.
 * Статусы: active (в списке), archived (архив = «сделано»), hidden (окончательно удалено из архива —
 * строка остаётся в БД, приложение её не показывает). Автоочистки нет. Автор не хранится.
 * Без авторизации — как и остальные /api-эндпоинты (Cloud Run --allow-unauthenticated, ключей нет).
 *
 * v2 (1.3.35):
 *  - порядок активных пунктов общий для семьи: колонка position (меньше = выше). Новый и восстановленный
 *    из архива пункт встают наверх. PUT /api/todos/order {ids:[...]} сохраняет порядок.
 *  - FCM data-пуш {type:'todo_update', event:'added'|'archived', id, text, title, activeCount} при добавлении
 *    и при переносе в архив. Получают все зарегистрированные устройства, кроме автора изменения
 *    (его FCM-токен приходит в заголовке X-FCM-Token) и кроме тех, кто выключил «Уведомления списка»
 *    (fcm_tokens.todo_notify = 0).
 */

const STATUSES = ['active', 'archived', 'hidden'];
const MAX_TEXT = 1000;
const POS_STEP = 1024;

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS family_todos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    text VARCHAR(1000) NOT NULL,
    status ENUM('active','archived','hidden') NOT NULL DEFAULT 'active',
    created_at DATETIME(3) NOT NULL COMMENT 'UTC',
    updated_at DATETIME(3) NOT NULL COMMENT 'UTC',
    archived_at DATETIME(3) NULL COMMENT 'UTC: когда перенесён в архив',
    hidden_at DATETIME(3) NULL COMMENT 'UTC: когда окончательно удалён из архива (скрыт)',
    position BIGINT NOT NULL DEFAULT 0 COMMENT 'порядок в списке (меньше = выше), общий для семьи',
    PRIMARY KEY (id),
    KEY idx_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

function toSql(d) {
    return new Date(d).toISOString().slice(0, 23).replace('T', ' ');
}
function toIso(v) {
    if (v == null) return null;
    if (v instanceof Date) return v.toISOString();
    const d = new Date(String(v).replace(' ', 'T') + 'Z');
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function mapRow(r) {
    return {
        id: Number(r.id),
        text: r.text,
        status: r.status,
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
        archivedAt: toIso(r.archived_at),
        position: r.position == null ? 0 : Number(r.position),
    };
}

/** Добавляет колонку, если её нет (MySQL не знает ADD COLUMN IF NOT EXISTS во всех версиях). */
async function ensureColumn(pool, table, column, ddl) {
    const [rows] = await pool.query(
        'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
        [table, column],
    );
    if (Number(rows[0].n) > 0) return false;
    try {
        await pool.query(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
    } catch (e) {
        if (e && (e.code === 'ER_DUP_FIELDNAME' || e.errno === 1060)) return false;
        throw e;
    }
    return true;
}

/** MySQL-хранилище. Таблица и колонки создаются сами при первом запросе (миграции 009/010 — для ручного запуска). */
function createMysqlTodoRepo(getPool) {
    let ensured = null;
    const pool = () => getPool();
    async function ensureSchema() {
        await pool().query(CREATE_TABLE_SQL);
        const added = await ensureColumn(pool(), 'family_todos', 'position',
            "position BIGINT NOT NULL DEFAULT 0 COMMENT 'порядок в списке (меньше = выше), общий для семьи'");
        if (added) {
            // существующие пункты: сохранить прежний порядок «новые сверху»
            const [rows] = await pool().query('SELECT id FROM family_todos ORDER BY created_at DESC, id DESC');
            for (let i = 0; i < rows.length; i++) {
                await pool().query('UPDATE family_todos SET position = ? WHERE id = ?', [(i + 1) * POS_STEP, rows[i].id]);
            }
        }
    }
    function ensure() {
        if (!ensured) ensured = ensureSchema().catch((e) => { ensured = null; throw e; });
        return ensured;
    }
    const COLS = 'id, text, status, created_at, updated_at, archived_at, position';
    async function getRaw(id) {
        const [rows] = await pool().query(`SELECT ${COLS}, hidden_at FROM family_todos WHERE id = ?`, [id]);
        return rows[0] || null;
    }
    async function topPosition() {
        const [rows] = await pool().query("SELECT MIN(position) AS mn FROM family_todos WHERE status = 'active'");
        return rows[0] && rows[0].mn != null ? Number(rows[0].mn) - POS_STEP : 0;
    }
    return {
        async listVisible() {
            await ensure();
            const [rows] = await pool().query(
                `SELECT ${COLS} FROM family_todos WHERE status IN ('active','archived') ORDER BY position ASC, created_at DESC, id DESC`,
            );
            return rows.map(mapRow);
        },
        async get(id) {
            await ensure();
            const r = await getRaw(id);
            return r ? { ...mapRow(r), hidden: r.status === 'hidden' } : null;
        },
        async insert(text, now) {
            await ensure();
            const t = toSql(now);
            const pos = await topPosition();
            const [res] = await pool().query(
                'INSERT INTO family_todos (text, status, created_at, updated_at, position) VALUES (?, ?, ?, ?, ?)',
                [text, 'active', t, t, pos],
            );
            return mapRow(await getRaw(res.insertId));
        },
        /** patch: { text?, status? } ; archived_at выставляется при переходе в archived, сбрасывается при возврате в active.
         *  Возврат в active (восстановление) ставит пункт наверх. */
        async update(id, patch, now) {
            await ensure();
            const sets = ['updated_at = ?'];
            const args = [toSql(now)];
            if (patch.text !== undefined) { sets.push('text = ?'); args.push(patch.text); }
            if (patch.status !== undefined) {
                sets.push('status = ?'); args.push(patch.status);
                if (patch.status === 'archived') { sets.push('archived_at = ?'); args.push(toSql(now)); }
                if (patch.status === 'active') {
                    sets.push('archived_at = NULL');
                    if (patch.moveToTop) { sets.push('position = ?'); args.push(await topPosition()); }
                }
                if (patch.status === 'hidden') { sets.push('hidden_at = ?'); args.push(toSql(now)); }
            }
            args.push(id);
            await pool().query(`UPDATE family_todos SET ${sets.join(', ')} WHERE id = ?`, args);
            const r = await getRaw(id);
            return r ? mapRow(r) : null;
        },
        /** Порядок активных: ids — желаемый порядок (сверху вниз). Активные, не указанные в ids, остаются после них в прежнем порядке. */
        async reorder(ids) {
            await ensure();
            const [rows] = await pool().query(
                "SELECT id FROM family_todos WHERE status = 'active' ORDER BY position ASC, created_at DESC, id DESC",
            );
            const active = rows.map((r) => Number(r.id));
            const set = new Set(active);
            const wanted = [];
            for (const id of ids) if (set.has(id) && !wanted.includes(id)) wanted.push(id);
            const rest = active.filter((id) => !wanted.includes(id));
            const order = wanted.concat(rest);
            for (let i = 0; i < order.length; i++) {
                await pool().query('UPDATE family_todos SET position = ? WHERE id = ?', [(i + 1) * POS_STEP, order[i]]);
            }
        },
        async countActive() {
            await ensure();
            const [rows] = await pool().query("SELECT COUNT(*) AS n FROM family_todos WHERE status = 'active'");
            return Number(rows[0].n);
        },
    };
}

/** In-memory хранилище с той же семантикой — для тестов. */
function createMemoryTodoRepo() {
    const rows = [];
    let nextId = 1;
    const pub = (r) => ({ id: r.id, text: r.text, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, archivedAt: r.archivedAt, position: r.position });
    const top = () => {
        const a = rows.filter((r) => r.status === 'active');
        return a.length ? Math.min(...a.map((r) => r.position)) - POS_STEP : 0;
    };
    const byPos = (a, b) => (a.position !== b.position ? a.position - b.position
        : (a.createdAt === b.createdAt ? b.id - a.id : (a.createdAt < b.createdAt ? 1 : -1)));
    return {
        rows,
        async listVisible() {
            return rows.filter((r) => r.status !== 'hidden').sort(byPos).map(pub);
        },
        async get(id) {
            const r = rows.find((x) => x.id === id);
            return r ? { ...pub(r), hidden: r.status === 'hidden' } : null;
        },
        async insert(text, now) {
            const t = new Date(now).toISOString();
            const r = { id: nextId++, text, status: 'active', createdAt: t, updatedAt: t, archivedAt: null, hiddenAt: null, position: top() };
            rows.push(r);
            return pub(r);
        },
        async update(id, patch, now) {
            const r = rows.find((x) => x.id === id);
            if (!r) return null;
            r.updatedAt = new Date(now).toISOString();
            if (patch.text !== undefined) r.text = patch.text;
            if (patch.status !== undefined) {
                r.status = patch.status;
                if (patch.status === 'archived') r.archivedAt = r.updatedAt;
                if (patch.status === 'active') {
                    r.archivedAt = null;
                    if (patch.moveToTop) r.position = top();
                }
                if (patch.status === 'hidden') r.hiddenAt = r.updatedAt;
            }
            return pub(r);
        },
        async reorder(ids) {
            const active = rows.filter((r) => r.status === 'active').sort(byPos);
            const set = new Set(active.map((r) => r.id));
            const wanted = [];
            for (const id of ids) if (set.has(id) && !wanted.includes(id)) wanted.push(id);
            const order = wanted.concat(active.map((r) => r.id).filter((id) => !wanted.includes(id)));
            order.forEach((id, i) => { rows.find((r) => r.id === id).position = (i + 1) * POS_STEP; });
        },
        async countActive() {
            return rows.filter((r) => r.status === 'active').length;
        },
    };
}

// ---------------------------------------------------------------------------------------------
// Настройка «Уведомления списка» по устройствам: колонка fcm_tokens.todo_notify.
// NULL = устройство ещё не передавало настройку (по умолчанию включено), 0 = явно выключено, 1 = включено.
// ---------------------------------------------------------------------------------------------
function createMysqlTodoNotifyStore(getPool) {
    let ensured = null;
    function ensure() {
        if (!ensured) {
            ensured = ensureColumn(getPool(), 'fcm_tokens', 'todo_notify',
                "todo_notify TINYINT(1) NULL DEFAULT NULL COMMENT 'NULL = не передавалось (включено по умолчанию), 0 = выключено'").catch((e) => { ensured = null; throw e; });
        }
        return ensured;
    }
    return {
        async setPref(token, enabled) {
            await ensure();
            await getPool().query('UPDATE fcm_tokens SET todo_notify = ? WHERE token = ?', [enabled ? 1 : 0, token]);
        },
        async listTokens() {
            await ensure();
            const [rows] = await getPool().query('SELECT token, todo_notify FROM fcm_tokens ORDER BY last_seen_at DESC');
            // все, кроме явно выключивших (todo_notify = 0)
            return rows.map((r) => ({ token: r.token, enabled: r.todo_notify == null || Number(r.todo_notify) !== 0 }));
        },
    };
}

function createMemoryTodoNotifyStore(initial = []) {
    const map = new Map(initial.map((t) => [t.token, t.enabled !== false]));
    return {
        map,
        async setPref(token, enabled) { if (map.has(token)) map.set(token, !!enabled); },
        async listTokens() { return [...map.entries()].map(([token, enabled]) => ({ token, enabled })); },
    };
}

/** Отправка data-пуша списка через firebase-admin (как остальные пуши power-monitor). */
function createFcmTodoSender({ admin, initFirebase, removeInvalidToken }) {
    return async function send(tokens, data) {
        if (!initFirebase()) return { sent: 0, failed: 0, skipped: 'firebase not initialized' };
        if (!tokens.length) return { sent: 0, failed: 0, skipped: 'no tokens' };
        const message = {
            data,
            android: { priority: 'high', ttl: 6 * 3600 * 1000 },
            tokens,
        };
        const response = await admin.messaging().sendEachForMulticast(message);
        const errors = [];
        for (let i = 0; i < response.responses.length; i++) {
            const item = response.responses[i];
            if (!item.success) {
                const code = item.error && item.error.code;
                errors.push(code || (item.error && item.error.message));
                if (removeInvalidToken && (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-registration-token')) {
                    await removeInvalidToken(tokens[i]).catch(() => {});
                }
            }
        }
        return { sent: response.successCount, failed: response.failureCount, errors };
    };
}

function todoPushText(event, text) {
    return (event === 'added' ? 'Добавлено: ' : 'В архив: ') + text;
}

function fail(status, message) {
    const e = new Error(message);
    e.status = status;
    return e;
}

function parseText(v) {
    if (typeof v !== 'string') throw fail(400, 'text (string) required');
    const t = v.trim();
    if (!t) throw fail(400, 'text must not be empty');
    if (t.length > MAX_TEXT) throw fail(400, `text too long (max ${MAX_TEXT})`);
    return t;
}

function parseId(v) {
    if (!/^\d{1,18}$/.test(String(v))) throw fail(400, 'invalid id');
    return Number(v);
}

/**
 * @param notifyStore  { listTokens() } — токены устройств с флагом todo_notify
 * @param sendPush     async (tokens, data) => result — отправка FCM
 */
function createTodoService({ repo, now = () => new Date(), notifyStore = null, sendPush = null, log = console }) {
    async function visibleOr404(id) {
        const item = await repo.get(id);
        if (!item || item.hidden) throw fail(404, 'todo not found');
        return item;
    }
    /** Пуш не должен ломать ответ клиенту: ошибки только логируем. */
    async function notify(event, item, authorToken) {
        if (!notifyStore || !sendPush) return null;
        try {
            const all = await notifyStore.listTokens();
            const tokens = all.filter((t) => t.enabled && t.token !== authorToken).map((t) => t.token);
            const activeCount = await repo.countActive();
            const data = {
                type: 'todo_update',
                event,
                id: String(item.id),
                text: String(item.text).slice(0, 1000),
                title: todoPushText(event, item.text).slice(0, 1100),
                activeCount: String(activeCount),
                timestamp: new Date(now()).toISOString(),
            };
            const r = tokens.length ? await sendPush(tokens, data) : { sent: 0, failed: 0, skipped: 'no recipients' };
            log.log(`todo push ${event} #${item.id}: recipients=${tokens.length} sent=${r.sent} failed=${r.failed}${r.skipped ? ' skipped=' + r.skipped : ''}${r.errors && r.errors.length ? ' errors=' + r.errors.join(',') : ''}`);
            return r;
        } catch (e) {
            log.error('todo push error:', e.message);
            return { error: e.message };
        }
    }
    const pending = new Set();
    function notifyAsync(event, item, authorToken) {
        const p = notify(event, item, authorToken).finally(() => pending.delete(p));
        pending.add(p);
    }
    return {
        /** дождаться фоновых пушей (для тестов) */
        async flushNotifications() { await Promise.all([...pending]); },
        notify,
        async list() {
            const items = await repo.listVisible();
            const active = items.filter((i) => i.status === 'active');   // repo уже отдаёт по position
            const archived = items.filter((i) => i.status === 'archived')
                .sort((a, b) => ((a.archivedAt || '') < (b.archivedAt || '') ? 1 : -1));
            return { success: true, activeCount: active.length, active, archived };
        },
        async create(body, authorToken = null) {
            const text = parseText(body && body.text);
            const item = await repo.insert(text, now());
            notifyAsync('added', item, authorToken);
            return { success: true, item };
        },
        /**
         * PATCH { text?, status? }. status: active (восстановить — встаёт наверх), archived (в архив = «сделано»),
         * hidden (окончательно удалить из архива — только скрыть). Скрытые пункты не меняются (404).
         */
        async update(idRaw, body, authorToken = null) {
            const id = parseId(idRaw);
            const b = body || {};
            const patch = {};
            if (b.text !== undefined) patch.text = parseText(b.text);
            if (b.status !== undefined) {
                if (!STATUSES.includes(b.status)) throw fail(400, 'status must be one of: active, archived, hidden');
                patch.status = b.status;
            }
            if (patch.text === undefined && patch.status === undefined) throw fail(400, 'nothing to update: text or status required');
            const cur = await visibleOr404(id);
            if (patch.status === 'hidden' && cur.status !== 'archived') {
                throw fail(409, 'only archived todos can be permanently deleted (archive it first)');
            }
            if (patch.status === 'active' && cur.status !== 'active') patch.moveToTop = true;
            const item = await repo.update(id, patch, now());
            if (patch.status === 'archived' && cur.status === 'active') notifyAsync('archived', item, authorToken);
            return { success: true, item };
        },
        /** DELETE: активный → в архив; архивный → скрыть (окончательно удалить). Из БД ничего не стирается. */
        async remove(idRaw, authorToken = null) {
            const id = parseId(idRaw);
            const cur = await visibleOr404(id);
            const status = cur.status === 'active' ? 'archived' : 'hidden';
            const item = await repo.update(id, { status }, now());
            if (status === 'archived') notifyAsync('archived', item, authorToken);
            return { success: true, item };
        },
        /** PUT /api/todos/order { ids: [...] } — общий порядок активных пунктов. */
        async reorder(body) {
            const ids = body && body.ids;
            if (!Array.isArray(ids) || ids.some((x) => !/^\d{1,18}$/.test(String(x)))) {
                throw fail(400, 'ids (array of todo ids) required');
            }
            if (ids.length > 5000) throw fail(400, 'too many ids');
            await repo.reorder(ids.map(Number));
            return this.list();
        },
    };
}

function authorFromReq(req) {
    const h = req.get && req.get('x-fcm-token');
    const b = req.body && typeof req.body.clientToken === 'string' ? req.body.clientToken : null;
    const t = (h || b || '').trim();
    return t || null;
}

function registerTodoRoutes(app, service) {
    const wrap = (fn) => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            const out = await fn(req);
            res.status(out.code || 200).json(out.body);
        } catch (e) {
            if (!e.status) console.error('Ошибка /api/todos:', e);
            res.status(e.status || 500).json({ success: false, error: e.status ? e.message : 'internal error' });
        }
    };
    app.get('/api/todos', wrap(async () => ({ body: await service.list() })));
    app.post('/api/todos', wrap(async (req) => ({ code: 201, body: await service.create(req.body, authorFromReq(req)) })));
    app.put('/api/todos/order', wrap(async (req) => ({ body: await service.reorder(req.body) })));
    app.patch('/api/todos/:id', wrap(async (req) => ({ body: await service.update(req.params.id, req.body, authorFromReq(req)) })));
    app.delete('/api/todos/:id', wrap(async (req) => ({ body: await service.remove(req.params.id, authorFromReq(req)) })));
}

module.exports = {
    createMysqlTodoRepo, createMemoryTodoRepo, createTodoService, registerTodoRoutes, CREATE_TABLE_SQL, MAX_TEXT,
    createMysqlTodoNotifyStore, createMemoryTodoNotifyStore, createFcmTodoSender, todoPushText, ensureColumn,
};
