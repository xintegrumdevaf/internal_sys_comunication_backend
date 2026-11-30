-- Migración 0054: Umbral dinámico de espera con IA configurable por departamento
-- NULL hereda el valor global del sistema (system_settings.aiWaitingRescueMinutes).

ALTER TABLE department
  ADD COLUMN IF NOT EXISTS ai_waiting_rescue_minutes INTEGER DEFAULT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_department_ai_waiting_rescue_minutes'
  ) THEN
    ALTER TABLE department
      ADD CONSTRAINT chk_department_ai_waiting_rescue_minutes
      CHECK (
        ai_waiting_rescue_minutes IS NULL
        OR (ai_waiting_rescue_minutes >= 1 AND ai_waiting_rescue_minutes <= 1440)
      );
  END IF;
END $$;
