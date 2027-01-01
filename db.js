const mysql = require('mysql2/promise');
const minuteQuery = require('./minuteQuery');

// Конфигурация подключения к MySQL из переменных окружения (обязательные параметры)
const dbConfig = {
    host: process.env.MYSQL_HOST,
    port: parseInt(process.env.MYSQL_PORT || '3306', 10),
    database: process.env.MYSQL_DATABASE,
    user: process.env.MYSQL_USER,
    password: process.env.MYSQL_PASSWORD,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0
};

// Часовой пояс Киева (Europe/Kyiv в IANA; в MySQL — Europe/Kiev). DST автоматически.
const KYIV_TZ = 'Europe/Kiev';
const KYIV_DATE_SQL = `DATE(CONVERT_TZ(UTC_TIMESTAMP(), '+00:00', '${KYIV_TZ}'))`;

// Проверка обязательных переменных окружения
if (!dbConfig.host || !dbConfig.database || !dbConfig.user || !dbConfig.password) {
    throw new Error('Требуются переменные окружения: MYSQL_HOST, MYSQL_DATABASE, MYSQL_USER, MYSQL_PASSWORD');
}

// Создаем пул подключений
let pool = null;
let gridStateMigrationComplete = false;
let startupMigrationsComplete = false;

/** Cutover: wrong battery (new unit) started being recorded under device_id=marstek */
const MARSTEK2_HISTORY_CUTOVER_UTC = '2026-12-31 15:51:30';
const MARSTEK2_HISTORY_MIGRATION_ID = '012_reassign_marstek2_history';

/**
 * Получает или создает пул подключений к MySQL
 */
function getPool() {
    if (!pool) {
        pool = mysql.createPool(dbConfig);
        console.log('Пул подключений к MySQL создан');
    }
    return pool;
}

/**
 * Закрывает пул подключений (для graceful shutdown)
 */
async function closePool() {
    if (pool) {
        await pool.end();
        pool = null;
        console.log('Пул подключений к MySQL закрыт');
    }
}

/**
 * Автоматическая идемпотентная миграция grid_state таблицы при старте.
 * Добавляет колонки для обработки UNKNOWN состояния и debounce, если их нет.
 */
async function ensureGridStateMigration() {
    if (gridStateMigrationComplete) return;
    
    const pool = getPool();
    const tableName = 'grid_state';
    const dbName = dbConfig.database;
    
    try {
        // Проверяем существование колонок через information_schema
        const [columns] = await pool.execute(
            `SELECT COLUMN_NAME FROM information_schema.COLUMNS 
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
            [dbName, tableName]
        );
        
        const existingColumns = new Set(columns.map(row => row.COLUMN_NAME));
        
        // Добавляем last_confirmed_present, если отсутствует
        if (!existingColumns.has('last_confirmed_present')) {
            console.log('Миграция grid_state: добавляем last_confirmed_present');
            await pool.execute(
                `ALTER TABLE ${tableName} 
                 ADD COLUMN last_confirmed_present TINYINT NULL 
                 COMMENT '1=grid present, 0=absent, NULL=unknown (last confirmed state before UNKNOWN)' 
                 AFTER confirmed_present`
            );
        }
        
        // Добавляем unknown_since, если отсутствует
        if (!existingColumns.has('unknown_since')) {
            console.log('Миграция grid_state: добавляем unknown_since');
            await pool.execute(
                `ALTER TABLE ${tableName} 
                 ADD COLUMN unknown_since DATETIME NULL 
                 COMMENT 'UTC: when continuous UNKNOWN state began' 
                 AFTER pending_streak`
            );
        }
        
        // Добавляем pending_off_minutes, если отсутствует
        if (!existingColumns.has('pending_off_minutes')) {
            console.log('Миграция grid_state: добавляем pending_off_minutes');
            await pool.execute(
                `ALTER TABLE ${tableName} 
                 ADD COLUMN pending_off_minutes INT NOT NULL DEFAULT 0 
                 COMMENT 'Minutes of consecutive ABSENT readings (for 2-min debounce)' 
                 AFTER pending_streak`
            );
        }
        
        // Добавляем pending_on_minutes, если отсутствует
        if (!existingColumns.has('pending_on_minutes')) {
            console.log('Миграция grid_state: добавляем pending_on_minutes');
            await pool.execute(
                `ALTER TABLE ${tableName} 
                 ADD COLUMN pending_on_minutes INT NOT NULL DEFAULT 0 
                 COMMENT 'Minutes of consecutive PRESENT readings after confirmed ABSENT (for 2-min debounce)' 
                 AFTER pending_off_minutes`
            );
        }
        
        // Backfill last_confirmed_present из confirmed_present, где еще NULL
        const [rows] = await pool.execute(
            `SELECT confirmed_present, last_confirmed_present FROM ${tableName} WHERE id = 1`
        );
        
        if (rows.length > 0 && rows[0].confirmed_present !== null && rows[0].last_confirmed_present === null) {
            console.log('Миграция grid_state: backfill last_confirmed_present');
            await pool.execute(
                `UPDATE ${tableName} 
                 SET last_confirmed_present = confirmed_present 
                 WHERE id = 1 AND confirmed_present IS NOT NULL AND last_confirmed_present IS NULL`
            );
        }
        
        gridStateMigrationComplete = true;
        console.log('Миграция grid_state завершена');
    } catch (error) {
        console.error('Ошибка миграции grid_state:', error.message);
        throw error;
    }
}

/**
 * Ensures schema_migrations tracking table exists (idempotent).
 * @param {import('mysql2/promise').Pool} [poolOverride]
 */
async function ensureSchemaMigrationsTable(poolOverride = null) {
    const p = poolOverride || getPool();
    await p.execute(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            id VARCHAR(128) NOT NULL,
            applied_at DATETIME NOT NULL COMMENT 'UTC when migration finished',
            PRIMARY KEY (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
        COMMENT='Applied one-time SQL/data migrations'
    `);
}

/**
 * One-time: rows stored as device_id=marstek from 2026-12-31 15:51:30 UTC onward
 * actually belong to the new Venus E 3.0 (marstek2). Upper bound is migration run
 * time so post-deploy writes of the original unit under marstek are not moved.
 * Recorded in schema_migrations so it runs once at startup.
 *
 * Tables: power_status (raw/minute/history source); daily_stats if present
 * (UNIQUE date+device_id — delete colliding marstek2 rows then rename).
 * @param {import('mysql2/promise').Pool} [poolOverride] - for unit tests
 */
async function ensureMarstek2HistoryMigration(poolOverride = null) {
    const pool = poolOverride || getPool();
    await ensureSchemaMigrationsTable(pool);

    const [existing] = await pool.execute(
        'SELECT id FROM schema_migrations WHERE id = ? LIMIT 1',
        [MARSTEK2_HISTORY_MIGRATION_ID]
    );
    if (existing.length > 0) {
        return { applied: false, reason: 'already_applied' };
    }

    // Capture upper bound before UPDATE so concurrent correct marstek writes after
    // this moment are not moved (and migration is marked applied immediately after).
    const [[nowRow]] = await pool.query('SELECT UTC_TIMESTAMP() AS now_utc');
    const upperBound = nowRow.now_utc;

    console.log(
        `Миграция ${MARSTEK2_HISTORY_MIGRATION_ID}: reassign marstek → marstek2 ` +
        `for [${MARSTEK2_HISTORY_CUTOVER_UTC}, ${upperBound instanceof Date ? upperBound.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '') : upperBound}) UTC`
    );

    const [psResult] = await pool.execute(
        `UPDATE power_status
         SET device_id = 'marstek2',
             device_name = 'Марстек 2'
         WHERE device_id = 'marstek'
           AND \`timestamp\` >= ?
           AND \`timestamp\` < ?`,
        [MARSTEK2_HISTORY_CUTOVER_UTC, upperBound]
    );

    // Rename remaining original-unit rows (pre-cutover + any already-correct post-deploy)
    await pool.execute(
        `UPDATE power_status
         SET device_name = 'Марстек'
         WHERE device_id = 'marstek'
           AND (device_name IS NULL OR device_name <> 'Марстек')`
    );

    // daily_stats may be unused, but schema defines UNIQUE(date, device_id)
    let dailyUpdated = 0;
    let dailyDeleted = 0;
    try {
        const [tables] = await pool.execute(
            `SELECT TABLE_NAME FROM information_schema.TABLES
             WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'daily_stats'`,
            [dbConfig.database]
        );
        if (tables.length > 0) {
            const cutoverDate = MARSTEK2_HISTORY_CUTOVER_UTC.slice(0, 10); // YYYY-MM-DD UTC
            const [delResult] = await pool.execute(
                `DELETE ds FROM daily_stats ds
                 INNER JOIN daily_stats other
                   ON other.date = ds.date AND other.device_id = 'marstek2'
                 WHERE ds.device_id = 'marstek'
                   AND ds.date >= ?`,
                [cutoverDate]
            );
            dailyDeleted = delResult.affectedRows || 0;

            const [updResult] = await pool.execute(
                `UPDATE daily_stats
                 SET device_id = 'marstek2',
                     device_name = 'Марстек 2'
                 WHERE device_id = 'marstek'
                   AND date >= ?`,
                [cutoverDate]
            );
            dailyUpdated = updResult.affectedRows || 0;
        }
    } catch (dailyErr) {
        console.warn(`Миграция ${MARSTEK2_HISTORY_MIGRATION_ID}: daily_stats skipped:`, dailyErr.message);
    }

    try {
        await pool.execute(
            'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
            [MARSTEK2_HISTORY_MIGRATION_ID, upperBound]
        );
    } catch (insertErr) {
        // Concurrent Cloud Run instance already recorded the migration
        if (insertErr && (insertErr.code === 'ER_DUP_ENTRY' || insertErr.errno === 1062)) {
            console.log(`Миграция ${MARSTEK2_HISTORY_MIGRATION_ID}: already recorded by another instance`);
            return {
                applied: false,
                reason: 'race_already_applied',
                powerStatusUpdated: psResult.affectedRows || 0,
            };
        }
        throw insertErr;
    }

    console.log(
        `Миграция ${MARSTEK2_HISTORY_MIGRATION_ID} завершена: ` +
        `power_status=${psResult.affectedRows || 0}, daily_stats updated=${dailyUpdated} deleted_dupes=${dailyDeleted}`
    );

    return {
        applied: true,
        powerStatusUpdated: psResult.affectedRows || 0,
        dailyStatsUpdated: dailyUpdated,
        dailyStatsDeleted: dailyDeleted,
        upperBound,
    };
}

/**
 * Startup migrations that must finish before the new revision serves traffic.
 */
async function runStartupMigrations() {
    if (startupMigrationsComplete) return;
    await ensureMarstek2HistoryMigration();
    startupMigrationsComplete = true;
}

/**
 * Записывает результат проверки устройства в базу данных
 */
async function savePowerStatus(deviceId, deviceName, isOnline, responseTimeMs = null, powerConsumptionW = null, voltageV = null, ecoflowChargePercent = null, errorMessage = null, temperatureC = null, humidityPercent = null, switchOn = null, powerInputW = null, marstekSocPercent = null, marstekChargeW = null, marstekDischargeW = null, marstekLoadW = null, marstekPvW = null, marstekGridW = null, marstekReportTime = null) {
    const pool = getPool();
    
    try {
        const query = `
            INSERT INTO power_status 
            (timestamp, device_id, device_name, is_online, switch_on, response_time_ms, power_consumption_w, power_input_w, voltage_v, ecoflow_charge_percent, temperature_c, humidity_percent, error_message, marstek_soc_percent, marstek_charge_w, marstek_discharge_w, marstek_load_w, marstek_pv_w, marstek_grid_w, marstek_report_time)
            VALUES (NOW(), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `;
        
        const [result] = await pool.execute(query, [
            deviceId,
            deviceName,
            isOnline ? 1 : 0,
            switchOn === null || switchOn === undefined ? null : (switchOn ? 1 : 0),
            responseTimeMs,
            powerConsumptionW,
            powerInputW,
            voltageV,
            ecoflowChargePercent,
            temperatureC,
            humidityPercent,
            errorMessage,
            marstekSocPercent,
            marstekChargeW,
            marstekDischargeW,
            marstekLoadW,
            marstekPvW,
            marstekGridW,
            marstekReportTime
        ]);
        
        return result.insertId;
    } catch (error) {
        console.error('Ошибка записи в power_status:', error.message);
        throw error;
    }
}

/**
 * Получает статистику за период
 */
async function getStats(deviceId = null, startDate = null, endDate = null) {
    const pool = getPool();
    
    try {
        let query = `
            SELECT 
                DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as date,
                device_id,
                device_name,
                COUNT(*) as total_checks,
                SUM(is_online) as minutes_online,
                COUNT(*) - SUM(is_online) as minutes_offline,
                AVG(CASE WHEN response_time_ms IS NOT NULL THEN response_time_ms END) as avg_response_time_ms,
                AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) as avg_power_w,
                -- Потребление: power_w * (1/60) часа / 1000 = кВт·ч
                SUM(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w * (1.0 / 60.0) / 1000.0 ELSE 0 END) as total_consumption_kwh,
                AVG(CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') AND ecoflow_charge_percent IS NOT NULL THEN ecoflow_charge_percent END) as ecoflow_charge_percent,
                AVG(marstek_soc_percent) as marstek_soc_percent
            FROM power_status
            WHERE 1=1
        `;
        
        const params = [];
        
        if (deviceId) {
            query += ' AND device_id = ?';
            params.push(deviceId);
        }
        
        if (startDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) >= ?';
            params.push(startDate);
        }
        
        if (endDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) <= ?';
            params.push(endDate);
        }
        
        query += ' GROUP BY DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')), device_id, device_name ORDER BY date DESC, device_id';
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения статистики:', error.message);
        throw error;
    }
}

/**
 * Получает детальные данные за день (по часам)
 */
async function getDailyDetails(deviceId, date) {
    const pool = getPool();
    
    try {
        const query = `
            SELECT 
                DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%Y-%m-%d %H:%i') as time,
                timestamp,
                is_online,
                response_time_ms,
                power_consumption_w,
                voltage_v,
                ecoflow_charge_percent,
                error_message
            FROM power_status
            WHERE device_id = ? AND DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) = ?
            ORDER BY CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev') ASC
        `;
        
        const [rows] = await pool.execute(query, [deviceId, date]);
        return rows;
    } catch (error) {
        console.error('Ошибка получения детальных данных:', error.message);
        throw error;
    }
}

/**
 * Получает данные для графика по дням
 */
async function getDailyChart(deviceId = null, days = 30) {
    const pool = getPool();
    
    try {
        let query, params;
        
        // Если days = 0 - запрашиваем только сегодня
        if (days === 0) {
            query = `
                SELECT 
                    DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as date,
                    device_id,
                    device_name,
                    COUNT(*) as total_checks,
                    SUM(is_online) as minutes_online,
                    COUNT(*) - SUM(is_online) as minutes_offline,
                    ROUND((SUM(is_online) / COUNT(*)) * 100, 2) as availability_percent,
                    AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) as avg_power_w,
                    -- Потребление: power_w * (1/60) часа / 1000 = кВт·ч
                    SUM(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w * (1.0 / 60.0) / 1000.0 ELSE 0 END) as total_consumption_kwh,
                    AVG(CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') AND ecoflow_charge_percent IS NOT NULL THEN ecoflow_charge_percent END) as ecoflow_charge_percent,
                    AVG(marstek_soc_percent) as marstek_soc_percent
                FROM power_status
                WHERE DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) = ${KYIV_DATE_SQL}
                ${deviceId ? 'AND device_id = ?' : ''}
                GROUP BY DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')), device_id, device_name
                ORDER BY date DESC, device_id
            `;
            
            params = deviceId ? [deviceId] : [];
        } else {
            query = `
                SELECT 
                    DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as date,
                    device_id,
                    device_name,
                    COUNT(*) as total_checks,
                    SUM(is_online) as minutes_online,
                    COUNT(*) - SUM(is_online) as minutes_offline,
                    ROUND((SUM(is_online) / COUNT(*)) * 100, 2) as availability_percent,
                    AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) as avg_power_w,
                    -- Потребление: power_w * (1/60) часа / 1000 = кВт·ч
                    SUM(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w * (1.0 / 60.0) / 1000.0 ELSE 0 END) as total_consumption_kwh,
                    AVG(CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') AND ecoflow_charge_percent IS NOT NULL THEN ecoflow_charge_percent END) as ecoflow_charge_percent,
                    AVG(marstek_soc_percent) as marstek_soc_percent
                FROM power_status
                WHERE CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev') >= DATE_SUB(${KYIV_DATE_SQL}, INTERVAL ? DAY)
                ${deviceId ? 'AND device_id = ?' : ''}
                GROUP BY DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')), device_id, device_name
                ORDER BY date DESC, device_id
            `;
            
            params = [days];
            if (deviceId) {
                params.push(deviceId);
            }
        }
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения данных для графика:', error.message);
        throw error;
    }
}

/**
 * Получает общую статистику (за все время или за период)
 */
async function getOverallStats(deviceId = null, startDate = null, endDate = null) {
    const pool = getPool();
    
    try {
        let query = `
            SELECT 
                device_id,
                device_name,
                COUNT(*) as total_checks,
                SUM(is_online) as total_minutes_online,
                COUNT(*) - SUM(is_online) as total_minutes_offline,
                ROUND((SUM(is_online) / COUNT(*)) * 100, 2) as availability_percent,
                ROUND(SUM(is_online) / 60.0, 2) as hours_online,
                ROUND((COUNT(*) - SUM(is_online)) / 60.0, 2) as hours_offline,
                AVG(CASE WHEN response_time_ms IS NOT NULL THEN response_time_ms END) as avg_response_time_ms,
                AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) as avg_power_w,
                -- Потребление: power_w * (1/60) часа / 1000 = кВт·ч
                SUM(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w * (1.0 / 60.0) / 1000.0 ELSE 0 END) as total_consumption_kwh,
                AVG(CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') AND ecoflow_charge_percent IS NOT NULL THEN ecoflow_charge_percent END) as ecoflow_charge_percent,
                AVG(marstek_soc_percent) as marstek_soc_percent
            FROM power_status
            WHERE 1=1
        `;
        
        const params = [];
        
        if (deviceId) {
            query += ' AND device_id = ?';
            params.push(deviceId);
        }
        
        if (startDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) >= ?';
            params.push(startDate);
        }
        
        if (endDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) <= ?';
            params.push(endDate);
        }
        
        query += ' GROUP BY device_id, device_name ORDER BY device_id';
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения общей статистики:', error.message);
        throw error;
    }
}

/**
 * Получает суммарное потребление за день (кВт*ч)
 * Формула: сумма (power_consumption_w * (1/60) часа) для каждой минуты с данными
 */
async function getDailyPowerConsumption(deviceId = null, startDate = null, endDate = null) {
    const pool = getPool();
    
    try {
        let query = `
            SELECT 
                DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as date,
                device_id,
                device_name,
                COUNT(CASE WHEN power_consumption_w IS NOT NULL THEN 1 END) as readings_count,
                AVG(power_consumption_w) as avg_power_w,
                -- Сумма: каждая минута с потреблением = power_w * (1/60) часа / 1000 = кВт*ч
                SUM(power_consumption_w * (1.0 / 60.0) / 1000.0) as total_consumption_kwh
            FROM power_status
            WHERE is_online = 1 AND power_consumption_w IS NOT NULL
        `;
        
        const params = [];
        
        if (deviceId) {
            query += ' AND device_id = ?';
            params.push(deviceId);
        }
        
        // Границы суток по Киеву -> UTC заранее (как в getMinuteData): условие по «голой» колонке
        // timestamp использует индекс, а не DATE(CONVERT_TZ(...)) по всей истории таблицы.
        if (startDate && minuteQuery.isValidDate(startDate)) {
            query += ' AND timestamp >= ?';
            params.push(minuteQuery.toSqlUtc(minuteQuery.kyivDayStartUtcMs(startDate)));
        }
        
        if (endDate && minuteQuery.isValidDate(endDate)) {
            query += ' AND timestamp < ?';
            params.push(minuteQuery.toSqlUtc(minuteQuery.kyivDayStartUtcMs(minuteQuery.addDays(endDate, 1))));
        }
        
        query += ' GROUP BY DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')), device_id, device_name ORDER BY date DESC, device_id';
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения суммарного потребления:', error.message);
        throw error;
    }
}

/**
 * Получает детальные данные о потреблении за день (для графика)
 */
async function getDailyPowerDetails(deviceId, date) {
    const pool = getPool();
    
    try {
        const query = `
            SELECT 
                DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%Y-%m-%d %H:%i') as time,
                timestamp,
                power_consumption_w,
                is_online
            FROM power_status
            WHERE device_id = ? AND DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) = ?
            ORDER BY CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev') ASC
        `;
        
        const [rows] = await pool.execute(query, [deviceId, date]);
        return rows;
    } catch (error) {
        console.error('Ошибка получения детальных данных о потреблении:', error.message);
        throw error;
    }
}

/**
 * Получает почасовые данные за период (для графика)
 */
async function getHourlyData(deviceId = null, startDate = null, endDate = null) {
    const pool = getPool();
    
    try {
        let query = `
            SELECT 
                DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%Y-%m-%d %H:00') as hour,
                DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as date,
                HOUR(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as hour_num,
                device_id,
                device_name,
                COUNT(*) as total_checks,
                SUM(is_online) as minutes_online,
                COUNT(*) - SUM(is_online) as minutes_offline,
                ROUND((SUM(is_online) / COUNT(*)) * 100, 2) as availability_percent,
                AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) as avg_power_w,
                -- Для агрегированных данных: средняя мощность * количество минут онлайн / 60 / 1000 (чтобы получить кВт·ч)
                COALESCE(AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) * (SUM(is_online) / 60.0) / 1000.0, 0) as total_consumption_kwh,
                AVG(CASE WHEN is_online = 1 AND voltage_v IS NOT NULL THEN voltage_v END) as voltage_v,
                AVG(CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') AND ecoflow_charge_percent IS NOT NULL THEN ecoflow_charge_percent END) as ecoflow_charge_percent,
                AVG(marstek_soc_percent) as marstek_soc_percent,
                AVG(temperature_c) as temperature_c,
                AVG(humidity_percent) as humidity_percent
            FROM power_status
            WHERE 1=1
        `;
        
        const params = [];
        
        if (deviceId) {
            query += ' AND device_id = ?';
            params.push(deviceId);
        }
        
        if (startDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) >= ?';
            params.push(startDate);
        }
        
        if (endDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) <= ?';
            params.push(endDate);
        }
        
        query += ' GROUP BY DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')), HOUR(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')), device_id, device_name ORDER BY date ASC, hour_num ASC, device_id';
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения почасовых данных:', error.message);
        throw error;
    }
}

/**
 * Получает данные агрегированные по 10 минут за период (для графика)
 */
async function getTenMinuteData(deviceId = null, startDate = null, endDate = null) {
    const pool = getPool();
    
    try {
        let query = `
            SELECT 
                DATE_FORMAT(
                    DATE_ADD(
                        DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%Y-%m-%d %H:%i'),
                        INTERVAL -MINUTE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) % 10 MINUTE
                    ),
                    '%Y-%m-%d %H:%i'
                ) as ten_minute,
                DATE(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev')) as date,
                device_id,
                device_name,
                COUNT(*) as total_checks,
                SUM(is_online) as minutes_online,
                COUNT(*) - SUM(is_online) as minutes_offline,
                ROUND((SUM(is_online) / COUNT(*)) * 100, 2) as availability_percent,
                AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) as avg_power_w,
                -- Для агрегированных данных: средняя мощность * количество минут онлайн / 60 / 1000 (чтобы получить кВт·ч)
                -- Используем COALESCE чтобы вернуть 0 если нет данных
                COALESCE(AVG(CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w END) * (SUM(is_online) / 60.0) / 1000.0, 0) as total_consumption_kwh,
                AVG(CASE WHEN is_online = 1 AND voltage_v IS NOT NULL THEN voltage_v END) as voltage_v,
                AVG(CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') AND ecoflow_charge_percent IS NOT NULL THEN ecoflow_charge_percent END) as ecoflow_charge_percent,
                AVG(marstek_soc_percent) as marstek_soc_percent,
                AVG(temperature_c) as temperature_c,
                AVG(humidity_percent) as humidity_percent
            FROM power_status
            WHERE 1=1
        `;
        
        const params = [];
        
        if (deviceId) {
            query += ' AND device_id = ?';
            params.push(deviceId);
        }
        
        if (startDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) >= ?';
            params.push(startDate);
        }
        
        if (endDate) {
            query += ' AND DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) <= ?';
            params.push(endDate);
        }
        
        query += ' GROUP BY DATE_FORMAT(DATE_ADD(DATE_FORMAT(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\'), \'%Y-%m-%d %H:%i\'), INTERVAL -MINUTE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')) % 10 MINUTE), \'%Y-%m-%d %H:%i\'), DATE(CONVERT_TZ(timestamp, \'+00:00\', \'Europe/Kiev\')), device_id, device_name ORDER BY ten_minute ASC, device_id';
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения данных по 10 минут:', error.message);
        throw error;
    }
}

/**
 * Получает поминутные данные за период (для графика)
 */
async function getMinuteData(deviceId = null, startDate = null, endDate = null) {
    const pool = getPool();
    
    try {
        let query = `
            SELECT 
                DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%Y-%m-%d %H:%i') as minute,
                DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%Y-%m-%d') as date,
                DATE_FORMAT(CONVERT_TZ(timestamp, '+00:00', 'Europe/Kiev'), '%H:%i') as time,
                timestamp,
                device_id,
                device_name,
                is_online,
                CASE WHEN is_online = 1 THEN 100 ELSE 0 END as availability_percent,
                CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w ELSE NULL END as avg_power_w,
                -- Потребление за минуту: power_w * (1/60) часа / 1000 = кВт·ч
                CASE WHEN is_online = 1 AND power_consumption_w IS NOT NULL THEN power_consumption_w * (1.0 / 60.0) / 1000.0 ELSE 0 END as total_consumption_kwh,
                CASE WHEN is_online = 1 AND voltage_v IS NOT NULL THEN voltage_v ELSE NULL END as voltage_v,
                CASE WHEN (device_id = 'ecoflow' OR device_id LIKE 'ecoflow%') THEN ecoflow_charge_percent ELSE NULL END as ecoflow_charge_percent,
                temperature_c,
                humidity_percent,
                marstek_soc_percent,
                marstek_charge_w,
                marstek_discharge_w,
                marstek_load_w,
                marstek_grid_w,
                marstek_report_time
            FROM power_status
            WHERE 1=1
        `;
        
        const params = [];
        
        if (deviceId) {
            query += ' AND device_id = ?';
            params.push(deviceId);
        }
        
        // Границы суток по Киеву переводим в UTC заранее: условие по «голой» колонке timestamp
        // использует индекс (device_id, timestamp) диапазоном, а не сканирует всю историю устройства.
        if (startDate) {
            query += ' AND timestamp >= ?';
            params.push(minuteQuery.toSqlUtc(minuteQuery.kyivDayStartUtcMs(startDate)));
        }
        
        if (endDate) {
            query += ' AND timestamp < ?';
            params.push(minuteQuery.toSqlUtc(minuteQuery.kyivDayStartUtcMs(minuteQuery.addDays(endDate, 1))));
        }
        
        query += ' ORDER BY timestamp ASC, device_id';
        
        const [rows] = await pool.execute(query, params);
        return rows;
    } catch (error) {
        console.error('Ошибка получения поминутных данных:', error.message);
        throw error;
    }
}

/**
 * Последняя запись по каждому устройству (текущий снимок из БД)
 */
async function getCurrentStatus() {
    const pool = getPool();

    try {
        const query = `
            SELECT
                ps.device_id,
                ps.device_name,
                ps.is_online,
                ps.switch_on,
                ps.response_time_ms,
                ps.power_consumption_w,
                ps.power_input_w,
                ps.voltage_v,
                ps.ecoflow_charge_percent,
                ps.temperature_c,
                ps.humidity_percent,
                ps.error_message,
                ps.timestamp,
                ps.marstek_soc_percent,
                ps.marstek_charge_w,
                ps.marstek_discharge_w,
                ps.marstek_load_w,
                ps.marstek_pv_w,
                ps.marstek_grid_w,
                ps.marstek_report_time
            FROM power_status ps
            INNER JOIN (
                SELECT device_id, MAX(timestamp) AS max_ts
                FROM power_status
                GROUP BY device_id
            ) latest ON ps.device_id = latest.device_id AND ps.timestamp = latest.max_ts
            ORDER BY ps.device_name
        `;

        const [rows] = await pool.execute(query);
        return rows;
    } catch (error) {
        console.error('Ошибка получения текущего статуса:', error.message);
        throw error;
    }
}

async function upsertFcmToken(token, platform = 'android') {
    const pool = getPool();
    const query = `
        INSERT INTO fcm_tokens (token, platform, created_at, last_seen_at)
        VALUES (?, ?, NOW(), NOW())
        ON DUPLICATE KEY UPDATE platform = VALUES(platform), last_seen_at = NOW()
    `;
    await pool.execute(query, [token, platform]);
}

async function removeFcmToken(token) {
    const pool = getPool();
    await pool.execute('DELETE FROM fcm_tokens WHERE token = ?', [token]);
}

async function getAllFcmTokens() {
    const pool = getPool();
    const [rows] = await pool.execute('SELECT token FROM fcm_tokens ORDER BY last_seen_at DESC');
    return rows.map((row) => row.token);
}

/**
 * Debounced grid state with internet outage detection.
 * 
 * @param {'present'|'absent'|'unknown'} rawState - Current grid state from determineGridState
 * @returns {Promise<{ 
 *   changed: boolean, 
 *   confirmedPresent: boolean|null, 
 *   shouldNotify: boolean,
 *   isUnknown: boolean,
 *   lastConfirmedPresent: boolean|null,
 *   shouldPingSvitlobot: boolean
 * }>}
 */
async function processGridState(rawState) {
    // Ensure migration is complete before processing
    await ensureGridStateMigration();
    
    const pool = getPool();
    const [rows] = await pool.execute('SELECT * FROM grid_state WHERE id = 1');
    let state = rows[0];

    if (!state) {
        await pool.execute(
            'INSERT INTO grid_state (id, confirmed_present, last_confirmed_present, pending_present, pending_streak, pending_off_minutes, pending_on_minutes, unknown_since) VALUES (1, NULL, NULL, NULL, 0, 0, 0, NULL)'
        );
        return { 
            changed: false, 
            confirmedPresent: null, 
            shouldNotify: false,
            isUnknown: rawState === 'unknown',
            lastConfirmedPresent: null,
            shouldPingSvitlobot: false
        };
    }

    let confirmedPresent = state.confirmed_present;
    let lastConfirmedPresent = state.last_confirmed_present;
    let pendingOffMinutes = state.pending_off_minutes || 0;
    let pendingOnMinutes = state.pending_on_minutes || 0;
    let unknownSince = state.unknown_since;
    let shouldNotify = false;
    let changed = false;

    // Handle UNKNOWN state (internet outage suspected)
    if (rawState === 'unknown') {
        // Start tracking unknown duration if not already tracking
        if (!unknownSince) {
            unknownSince = new Date();
        }
        
        // Don't change confirmed state, don't notify
        // Keep last confirmed state for widget
        // Reset pending counters
        await pool.execute(
            `UPDATE grid_state
             SET unknown_since = ?, pending_off_minutes = 0, pending_on_minutes = 0, updated_at = NOW()
             WHERE id = 1`,
            [unknownSince]
        );
        
        // Check if unknown duration exceeds threshold (30 minutes default)
        const unknownThresholdMinutes = parseInt(process.env.UNKNOWN_THRESHOLD_MINUTES || '30', 10);
        const unknownDurationMinutes = (new Date() - new Date(unknownSince)) / (60 * 1000);
        const shouldPingSvitlobot = lastConfirmedPresent === 1 && unknownDurationMinutes < unknownThresholdMinutes;
        
        return {
            changed: false,
            confirmedPresent: confirmedPresent === null ? null : confirmedPresent === 1,
            shouldNotify: false,
            isUnknown: true,
            lastConfirmedPresent: lastConfirmedPresent === null ? null : lastConfirmedPresent === 1,
            shouldPingSvitlobot
        };
    }

    // Clear unknown state when devices come back online
    unknownSince = null;

    // Handle PRESENT state
    if (rawState === 'present') {
        pendingOffMinutes = 0;
        
        // If confirmed state is NULL (initial state), confirm immediately
        if (confirmedPresent === null) {
            confirmedPresent = 1;
            lastConfirmedPresent = 1;
            changed = true;
            
            await pool.execute(
                `UPDATE grid_state
                 SET confirmed_present = 1, last_confirmed_present = 1, pending_off_minutes = 0, pending_on_minutes = 0, unknown_since = NULL, updated_at = NOW()
                 WHERE id = 1`
            );
            
            return {
                changed,
                confirmedPresent: true,
                shouldNotify: false, // No notification on initial state
                isUnknown: false,
                lastConfirmedPresent: true,
                shouldPingSvitlobot: true
            };
        }
        
        // If confirmed state is ABSENT (0), require 2-minute debounce before confirming PRESENT
        if (confirmedPresent === 0) {
            pendingOnMinutes += 1;
            
            // Only confirm PRESENT after 2 consecutive minutes
            if (pendingOnMinutes >= 2) {
                confirmedPresent = 1;
                lastConfirmedPresent = 1;
                shouldNotify = true;
                changed = true;
                
                await pool.execute(
                    `UPDATE grid_state
                     SET confirmed_present = 1, last_confirmed_present = 1, pending_off_minutes = 0, pending_on_minutes = 0, unknown_since = NULL, updated_at = NOW()
                     WHERE id = 1`
                );
                
                return {
                    changed,
                    confirmedPresent: true,
                    shouldNotify,
                    isUnknown: false,
                    lastConfirmedPresent: true,
                    shouldPingSvitlobot: true
                };
            } else {
                // Still pending, don't confirm yet
                await pool.execute(
                    `UPDATE grid_state
                     SET pending_off_minutes = 0, pending_on_minutes = ?, unknown_since = NULL, updated_at = NOW()
                     WHERE id = 1`,
                    [pendingOnMinutes]
                );
                
                return {
                    changed: false,
                    confirmedPresent: false, // Still confirmed as absent
                    shouldNotify: false,
                    isUnknown: false,
                    lastConfirmedPresent: false,
                    shouldPingSvitlobot: false // Don't ping 'on' while pending
                };
            }
        }
        
        // If already confirmed PRESENT, keep it
        pendingOnMinutes = 0;
        
        await pool.execute(
            `UPDATE grid_state
             SET confirmed_present = 1, last_confirmed_present = 1, pending_off_minutes = 0, pending_on_minutes = 0, unknown_since = NULL, updated_at = NOW()
             WHERE id = 1`
        );
        
        return {
            changed: false,
            confirmedPresent: true,
            shouldNotify: false,
            isUnknown: false,
            lastConfirmedPresent: true,
            shouldPingSvitlobot: true
        };
    }

    // Handle ABSENT state (requires 2-minute debounce)
    if (rawState === 'absent') {
        pendingOffMinutes += 1;
        pendingOnMinutes = 0;
        
        // Only confirm ABSENT after 2 consecutive minutes
        if (pendingOffMinutes >= 2 && confirmedPresent !== 0) {
            confirmedPresent = 0;
            lastConfirmedPresent = 0;
            shouldNotify = state.confirmed_present !== 0 && state.confirmed_present !== null;
            changed = true;
        }
        
        await pool.execute(
            `UPDATE grid_state
             SET confirmed_present = ?, last_confirmed_present = ?, pending_off_minutes = ?, pending_on_minutes = 0, unknown_since = NULL, updated_at = NOW()
             WHERE id = 1`,
            [confirmedPresent, lastConfirmedPresent, pendingOffMinutes]
        );
        
        return {
            changed,
            confirmedPresent: confirmedPresent === null ? null : confirmedPresent === 1,
            shouldNotify,
            isUnknown: false,
            lastConfirmedPresent: lastConfirmedPresent === null ? null : lastConfirmedPresent === 1,
            shouldPingSvitlobot: pendingOffMinutes >= 2
        };
    }

    // Should never reach here
    return {
        changed: false,
        confirmedPresent: confirmedPresent === null ? null : confirmedPresent === 1,
        shouldNotify: false,
        isUnknown: false,
        lastConfirmedPresent: lastConfirmedPresent === null ? null : lastConfirmedPresent === 1,
        shouldPingSvitlobot: false
    };
}

const CHARGE_PUSH_THRESHOLD_PERCENT = 1;

/**
 * @returns {Promise<{ confirmedPresent: boolean|null, lastPushedChargePercent: number|null }>}
 */
async function getGridPushState() {
    const pool = getPool();
    const [rows] = await pool.execute(
        'SELECT confirmed_present, last_pushed_charge_percent FROM grid_state WHERE id = 1'
    );
    const state = rows[0];
    if (!state) {
        return { confirmedPresent: null, lastPushedChargePercent: null };
    }
    return {
        confirmedPresent: state.confirmed_present === null
            ? null
            : state.confirmed_present === 1,
        lastPushedChargePercent: state.last_pushed_charge_percent != null
            ? Number(state.last_pushed_charge_percent)
            : null,
    };
}

/**
 * @param {number|null|undefined} chargePercent
 * @returns {Promise<{ shouldPush: boolean }>}
 */
async function evaluateChargePush(chargePercent) {
    if (chargePercent === null || chargePercent === undefined || Number.isNaN(Number(chargePercent))) {
        return { shouldPush: false };
    }

    const rounded = Math.round(Number(chargePercent));
    const { confirmedPresent, lastPushedChargePercent } = await getGridPushState();

    if (confirmedPresent === null) {
        return { shouldPush: false };
    }

    if (lastPushedChargePercent === null) {
        await recordWidgetPush(confirmedPresent, rounded);
        return { shouldPush: false };
    }

    if (Math.abs(rounded - lastPushedChargePercent) >= CHARGE_PUSH_THRESHOLD_PERCENT) {
        return { shouldPush: true };
    }

    return { shouldPush: false };
}

/**
 * @param {boolean|null} gridPresent
 * @param {number|null|undefined} chargePercent
 */
async function recordWidgetPush(gridPresent, chargePercent) {
    const pool = getPool();
    const gridBit = gridPresent === null || gridPresent === undefined ? null : (gridPresent ? 1 : 0);
    const charge = chargePercent != null && !Number.isNaN(Number(chargePercent))
        ? Math.round(Number(chargePercent))
        : null;

    await pool.execute(
        `UPDATE grid_state
         SET last_pushed_charge_percent = ?, last_pushed_grid_present = ?
         WHERE id = 1`,
        [charge, gridBit]
    );
}

/**
 * Latest snapshot for widget API.
 * @param {string} socketDeviceId
 * @param {string} ecoflowDeviceId - legacy device ID, will also match ecoflow* pattern
 * @param {(isOnline: boolean, voltageV: number|null) => boolean|null} computeGridPresent
 */
// Облако EcoFlow отдаёт последние известные значения, даже когда станция не на связи.
// «Неизменные значения» сами по себе не признак: при 100% и сети станция часами не шлёт
// обновлений (плато по 3–8 ч — норма). Противоречие же однозначное: света нет, а станция
// «заряжается» (вход > 20 Вт) и значения не меняются ≥ 15 мин.
const ECOFLOW_STALE_MS = 15 * 60 * 1000;
const ECOFLOW_CHARGING_W = 20;

/**
 * Когда значения EcoFlow-станции последний раз менялись (за последние 24 ч).
 * null — не менялись все 24 ч (или нет данных).
 */
async function getEcoflowDataChangedAt(row) {
    if (!row) return null;
    const pool = getPool();
    // Первая запись после последней отличающейся = момент, когда появились текущие значения.
    // Всё считаем в SQL, чтобы не гонять даты через часовые пояса драйвера.
    const [rows] = await pool.execute(
        `SELECT MIN(p.timestamp) AS changed_at
           FROM power_status p
          WHERE p.device_id = ?
            AND p.timestamp > (
                SELECT MAX(q.timestamp)
                  FROM power_status q
                 WHERE q.device_id = ?
                   AND q.timestamp > NOW() - INTERVAL 24 HOUR
                   AND NOT (q.ecoflow_charge_percent <=> ?
                            AND q.power_consumption_w <=> ?
                            AND q.power_input_w <=> ?
                            AND q.voltage_v <=> ?)
            )`,
        [row.device_id, row.device_id, row.ecoflow_charge_percent, row.power_consumption_w, row.power_input_w, row.voltage_v]
    );
    return rows[0] && rows[0].changed_at ? new Date(rows[0].changed_at) : null;
}

async function describeEcoflowStation(row, gridPresent) {
    if (!row) return null;
    let changedAt = null;
    try {
        changedAt = await getEcoflowDataChangedAt(row);
    } catch (e) {
        console.warn('getEcoflowDataChangedAt:', e.message);
    }
    const online = row.is_online === 1;
    const changedMs = changedAt ? changedAt.getTime() : null;
    const inputW = row.power_input_w != null ? Number(row.power_input_w) : 0;
    const unchangedLong = changedMs == null || Date.now() - changedMs > ECOFLOW_STALE_MS;
    const stale = !online || (gridPresent === false && inputW > ECOFLOW_CHARGING_W && unchangedLong);
    return {
        deviceId: row.device_id,
        deviceName: row.device_name,
        chargePercent: row.ecoflow_charge_percent != null ? Number(row.ecoflow_charge_percent) : null,
        online,
        dataChangedAt: changedAt ? changedAt.toISOString() : null,
        stale,
    };
}

async function getLatestWidgetSnapshot(socketDeviceId, ecoflowDeviceId, computeGridPresent) {
    const rows = await getCurrentStatus();
    const socketRow = rows.find((row) => row.device_id === socketDeviceId);
    
    // Find any EcoFlow device (legacy 'ecoflow' or new 'ecoflow2', 'ecoflow3', etc.)
    // Prefer the primary station; fall back to any other ecoflow* device
    const ecoflowRow = rows.find((row) => row.device_id === ecoflowDeviceId)
        || rows.find((row) => typeof row.device_id === 'string' && row.device_id.startsWith('ecoflow'));

    const gridPresent = socketRow
        ? computeGridPresent(socketRow.is_online === 1, socketRow.voltage_v != null ? Number(socketRow.voltage_v) : null)
        : null;

    const chargePercent = ecoflowRow && ecoflowRow.ecoflow_charge_percent != null
        ? Number(ecoflowRow.ecoflow_charge_percent)
        : null;

    const latestTimestamp = rows.reduce((latest, row) => {
        const ts = new Date(row.timestamp).getTime();
        return ts > latest ? ts : latest;
    }, 0);

    const ecoflowRows = rows
        .filter((row) => typeof row.device_id === 'string' && row.device_id.startsWith('ecoflow'))
        .sort((a, b) => String(a.device_id).localeCompare(String(b.device_id)));
    const stations = (await Promise.all(ecoflowRows.map((row) => describeEcoflowStation(row, gridPresent)))).filter(Boolean);
    const primary = ecoflowRow ? stations.find((s) => s.deviceId === ecoflowRow.device_id) : null;

    return {
        gridPresent,
        // Старое поле оставлено как было (последнее известное значение) — для старых версий приложения.
        chargePercent,
        // Новое: актуален ли заряд основной станции.
        chargeStale: primary ? primary.stale : null,
        chargeOnline: primary ? primary.online : null,
        chargeChangedAt: primary ? primary.dataChangedAt : null,
        stations,
        updatedAt: latestTimestamp ? new Date(latestTimestamp).toISOString() : new Date().toISOString(),
    };
}

/**
 * Проверяет подключение к базе данных
 */
async function testConnection() {
    try {
        const pool = getPool();
        const [rows] = await pool.execute('SELECT 1 as test');
        return rows[0].test === 1;
    } catch (error) {
        console.error('Ошибка подключения к MySQL:', error.message);
        return false;
    }
}

module.exports = {
    getPool,
    closePool,
    ensureGridStateMigration,
    ensureSchemaMigrationsTable,
    ensureMarstek2HistoryMigration,
    runStartupMigrations,
    MARSTEK2_HISTORY_CUTOVER_UTC,
    MARSTEK2_HISTORY_MIGRATION_ID,
    savePowerStatus,
    getStats,
    getDailyDetails,
    getDailyChart,
    getOverallStats,
    getDailyPowerConsumption,
    getDailyPowerDetails,
    getHourlyData,
    getTenMinuteData,
    getMinuteData,
    getCurrentStatus,
    upsertFcmToken,
    removeFcmToken,
    getAllFcmTokens,
    processGridState,
    evaluateChargePush,
    recordWidgetPush,
    getLatestWidgetSnapshot,
    testConnection
};
