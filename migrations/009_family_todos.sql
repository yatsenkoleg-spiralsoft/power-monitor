-- Общий семейный список дел / покупок (todos.js) для Android-приложения.
-- Код создаёт таблицу сам (CREATE TABLE IF NOT EXISTS) при первом запросе; миграция — для ручного запуска/документации.
-- status: active — в списке, archived — архив («сделано»), hidden — окончательно удалено из архива (строка остаётся).

CREATE TABLE IF NOT EXISTS family_todos (
    id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
    text VARCHAR(1000) NOT NULL,
    status ENUM('active','archived','hidden') NOT NULL DEFAULT 'active',
    created_at DATETIME(3) NOT NULL COMMENT 'UTC',
    updated_at DATETIME(3) NOT NULL COMMENT 'UTC',
    archived_at DATETIME(3) NULL COMMENT 'UTC: когда перенесён в архив',
    hidden_at DATETIME(3) NULL COMMENT 'UTC: когда окончательно удалён из архива (скрыт)',
    PRIMARY KEY (id),
    KEY idx_status_created (status, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
