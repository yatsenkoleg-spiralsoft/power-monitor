-- v2 общего списка (1.3.35): порядок пунктов и флаг «Уведомления списка» у FCM-токенов.
-- Код добавляет колонки сам при первом запросе; миграция — для ручного запуска/документации.

ALTER TABLE family_todos ADD COLUMN position BIGINT NOT NULL DEFAULT 0 COMMENT 'порядок в списке (меньше = выше), общий для семьи';
ALTER TABLE fcm_tokens ADD COLUMN todo_notify TINYINT(1) NULL DEFAULT NULL COMMENT 'NULL = не передавалось (включено по умолчанию), 0 = выключено';
