/** Тесты /api/todos v2: порядок, пуши списка (добавлено / в архив, без автора, флаг todo_notify). */
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');
const { createMemoryTodoRepo, createTodoService, registerTodoRoutes, createMemoryTodoNotifyStore } = require('../todos');

async function withServer(fn) {
    const repo = createMemoryTodoRepo();
    const store = createMemoryTodoNotifyStore([
        { token: 'tokA', enabled: true },
        { token: 'tokB', enabled: true },
        { token: 'tokC', enabled: false },
        { token: 'tokOld' },   // настройка не передавалась — включено по умолчанию
    ]);
    const sent = [];
    const sendPush = async (tokens, data) => { sent.push({ tokens, data }); return { sent: tokens.length, failed: 0 }; };
    let t = Date.parse('2026-12-15T00:00:00Z');
    const service = createTodoService({ repo, now: () => new Date((t += 1000)), notifyStore: store, sendPush, log: { log() {}, error() {} } });
    const app = express();
    app.use(express.json());
    registerTodoRoutes(app, service);
    const server = await new Promise((resolve) => { const s = app.listen(0, () => resolve(s)); });
    const base = 'http://127.0.0.1:' + server.address().port;
    const call = async (method, path, body, token) => {
        const headers = {};
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        if (token) headers['X-FCM-Token'] = token;
        const r = await fetch(base + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json() };
    };
    try { await fn({ call, repo, sent, service }); } finally { server.close(); }
}

const texts = (list) => list.map((i) => i.text);

test('новый пункт встаёт в начало; порядок сохраняется через PUT /order', async () => {
    await withServer(async ({ call }) => {
        for (const t of ['A', 'B', 'C']) await call('POST', '/api/todos', { text: t });
        let r = await call('GET', '/api/todos');
        assert.deepStrictEqual(texts(r.body.active), ['C', 'B', 'A']);
        const ids = r.body.active.map((i) => i.id);           // C B A
        r = await call('PUT', '/api/todos/order', { ids: [ids[2], ids[0], ids[1]] });   // A C B
        assert.strictEqual(r.status, 200);
        assert.deepStrictEqual(texts(r.body.active), ['A', 'C', 'B']);
        r = await call('GET', '/api/todos');
        assert.deepStrictEqual(texts(r.body.active), ['A', 'C', 'B']);
        // новый пункт — снова наверх
        await call('POST', '/api/todos', { text: 'D' });
        r = await call('GET', '/api/todos');
        assert.deepStrictEqual(texts(r.body.active), ['D', 'A', 'C', 'B']);
        // частичный список: указанные первыми, остальные следом в прежнем порядке
        const d = r.body.active[0].id;
        r = await call('PUT', '/api/todos/order', { ids: [d] });
        assert.deepStrictEqual(texts(r.body.active), ['D', 'A', 'C', 'B']);
        assert.strictEqual((await call('PUT', '/api/todos/order', { ids: 'x' })).status, 400);
        assert.strictEqual((await call('PUT', '/api/todos/order', { ids: ['abc'] })).status, 400);
    });
});

test('восстановленный из архива пункт встаёт наверх', async () => {
    await withServer(async ({ call }) => {
        for (const t of ['A', 'B', 'C']) await call('POST', '/api/todos', { text: t });
        let r = await call('GET', '/api/todos');
        const a = r.body.active.find((i) => i.text === 'A');
        await call('PATCH', '/api/todos/' + a.id, { status: 'archived' });
        r = await call('PATCH', '/api/todos/' + a.id, { status: 'active' });
        assert.strictEqual(r.body.item.status, 'active');
        r = await call('GET', '/api/todos');
        assert.deepStrictEqual(texts(r.body.active), ['A', 'C', 'B']);
    });
});

test('пуши: добавление и архив, всем кроме автора и выключивших; прочие события без пуша', async () => {
    await withServer(async ({ call, sent, service }) => {
        const a = (await call('POST', '/api/todos', { text: 'Молоко' }, 'tokA')).body.item;
        await service.flushNotifications();
        assert.strictEqual(sent.length, 1);
        assert.deepStrictEqual(sent[0].tokens.sort(), ['tokB', 'tokOld']);
        assert.strictEqual(sent[0].data.type, 'todo_update');
        assert.strictEqual(sent[0].data.event, 'added');
        assert.strictEqual(sent[0].data.title, 'Добавлено: Молоко');
        assert.strictEqual(sent[0].data.activeCount, '1');

        // правка текста — без пуша
        await call('PATCH', '/api/todos/' + a.id, { text: 'Молоко 2 л' }, 'tokB');
        await service.flushNotifications();
        assert.strictEqual(sent.length, 1);

        // в архив от B — получает A, C выключил
        await call('PATCH', '/api/todos/' + a.id, { status: 'archived' }, 'tokB');
        await service.flushNotifications();
        assert.strictEqual(sent.length, 2);
        assert.deepStrictEqual(sent[1].tokens.sort(), ['tokA', 'tokOld']);
        assert.strictEqual(sent[1].data.event, 'archived');
        assert.strictEqual(sent[1].data.title, 'В архив: Молоко 2 л');
        assert.strictEqual(sent[1].data.activeCount, '0');

        // повторный перевод в архив уже архивного — без пуша; восстановление — без пуша
        await call('PATCH', '/api/todos/' + a.id, { status: 'archived' }, 'tokB');
        await call('PATCH', '/api/todos/' + a.id, { status: 'active' }, 'tokB');
        await service.flushNotifications();
        assert.strictEqual(sent.length, 2);

        // DELETE активного = в архив → пуш; без токена автора — получают все включившие
        await call('DELETE', '/api/todos/' + a.id);
        await service.flushNotifications();
        assert.strictEqual(sent.length, 3);
        assert.deepStrictEqual(sent[2].tokens.sort(), ['tokA', 'tokB', 'tokOld']);

        // окончательное удаление из архива — без пуша
        await call('PATCH', '/api/todos/' + a.id, { status: 'hidden' }, 'tokA');
        await service.flushNotifications();
        assert.strictEqual(sent.length, 3);
    });
});

test('ошибка отправки пуша не ломает ответ', async () => {
    const repo = createMemoryTodoRepo();
    const service = createTodoService({
        repo,
        notifyStore: { async listTokens() { throw new Error('db down'); } },
        sendPush: async () => ({}),
        log: { log() {}, error() {} },
    });
    const r = await service.create({ text: 'x' });
    assert.strictEqual(r.item.text, 'x');
    await service.flushNotifications();
});
