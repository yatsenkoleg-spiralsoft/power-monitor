const test = require('node:test');
const assert = require('node:assert');

// Minimal MySQL env so db.js can load
process.env.MYSQL_HOST = process.env.MYSQL_HOST || '127.0.0.1';
process.env.MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'testdb';
process.env.MYSQL_USER = process.env.MYSQL_USER || 'test';
process.env.MYSQL_PASSWORD = process.env.MYSQL_PASSWORD || 'test';

const db = require('../db');

test('marstek2 history migration constants', () => {
    assert.equal(db.MARSTEK2_HISTORY_CUTOVER_UTC, '2026-12-31 15:51:30');
    assert.equal(db.MARSTEK2_HISTORY_MIGRATION_ID, '012_reassign_marstek2_history');
});

test('ensureMarstek2HistoryMigration is idempotent via schema_migrations', async () => {
    const calls = [];
    const fakePool = {
        async execute(sql, params) {
            calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
            if (sql.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) {
                return [{ affectedRows: 0 }];
            }
            if (sql.includes('SELECT id FROM schema_migrations')) {
                return [[{ id: db.MARSTEK2_HISTORY_MIGRATION_ID }]];
            }
            throw new Error(`unexpected execute: ${sql}`);
        },
        async query() {
            throw new Error('query should not be called when already applied');
        },
    };

    const result = await db.ensureMarstek2HistoryMigration(fakePool);
    assert.deepStrictEqual(result, { applied: false, reason: 'already_applied' });
    assert.equal(calls.some((c) => c.sql.includes('UPDATE power_status')), false);
});

test('ensureMarstek2HistoryMigration moves power_status in time window', async () => {
    const updates = [];
    let inserted = false;
    const fakePool = {
        async execute(sql, params) {
            const normalized = String(sql).replace(/\s+/g, ' ').trim();
            if (normalized.includes('CREATE TABLE IF NOT EXISTS schema_migrations')) {
                return [{ affectedRows: 0 }];
            }
            if (normalized.includes('SELECT id FROM schema_migrations')) {
                return [[]];
            }
            if (normalized.includes('UPDATE power_status') && normalized.includes('marstek2')) {
                updates.push({ table: 'power_status', params });
                return [{ affectedRows: 42 }];
            }
            if (normalized.includes('UPDATE power_status') && normalized.includes("'Марстек'")) {
                return [{ affectedRows: 10 }];
            }
            if (normalized.includes('information_schema.TABLES')) {
                return [[{ TABLE_NAME: 'daily_stats' }]];
            }
            if (normalized.includes('DELETE ds FROM daily_stats')) {
                return [{ affectedRows: 1 }];
            }
            if (normalized.includes('UPDATE daily_stats')) {
                updates.push({ table: 'daily_stats', params });
                return [{ affectedRows: 3 }];
            }
            if (normalized.includes('INSERT INTO schema_migrations')) {
                inserted = true;
                assert.equal(params[0], db.MARSTEK2_HISTORY_MIGRATION_ID);
                return [{ affectedRows: 1 }];
            }
            throw new Error(`unexpected execute: ${normalized}`);
        },
        async query(sql) {
            if (String(sql).includes('UTC_TIMESTAMP()')) {
                return [[{ now_utc: new Date('2027-01-01T12:00:00.000Z') }]];
            }
            throw new Error(`unexpected query: ${sql}`);
        },
    };

    const result = await db.ensureMarstek2HistoryMigration(fakePool);
    assert.equal(result.applied, true);
    assert.equal(result.powerStatusUpdated, 42);
    assert.equal(result.dailyStatsUpdated, 3);
    assert.equal(result.dailyStatsDeleted, 1);
    assert.equal(inserted, true);

    const ps = updates.find((u) => u.table === 'power_status');
    assert.ok(ps);
    assert.equal(ps.params[0], '2026-12-31 15:51:30');
    assert.ok(ps.params[1] instanceof Date);
});
