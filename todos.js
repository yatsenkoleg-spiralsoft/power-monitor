/**
 * Общий семейный список дел / покупок (тудушка) для Android-приложения Roz Device Monitor.
 * Одна общая таблица family_todos в той же MySQL, что и остальные данные бэкенда.
 * Статусы: active (в списке), archived (архив = «сделано»), hidden (окончательно удалено из архива —
 * строка остаётся в БД, приложение её не показывает). Автоочистки нет. Автор не хранится.
 * Без авторизации — как и остальные /api-эндпоинты (Cloud Run --allow-unauthenticated, ключей нет).
 */

const STATUSES = ['active', 'archived', 'hidden'];
const MAX_TEXT = 1000;

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS family_todos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    text VARCHAR(1000) NOT NULL,
    status ENUM('active','archived','hidden') NOT NULL DEFAULT 'active',
    created_at DATETIME(3) NOT NULL COMMENT 'UTC',
    updated_at DATETIME(3) NOT NULL COMMENT 'UTC',
    archived_at DATETIME(3) NULL COMMENT 'UTC: когда перенесён в архив',
    hidden_at DATETIME(3) NULL COMMENT 'UTC: когда окончательно удалён из архива (скрыт)',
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
    };
}

/** MySQL-хранилище. Таблица создаётся сама при первом запросе (миграция 009 — то же для ручного запуска). */
function createMysqlTodoRepo(getPool) {
    let ensured = null;
    const pool = () => getPool();
    function ensure() {
        if (!ensured) {
            ensured = pool().query(CREATE_TABLE_SQL).catch((e) => { ensured = null; throw e; });
        }
        return ensured;
    }
    const COLS = 'id, text, status, created_at, updated_at, archived_at';
    async function getRaw(id) {
        const [rows] = await pool().query(`SELECT ${COLS}, hidden_at FROM family_todos WHERE id = ?`, [id]);
        return rows[0] || null;
    }
    return {
        async listVisible() {
            await ensure();
            const [rows] = await pool().query(
                `SELECT ${COLS} FROM family_todos WHERE status IN ('active','archived') ORDER BY created_at DESC, id DESC`,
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
            const [res] = await pool().query(
                'INSERT INTO family_todos (text, status, created_at, updated_at) VALUES (?, ?, ?, ?)',
                [text, 'active', t, t],
            );
            return mapRow(await getRaw(res.insertId));
        },
        /** patch: { text?, status? } ; archived_at выставляется при переходе в archived, сбрасывается при возврате в active. */
        async update(id, patch, now) {
            await ensure();
            const sets = ['updated_at = ?'];
            const args = [toSql(now)];
            if (patch.text !== undefined) { sets.push('text = ?'); args.push(patch.text); }
            if (patch.status !== undefined) {
                sets.push('status = ?'); args.push(patch.status);
                if (patch.status === 'archived') { sets.push('archived_at = ?'); args.push(toSql(now)); }
                if (patch.status === 'active') { sets.push('archived_at = NULL'); }
                if (patch.status === 'hidden') { sets.push('hidden_at = ?'); args.push(toSql(now)); }
            }
            args.push(id);
            await pool().query(`UPDATE family_todos SET ${sets.join(', ')} WHERE id = ?`, args);
            const r = await getRaw(id);
            return r ? mapRow(r) : null;
        },
    };
}

/** In-memory хранилище с той же семантикой — для тестов. */
function createMemoryTodoRepo() {
    const rows = [];
    let nextId = 1;
    const pub = (r) => ({ id: r.id, text: r.text, status: r.status, createdAt: r.createdAt, updatedAt: r.updatedAt, archivedAt: r.archivedAt });
    return {
        rows,
        async listVisible() {
            return rows.filter((r) => r.status !== 'hidden')
                .sort((a, b) => (a.createdAt === b.createdAt ? b.id - a.id : (a.createdAt < b.createdAt ? 1 : -1)))
                .map(pub);
        },
        async get(id) {
            const r = rows.find((x) => x.id === id);
            return r ? { ...pub(r), hidden: r.status === 'hidden' } : null;
        },
        async insert(text, now) {
            const t = new Date(now).toISOString();
            const r = { id: nextId++, text, status: 'active', createdAt: t, updatedAt: t, archivedAt: null, hiddenAt: null };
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
                if (patch.status === 'active') r.archivedAt = null;
                if (patch.status === 'hidden') r.hiddenAt = r.updatedAt;
            }
            return pub(r);
        },
    };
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

function createTodoService({ repo, now = () => new Date() }) {
    async function visibleOr404(id) {
        const item = await repo.get(id);
        if (!item || item.hidden) throw fail(404, 'todo not found');
        return item;
    }
    return {
        async list() {
            const items = await repo.listVisible();
            const active = items.filter((i) => i.status === 'active');
            const archived = items.filter((i) => i.status === 'archived')
                .sort((a, b) => ((a.archivedAt || '') < (b.archivedAt || '') ? 1 : -1));
            return { success: true, activeCount: active.length, active, archived };
        },
        async create(body) {
            const text = parseText(body && body.text);
            return { success: true, item: await repo.insert(text, now()) };
        },
        /**
         * PATCH { text?, status? }. status: active (восстановить), archived (в архив = «сделано»),
         * hidden (окончательно удалить из архива — только скрыть). Скрытые пункты не меняются (404).
         */
        async update(idRaw, body) {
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
            return { success: true, item: await repo.update(id, patch, now()) };
        },
        /** DELETE: активный → в архив; архивный → скрыть (окончательно удалить). Из БД ничего не стирается. */
        async remove(idRaw) {
            const id = parseId(idRaw);
            const cur = await visibleOr404(id);
            const status = cur.status === 'active' ? 'archived' : 'hidden';
            return { success: true, item: await repo.update(id, { status }, now()) };
        },
    };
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
    app.post('/api/todos', wrap(async (req) => ({ code: 201, body: await service.create(req.body) })));
    app.patch('/api/todos/:id', wrap(async (req) => ({ body: await service.update(req.params.id, req.body) })));
    app.delete('/api/todos/:id', wrap(async (req) => ({ body: await service.remove(req.params.id) })));
}

module.exports = {
    createMysqlTodoRepo, createMemoryTodoRepo, createTodoService, registerTodoRoutes, CREATE_TABLE_SQL, MAX_TEXT,
};
