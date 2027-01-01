const test = require('node:test');
const assert = require('node:assert/strict');

// Minimal MySQL env so db.js (pulled in by fcm.js) can load
process.env.MYSQL_HOST = process.env.MYSQL_HOST || '127.0.0.1';
process.env.MYSQL_DATABASE = process.env.MYSQL_DATABASE || 'testdb';
process.env.MYSQL_USER = process.env.MYSQL_USER || 'test';
process.env.MYSQL_PASSWORD = process.env.MYSQL_PASSWORD || 'test';

const { buildPowerStatusData, toPercentString } = require('../fcm');

test('toPercentString: rounds known values, empty when unknown', () => {
    assert.equal(toPercentString(85.4), '85');
    assert.equal(toPercentString(85.6), '86');
    assert.equal(toPercentString(0), '0');
    assert.equal(toPercentString(null), '');
    assert.equal(toPercentString(undefined), '');
});

test('buildPowerStatusData: includes marstek percents and keeps charge_percent', () => {
    const data = buildPowerStatusData({
        gridPresent: false,
        chargePercent: 42.2,
        marstek1Percent: 87.6,
        marstek2Percent: 55.1,
        timestamp: '2026-01-01T12:00:00.000Z',
        notifyGridChange: true,
    });
    assert.deepEqual(data, {
        type: 'power_status',
        grid_present: '0',
        charge_percent: '42',
        marstek1_percent: '88',
        marstek2_percent: '55',
        timestamp: '2026-01-01T12:00:00.000Z',
        notify_grid: '1',
    });
});

test('buildPowerStatusData: empty marstek fields when SOC unknown; charge still present', () => {
    const data = buildPowerStatusData({
        gridPresent: true,
        chargePercent: 10,
        marstek1Percent: null,
        marstek2Percent: undefined,
        timestamp: '2026-01-01T12:00:00.000Z',
        notifyGridChange: false,
    });
    assert.equal(data.charge_percent, '10');
    assert.equal(data.marstek1_percent, '');
    assert.equal(data.marstek2_percent, '');
    assert.equal(data.grid_present, '1');
    assert.equal(data.notify_grid, '0');
});

test('buildPowerStatusData: charge_percent empty when EcoFlow unknown (backward compatible keys)', () => {
    const data = buildPowerStatusData({
        gridPresent: true,
        chargePercent: null,
        marstek1Percent: 70,
        marstek2Percent: 71,
        timestamp: '2026-01-01T12:00:00.000Z',
    });
    assert.equal(data.charge_percent, '');
    assert.equal(data.marstek1_percent, '70');
    assert.equal(data.marstek2_percent, '71');
    assert.ok(Object.prototype.hasOwnProperty.call(data, 'charge_percent'));
    assert.ok(Object.prototype.hasOwnProperty.call(data, 'marstek1_percent'));
    assert.ok(Object.prototype.hasOwnProperty.call(data, 'marstek2_percent'));
});
