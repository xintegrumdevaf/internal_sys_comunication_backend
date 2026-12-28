-- Índices para acelerar listados, conteos y filtros por rango de fechas en conversaciones
CREATE INDEX IF NOT EXISTS idx_conversation_status_last_activity
  ON conversation (status, last_activity_at DESC);

CREATE INDEX IF NOT EXISTS idx_conversation_last_activity
  ON conversation (last_activity_at DESC);
