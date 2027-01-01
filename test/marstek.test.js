const test = require('node:test');
const assert = require('node:assert');
const axios = require('axios');

// Mock environment variables
process.env.MARSTEK_EMAIL = 'test@example.com';
process.env.MARSTEK_PASSWORD = 'testpassword';
process.env.MARSTEK_POLL_INTERVAL_MS = '300000';
// Use real production defaults so devid selection tests match marstek.js
delete process.env.MARSTEK_DEVID;
delete process.env.MARSTEK2_DEVID;

const MARSTEK_DEVID = '294401313950524550110136';
const MARSTEK_SN = 'HVE362262006678';
const MARSTEK2_DEVID = '235f05383854504750110136';
const MARSTEK2_SN = 'HVE362264004348';

// Track console output
const consoleLogs = [];
const consoleErrors = [];
const consoleWarns = [];
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

function captureConsole() {
    consoleLogs.length = 0;
    consoleErrors.length = 0;
    consoleWarns.length = 0;
    console.log = (...args) => { consoleLogs.push(args.join(' ')); };
    console.error = (...args) => { consoleErrors.push(args.join(' ')); };
    console.warn = (...args) => { consoleWarns.push(args.join(' ')); };
}

function restoreConsole() {
    console.log = originalLog;
    console.error = originalError;
    console.warn = originalWarn;
}

const originalAxiosGet = axios.get;

function mockAxiosGet(fn) {
    axios.get = fn;
}

function restoreAxios() {
    axios.get = originalAxiosGet;
}

function freshMarstekModule() {
    delete require.cache[require.resolve('../marstek.js')];
    return require('../marstek.js');
}

function vnse(overrides) {
    return {
        type: 'VNSE3-0',
        sn: MARSTEK_SN,
        devid: MARSTEK_DEVID,
        soc: 85,
        charge: 250,
        discharge: 100,
        load: 150,
        pv: 500,
        grid: 0,
        report_time: 1731160000,
        ...overrides,
    };
}

function vnse2(overrides) {
    return vnse({
        sn: MARSTEK2_SN,
        devid: MARSTEK2_DEVID,
        soc: 40,
        charge: 0,
        discharge: 200,
        load: 180,
        pv: 50,
        grid: 100,
        ...overrides,
    });
}

function okList(devices) {
    return { data: { code: 1, msg: 'ok', data: devices } };
}

test('Marstek: successful device fetch (both units by devid)', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    let callCount = 0;
    mockAxiosGet(async (url) => {
        callCount++;
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'test-token-123', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            // New unit listed first — must still map by devid, not first VNSE3-0
            return okList([vnse2(), vnse()]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();

        assert.equal(result.length, 2);
        assert.equal(result[0].deviceId, 'marstek');
        assert.equal(result[0].deviceName, 'Марстек');
        assert.equal(result[0].deviceSn, MARSTEK_SN);
        assert.equal(result[0].soc, 85);
        assert.equal(result[0].charge, 250);
        assert.equal(result[0].error, null);
        assert.equal(result[0].fromGracePeriod, false);

        assert.equal(result[1].deviceId, 'marstek2');
        assert.equal(result[1].deviceName, 'Марстек 2');
        assert.equal(result[1].deviceSn, MARSTEK2_SN);
        assert.equal(result[1].soc, 40);
        assert.equal(result[1].discharge, 200);
        assert.equal(result[1].error, null);

        assert.equal(callCount, 2);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: select by SN fallback when devid missing on cloud payload', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'tok', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            return okList([
                vnse({ devid: 'wrong-devid', sn: MARSTEK_SN }),
                vnse2({ devid: 'also-wrong', sn: MARSTEK2_SN }),
            ]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();
        assert.equal(result[0].deviceId, 'marstek');
        assert.equal(result[0].soc, 85);
        assert.equal(result[1].deviceId, 'marstek2');
        assert.equal(result[1].soc, 40);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: one device missing — other still returned', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'tok', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            // Only original unit present
            return okList([vnse()]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();
        assert.equal(result.length, 2);
        assert.equal(result[0].deviceId, 'marstek');
        assert.equal(result[0].soc, 85);
        assert.equal(result[0].error, null);
        assert.equal(result[1].deviceId, 'marstek2');
        assert.equal(result[1].soc, null);
        assert.ok(result[1].error && result[1].error.includes('marstek2'));
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: token expiration triggers re-login and retry', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    let callCount = 0;
    let loginCount = 0;
    mockAxiosGet(async (url) => {
        callCount++;
        if (url.includes('v2_get_device.php')) {
            loginCount++;
            return { data: { code: '2', token: `test-token-${loginCount}`, msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            if (callCount === 2) {
                return { data: { code: 8, msg: 'no access', data: [] } };
            }
            return okList([vnse({ soc: 75 }), vnse2({ soc: 33 })]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();

        assert.equal(result.length, 2);
        assert.equal(result[0].soc, 75);
        assert.equal(result[1].soc, 33);
        assert.equal(result[0].fromGracePeriod, false);
        assert.equal(loginCount, 2);
        assert.equal(callCount, 4);
        assert.equal(consoleLogs.some((log) => log.includes('token expired')), true);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: missing all devices triggers re-login and retry', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    let callCount = 0;
    let loginCount = 0;
    mockAxiosGet(async (url) => {
        callCount++;
        if (url.includes('v2_get_device.php')) {
            loginCount++;
            return { data: { code: '2', token: `test-token-${loginCount}`, msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            if (callCount === 2) {
                return okList([]);
            }
            return okList([vnse({ soc: 80 })]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();

        assert.equal(result.length, 2);
        assert.equal(result[0].soc, 80);
        assert.equal(result[0].fromGracePeriod, false);
        assert.equal(result[1].error !== null, true);
        assert.equal(loginCount, 2);
        assert.equal(callCount, 4);
        assert.equal(consoleWarns.some((log) => log.includes('not found')), true);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: transient failure serves from grace period (per device)', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    let failureMode = false;

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'test-token-123', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            if (!failureMode) {
                return okList([vnse({ soc: 90 }), vnse2({ soc: 55 })]);
            }
            return okList([]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result1 = await marstek.getMarstekDataForAllDevices(true);
        assert.equal(result1[0].soc, 90);
        assert.equal(result1[1].soc, 55);
        assert.equal(result1[0].fromGracePeriod, false);

        failureMode = true;

        const result2 = await marstek.getMarstekDataForAllDevices(true);
        assert.equal(result2[0].soc, 90);
        assert.equal(result2[1].soc, 55);
        assert.equal(result2[0].fromGracePeriod, true);
        assert.equal(result2[1].fromGracePeriod, true);
        assert.equal(result2[0].error, null);
        assert.equal(consoleWarns.some((log) => log.includes('Serving last good reading')), true);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: one device stale grace — other fresh from cloud', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    let dropMarstek2 = false;

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'tok', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            if (!dropMarstek2) {
                return okList([vnse({ soc: 70 }), vnse2({ soc: 20 })]);
            }
            return okList([vnse({ soc: 71 })]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        await marstek.getMarstekDataForAllDevices(true);
        dropMarstek2 = true;
        const result = await marstek.getMarstekDataForAllDevices(true);
        assert.equal(result[0].soc, 71);
        assert.equal(result[0].fromGracePeriod, false);
        assert.equal(result[1].soc, 20);
        assert.equal(result[1].fromGracePeriod, true);
        assert.equal(result[1].error, null);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: failure beyond grace period returns errors for both', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'test-token-123', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            return okList([]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();

        assert.equal(result.length, 2);
        assert.equal(result[0].soc, null);
        assert.equal(result[1].soc, null);
        assert.equal(result[0].fromGracePeriod, false);
        assert.ok(result[0].error.includes('not found'));
        assert.ok(result[1].error.includes('not found'));
        assert.equal(consoleErrors.some((log) => log.includes('Ошибка получения данных Marstek')), false);
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: unexpected cloud response code is logged', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'test-token-123', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            return { data: { code: 99, msg: 'unexpected error', data: [] } };
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result = await marstek.getMarstekDataForAllDevices();

        assert.equal(result.length, 2);
        assert.equal(result[0].error !== null, true);
        assert.equal(
            consoleWarns.some((log) => log.includes('unexpected response') && log.includes('code=99')),
            true
        );
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: cache prevents redundant API calls', async () => {
    captureConsole();
    const marstek = freshMarstekModule();

    let callCount = 0;
    mockAxiosGet(async (url) => {
        callCount++;
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'test-token-123', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            return okList([vnse(), vnse2()]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const result1 = await marstek.getMarstekDataForAllDevices();
        assert.equal(result1[0].soc, 85);
        const initialCallCount = callCount;

        const result2 = await marstek.getMarstekDataForAllDevices();
        assert.equal(result2[0].soc, 85);
        assert.equal(result2[1].deviceId, 'marstek2');
        assert.equal(callCount, initialCallCount, 'Should not make additional API calls when cache is fresh');

        const result3 = await marstek.getMarstekDataForAllDevices(true);
        assert.equal(result3[0].soc, 85);
        assert.ok(callCount > initialCallCount, 'Should make API calls when forceRefresh is true');
    } finally {
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: no credentials returns empty array', async () => {
    const savedEmail = process.env.MARSTEK_EMAIL;
    const savedPassword = process.env.MARSTEK_PASSWORD;
    delete process.env.MARSTEK_EMAIL;
    delete process.env.MARSTEK_PASSWORD;

    try {
        const marstek = freshMarstekModule();
        const result = await marstek.getMarstekDataForAllDevices();
        assert.deepStrictEqual(result, []);
    } finally {
        process.env.MARSTEK_EMAIL = savedEmail;
        process.env.MARSTEK_PASSWORD = savedPassword;
    }
});

test('Marstek: isMarstekEnabled checks credentials', () => {
    const marstek = freshMarstekModule();

    assert.equal(marstek.isMarstekEnabled(), true);

    const savedEmail = process.env.MARSTEK_EMAIL;
    delete process.env.MARSTEK_EMAIL;

    delete require.cache[require.resolve('../marstek.js')];
    const marstekReloaded = require('../marstek.js');
    assert.equal(marstekReloaded.isMarstekEnabled(), false);

    process.env.MARSTEK_EMAIL = savedEmail;
});

test('Marstek: getPollIntervalMs returns configured value', () => {
    const marstek = freshMarstekModule();
    assert.equal(marstek.getPollIntervalMs(), 300000);
});

test('Marstek: MARSTEK_DEVID / MARSTEK2_DEVID env overrides', async () => {
    process.env.MARSTEK_DEVID = 'custom-devid-1';
    process.env.MARSTEK2_DEVID = 'custom-devid-2';
    captureConsole();
    const marstek = freshMarstekModule();

    mockAxiosGet(async (url) => {
        if (url.includes('v2_get_device.php')) {
            return { data: { code: '2', token: 'tok', msg: 'ok' } };
        }
        if (url.includes('getDeviceList')) {
            return okList([
                vnse({ devid: 'custom-devid-1', sn: 'OTHER1', soc: 11 }),
                vnse2({ devid: 'custom-devid-2', sn: 'OTHER2', soc: 22 }),
            ]);
        }
        throw new Error('Unexpected URL');
    });

    try {
        const configs = marstek.getConfiguredDevices();
        assert.equal(configs[0].devid, 'custom-devid-1');
        assert.equal(configs[1].devid, 'custom-devid-2');

        const result = await marstek.getMarstekDataForAllDevices();
        assert.equal(result[0].soc, 11);
        assert.equal(result[1].soc, 22);
    } finally {
        delete process.env.MARSTEK_DEVID;
        delete process.env.MARSTEK2_DEVID;
        restoreAxios();
        restoreConsole();
    }
});

test('Marstek: findCloudDevice prefers devid over SN', () => {
    const marstek = freshMarstekModule();
    const devices = [
        { devid: 'x', sn: MARSTEK_SN, soc: 1 },
        { devid: MARSTEK_DEVID, sn: 'other', soc: 2 },
    ];
    const found = marstek.findCloudDevice(devices, marstek.getConfiguredDevices()[0]);
    assert.equal(found.soc, 2);
});

console.log('All Marstek tests passed!');
