const axios = require('axios');
const crypto = require('crypto');

// --- Настройки Marstek ---
const MARSTEK_EMAIL = process.env.MARSTEK_EMAIL;
const MARSTEK_PASSWORD = process.env.MARSTEK_PASSWORD;
const MARSTEK_POLL_INTERVAL_MS = parseInt(process.env.MARSTEK_POLL_INTERVAL_MS || '300000', 10); // 5 min default
const MARSTEK_LOGIN_URL = 'https://eu.hamedata.com/app/Solar/v2_get_device.php';
const MARSTEK_STATUS_URL = 'https://eu.hamedata.com/ems/api/v1/getDeviceList';

/** @typedef {{ deviceId: string, deviceName: string, devid: string, sn: string }} MarstekDeviceConfig */

/** Fixed mapping: storage device_id → cloud devid/SN (env overrides devid). */
const MARSTEK_DEVICE_CONFIGS = [
    {
        deviceId: 'marstek',
        deviceName: 'Марстек',
        devid: process.env.MARSTEK_DEVID || '294401313950524550110136',
        sn: 'HVE362262006678',
    },
    {
        deviceId: 'marstek2',
        deviceName: 'Марстек 2',
        devid: process.env.MARSTEK2_DEVID || '235f05383854504750110136',
        sn: 'HVE362264004348',
    },
];

// Cache token between polls
let cachedToken = null;
let tokenCachedAt = 0;

// Short TTL cache for the whole poll result (array of device readings)
const CACHE_TTL_MS = 30 * 1000; // 30 seconds
let listCache = { states: null, cachedAt: 0, inFlightFetch: null };

// Last good reading cache per device_id for grace period during transient failures
const GRACE_PERIOD_MS = 15 * 60 * 1000; // 15 minutes
/** @type {Map<string, { state: object, cachedAt: number }>} */
const lastGoodByDeviceId = new Map();

/**
 * Compute MD5 hash for password
 * @param {string} password
 * @returns {string}
 */
function md5Hash(password) {
    return crypto.createHash('md5').update(password).digest('hex');
}

/**
 * @returns {MarstekDeviceConfig[]}
 */
function getConfiguredDevices() {
    return MARSTEK_DEVICE_CONFIGS;
}

/**
 * Pick a cloud device by configured devid, falling back to SN.
 * @param {Array<object>} devices
 * @param {MarstekDeviceConfig} config
 * @returns {object|undefined}
 */
function findCloudDevice(devices, config) {
    if (!Array.isArray(devices) || !config) return undefined;
    const byDevid = devices.find((d) => d && String(d.devid) === String(config.devid));
    if (byDevid) return byDevid;
    return devices.find((d) => d && String(d.sn) === String(config.sn));
}

/**
 * Login to Marstek cloud and get token
 * @returns {Promise<string>} token
 */
async function login() {
    if (!MARSTEK_EMAIL || !MARSTEK_PASSWORD) {
        throw new Error('Marstek не настроен: отсутствуют MARSTEK_EMAIL или MARSTEK_PASSWORD');
    }

    const passwordMd5 = md5Hash(MARSTEK_PASSWORD);
    const url = `${MARSTEK_LOGIN_URL}?pwd=${passwordMd5}&mailbox=${encodeURIComponent(MARSTEK_EMAIL)}`;

    try {
        const response = await axios.get(url, { timeout: 10000 });
        const data = response.data;

        // code "2" = success
        if (data && data.code === '2' && data.token) {
            cachedToken = data.token;
            tokenCachedAt = Date.now();
            return data.token;
        }

        throw new Error(`Marstek login failed: code=${data?.code}, msg=${data?.msg || 'unknown'}`);
    } catch (error) {
        if (error.response) {
            throw new Error(`Marstek login HTTP ${error.response.status}: ${error.response.statusText}`);
        }
        throw error;
    }
}

/**
 * Get device status from Marstek cloud
 * @param {string} token
 * @returns {Promise<{ devices: Array, rawCode: number|string|null, rawMsg: string|null }>}
 */
async function getDeviceStatus(token) {
    try {
        const response = await axios.get(MARSTEK_STATUS_URL, {
            params: { token },
            timeout: 15000,
        });

        const data = response.data;
        const rawCode = data?.code ?? null;
        const rawMsg = data?.msg ?? null;

        // code 8 = no access (token expired)
        if (data && data.code === 8) {
            throw new Error('TOKEN_EXPIRED');
        }

        // code 1 = ok/success based on observed behavior
        if (data && data.code === 1 && Array.isArray(data.data)) {
            return { devices: data.data, rawCode, rawMsg };
        }

        // Unexpected response: log code/msg for diagnosis
        console.warn(`Marstek getDeviceList unexpected response: code=${rawCode}, msg=${rawMsg}`);
        return { devices: [], rawCode, rawMsg };
    } catch (error) {
        if (error.message === 'TOKEN_EXPIRED') {
            throw error;
        }
        if (error.response) {
            throw new Error(`Marstek status HTTP ${error.response.status}: ${error.response.statusText}`);
        }
        throw error;
    }
}

/**
 * Map one cloud device payload to the stored/API shape.
 * @param {object} deviceState
 * @param {MarstekDeviceConfig} config
 * @param {boolean} fromGracePeriod
 * @returns {object}
 */
function mapDeviceReading(deviceState, config, fromGracePeriod) {
    const soc = deviceState.soc != null ? Number(deviceState.soc) : null;
    const charge = deviceState.charge != null ? Number(deviceState.charge) : null;
    const discharge = deviceState.discharge != null ? Number(deviceState.discharge) : null;
    const load = deviceState.load != null ? Number(deviceState.load) : null;
    const pv = deviceState.pv != null ? Number(deviceState.pv) : null;
    const grid = deviceState.grid != null ? Number(deviceState.grid) : null;
    const reportTime = deviceState.report_time ? new Date(deviceState.report_time * 1000) : null;

    return {
        deviceSn: deviceState.sn || deviceState.devid || config.sn || 'unknown',
        deviceId: config.deviceId,
        deviceName: config.deviceName,
        soc: soc !== null && !isNaN(soc) ? Math.max(0, Math.min(100, soc)) : null,
        charge: charge !== null && !isNaN(charge) ? charge : null,
        discharge: discharge !== null && !isNaN(discharge) ? discharge : null,
        load: load !== null && !isNaN(load) ? load : null,
        pv: pv !== null && !isNaN(pv) ? pv : null,
        grid: grid !== null && !isNaN(grid) ? grid : null,
        reportTime,
        error: null,
        fromGracePeriod,
    };
}

/**
 * Error / empty reading for one configured device.
 * @param {MarstekDeviceConfig} config
 * @param {string} errorMessage
 */
function errorReading(config, errorMessage) {
    return {
        deviceSn: config.sn || 'unknown',
        deviceId: config.deviceId,
        deviceName: config.deviceName,
        soc: null,
        charge: null,
        discharge: null,
        load: null,
        pv: null,
        grid: null,
        reportTime: null,
        error: errorMessage,
        fromGracePeriod: false,
    };
}

/**
 * Resolve one configured device from a fresh cloud list, or grace-period cache.
 * @param {Array<object>} devices
 * @param {MarstekDeviceConfig} config
 * @param {{ rawCode: *, rawMsg: * }} meta
 * @param {number} now
 */
function resolveOneDevice(devices, config, meta, now) {
    const found = findCloudDevice(devices, config);
    if (found) {
        lastGoodByDeviceId.set(config.deviceId, { state: found, cachedAt: now });
        return mapDeviceReading(found, config, false);
    }

    const lastGood = lastGoodByDeviceId.get(config.deviceId);
    if (lastGood && now - lastGood.cachedAt < GRACE_PERIOD_MS) {
        const age = Math.round((now - lastGood.cachedAt) / 1000);
        console.warn(
            `Marstek ${config.deviceId} (${config.devid}) not found. Serving last good reading from ${age}s ago (within grace period).`
        );
        return mapDeviceReading(lastGood.state, config, true);
    }

    console.warn(
        `Marstek ${config.deviceId} not found. Cloud response: code=${meta.rawCode}, msg=${meta.rawMsg}, deviceCount=${devices.length}`
    );
    return errorReading(
        config,
        `Marstek device ${config.deviceId} not found in account (devid=${config.devid}, cloud code=${meta.rawCode})`
    );
}

/**
 * Serve all configured devices from per-device grace caches, if any are fresh.
 * Used when the whole cloud fetch fails.
 * @param {Error} err
 * @param {number} now
 * @returns {Array<object>|null} readings or null if none within grace
 */
function tryGraceForAll(err, now) {
    const configs = getConfiguredDevices();
    const results = [];
    let anyGrace = false;
    for (const config of configs) {
        const lastGood = lastGoodByDeviceId.get(config.deviceId);
        if (lastGood && now - lastGood.cachedAt < GRACE_PERIOD_MS) {
            const age = Math.round((now - lastGood.cachedAt) / 1000);
            console.warn(
                `Marstek ${config.deviceId} fetch failed: ${err.message}. Serving last good reading from ${age}s ago (within grace period).`
            );
            results.push(mapDeviceReading(lastGood.state, config, true));
            anyGrace = true;
        } else {
            results.push(errorReading(config, err.message));
        }
    }
    return anyGrace ? results : null;
}

/**
 * Fetch Marstek battery status for all configured devices.
 * Shared cloud call; per-device short cache + grace-period reading.
 * @param {boolean} forceRefresh
 * @returns {Promise<Array<object>>}
 */
async function fetchMarstekStatus(forceRefresh = false) {
    if (!MARSTEK_EMAIL || !MARSTEK_PASSWORD) {
        throw new Error('Marstek не настроен: отсутствуют MARSTEK_EMAIL или MARSTEK_PASSWORD');
    }

    const now = Date.now();
    if (!forceRefresh && listCache.states && now - listCache.cachedAt < CACHE_TTL_MS) {
        return listCache.states;
    }

    if (listCache.inFlightFetch) {
        return listCache.inFlightFetch;
    }

    listCache.inFlightFetch = (async () => {
        let token = cachedToken;
        let retryCount = 0;
        const MAX_RETRIES = 1;
        const configs = getConfiguredDevices();

        while (retryCount <= MAX_RETRIES) {
            try {
                if (!token) {
                    token = await login();
                }

                let result;
                try {
                    result = await getDeviceStatus(token);
                } catch (error) {
                    if (error.message === 'TOKEN_EXPIRED') {
                        console.log('Marstek token expired, re-logging in...');
                        token = await login();
                        result = await getDeviceStatus(token);
                    } else {
                        throw error;
                    }
                }

                const { devices, rawCode, rawMsg } = result;
                const resolvedNow = Date.now();

                // If none of the configured devices are present, retry once with fresh login
                // (same transient empty-list behavior as before).
                const anyFound = configs.some((c) => findCloudDevice(devices, c));
                if (!anyFound) {
                    console.warn(
                        `Marstek configured devices not found. Cloud response: code=${rawCode}, msg=${rawMsg}, deviceCount=${devices.length}`
                    );
                    if (retryCount < MAX_RETRIES) {
                        console.log('Marstek devices not found, re-logging in and retrying...');
                        retryCount++;
                        token = await login();
                        continue;
                    }

                    const graceAll = tryGraceForAll(
                        new Error(`Marstek devices not found in account (cloud code=${rawCode})`),
                        resolvedNow
                    );
                    if (graceAll) {
                        listCache.states = graceAll;
                        listCache.cachedAt = resolvedNow;
                        return graceAll;
                    }

                    return configs.map((c) =>
                        errorReading(
                            c,
                            `Marstek device ${c.deviceId} not found in account (devid=${c.devid}, cloud code=${rawCode})`
                        )
                    );
                }

                // Resolve each device independently (found / grace / error)
                const readings = configs.map((c) =>
                    resolveOneDevice(devices, c, { rawCode, rawMsg }, resolvedNow)
                );

                listCache.states = readings;
                listCache.cachedAt = resolvedNow;
                return readings;
            } catch (err) {
                if (retryCount >= MAX_RETRIES) {
                    const graceAll = tryGraceForAll(err, Date.now());
                    if (graceAll) {
                        listCache.states = graceAll;
                        listCache.cachedAt = Date.now();
                        return graceAll;
                    }
                    throw err;
                }

                if (retryCount < MAX_RETRIES && err.message !== 'TOKEN_EXPIRED') {
                    console.warn(`Marstek fetch error on attempt ${retryCount + 1}: ${err.message}. Retrying...`);
                    retryCount++;
                    token = null;
                    continue;
                }

                throw err;
            }
        }

        throw new Error('Marstek fetch: max retries exhausted');
    })();

    try {
        return await listCache.inFlightFetch;
    } finally {
        listCache.inFlightFetch = null;
    }
}

/**
 * Get Marstek battery data for all configured devices
 * @param {boolean} forceRefresh
 * @returns {Promise<Array<{ deviceSn: string, deviceId: string, deviceName: string, soc: number|null, charge: number|null, discharge: number|null, load: number|null, pv: number|null, grid: number|null, reportTime: Date|null, error: string|null, fromGracePeriod: boolean }>>}
 */
async function getMarstekDataForAllDevices(forceRefresh = false) {
    if (!MARSTEK_EMAIL || !MARSTEK_PASSWORD) {
        return [];
    }

    try {
        return await fetchMarstekStatus(forceRefresh);
    } catch (error) {
        console.error('Ошибка получения данных Marstek:', error.message);
        return getConfiguredDevices().map((c) => errorReading(c, error.message));
    }
}

/**
 * Check if Marstek monitoring is enabled
 * @returns {boolean}
 */
function isMarstekEnabled() {
    return !!(MARSTEK_EMAIL && MARSTEK_PASSWORD);
}

/**
 * Get poll interval in milliseconds
 * @returns {number}
 */
function getPollIntervalMs() {
    return MARSTEK_POLL_INTERVAL_MS;
}

module.exports = {
    getMarstekDataForAllDevices,
    isMarstekEnabled,
    getPollIntervalMs,
    fetchMarstekStatus,
    getConfiguredDevices,
    findCloudDevice,
};
