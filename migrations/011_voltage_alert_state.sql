-- Состояние Telegram-алерта по напряжению на «ввод» (voltageAlert.js).
-- Код создаёт таблицу сам (CREATE TABLE IF NOT EXISTS) при первом опросе;
-- миграция — для ручного запуска/документации.

CREATE TABLE IF NOT EXISTS voltage_alert_state (
    state_key VARCHAR(32) PRIMARY KEY COMMENT 'например voltage_vvod',
    state_json TEXT NOT NULL COMMENT 'phase, message_id, min/max, cooldown, timestamps (ms)',
    updated_at DATETIME NOT NULL COMMENT 'UTC'
);
