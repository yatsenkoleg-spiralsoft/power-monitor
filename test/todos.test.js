/** Тесты /api/todos (общий семейный список) на in-memory хранилище. */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createMemoryTodoRepo, createTodoService, registerTodoRoutes } = require('../todos');

async function withServer(fn) {
    const repo = createMemoryTodoRepo();
    let t = Date.parse('2026-12-15T00:00:00Z');
    const app = express();
    app.use(express.json());
    registerTodoRoutes(app, createTodoService({ repo, now: () => new Date((t += 1000)) }));
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (method, path, body) => {
        const r = await fetch(base + path, {
            method,
            headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
        return { status: r.status, body: await r.json(), cache: r.headers.get('cache-control') };
    };
    try { await fn(call, repo); } finally { server.close(); }
}

test('создание, список, правка', async () => {
    await withServer(async (call) => {
        let r = await call('GET', '/api/todos');
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(r.body, { success: true, activeCount: 0, active: [], archived: [] });
        assert.strictEqual(r.cache, 'no-store');

        r = await call('POST', '/api/todos', { text: '  Молоко  ' });
        assert.strictEqual(r.status, 201);
        const milk = r.body.item;
        assert.strictEqual(milk.text, 'Молоко');
        assert.strictEqual(milk.status, 'active');
        assert.ok(milk.createdAt && milk.updatedAt);
        assert.strictEqual(milk.archivedAt, null);
        assert.strictEqual(milk.author, undefined);

        await call('POST', '/api/todos', { text: 'Полить цветы' });
        r = await call('GET', '/api/todos');
        assert.strictEqual(r.body.activeCount, 2);
        assert.deepStrictEqual(r.body.active.map((i) => i.text), ['Полить цветы', 'Молоко']); // новые сверху

        r = await call('PATCH', '/api/todos/' + milk.id, { text: 'Молоко 2 л' });
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.item.text, 'Молоко 2 л');
        assert.ok(r.body.item.updatedAt > milk.updatedAt);
    });
});

test('архив, восстановление, окончательное удаление только скрывает', async () => {
    await withServer(async (call, repo) => {
        const a = (await call('POST', '/api/todos', { text: 'Хлеб' })).body.item;
        const b = (await call('POST', '/api/todos', { text: 'Билеты' })).body.item;

        // удаление активного = в архив
        let r = await call('DELETE', '/api/todos/' + a.id);
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body.item.status, 'archived');
        assert.ok(r.body.item.archivedAt);

        r = await call('PATCH', '/api/todos/' + b.id, { status: 'archived' });
        assert.strictEqual(r.body.item.status, 'archived');

        r = await call('GET', '/api/todos');
        assert.strictEqual(r.body.activeCount, 0);
        assert.strictEqual(r.body.archived.length, 2);

        // восстановить
        r = await call('PATCH', '/api/todos/' + b.id, { status: 'active' });
        assert.strictEqual(r.body.item.status, 'active');
        assert.strictEqual(r.body.item.archivedAt, null);

        // окончательно удалить активный нельзя
        r = await call('PATCH', '/api/todos/' + b.id, { status: 'hidden' });
        assert.strictEqual(r.status, 409);

        // окончательно удалить из архива: PATCH hidden
        r = await call('PATCH', '/api/todos/' + a.id, { status: 'hidden' });
        assert.strictEqual(r.status, 200);
        r = await call('GET', '/api/todos');
        assert.deepStrictEqual(r.body.archived, []);
        assert.strictEqual(r.body.activeCount, 1);

        // скрытый недоступен для правок
        assert.strictEqual((await call('PATCH', '/api/todos/' + a.id, { status: 'active' })).status, 404);
        assert.strictEqual((await call('DELETE', '/api/todos/' + a.id)).status, 404);

        // строка осталась в БД
        assert.strictEqual(repo.rows.length, 2);
        assert.strictEqual(repo.rows.find((x) => x.id === a.id).status, 'hidden');

        // DELETE архивного = скрыть
        await call('PATCH', '/api/todos/' + b.id, { status: 'archived' });
        r = await call('DELETE', '/api/todos/' + b.id);
        assert.strictEqual(r.body.item.status, 'hidden');
        assert.strictEqual(repo.rows.length, 2);
        r = await call('GET', '/api/todos');
        assert.strictEqual(r.body.activeCount, 0);
        assert.deepStrictEqual(r.body.archived, []);
    });
});

test('валидация', async () => {
    await withServer(async (call) => {
        assert.strictEqual((await call('POST', '/api/todos', {})).status, 400);
        assert.strictEqual((await call('POST', '/api/todos', { text: '   ' })).status, 400);
        assert.strictEqual((await call('POST', '/api/todos', { text: 5 })).status, 400);
        assert.strictEqual((await call('POST', '/api/todos', { text: 'x'.repeat(1001) })).status, 400);
        const a = (await call('POST', '/api/todos', { text: 'ok' })).body.item;
        assert.strictEqual((await call('PATCH', '/api/todos/' + a.id, {})).status, 400);
        assert.strictEqual((await call('PATCH', '/api/todos/' + a.id, { status: 'done' })).status, 400);
        assert.strictEqual((await call('PATCH', '/api/todos/' + a.id, { text: '' })).status, 400);
        assert.strictEqual((await call('PATCH', '/api/todos/abc', { text: 'a' })).status, 400);
        assert.strictEqual((await call('PATCH', '/api/todos/999', { text: 'a' })).status, 404);
        assert.strictEqual((await call('DELETE', '/api/todos/999')).status, 404);
    });
});
