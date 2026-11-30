-- Migración 0055: Historial real de sesiones de agentes y separación de presencia vs auto-asignación

ALTER TABLE agent
  ADD COLUMN IF NOT EXISTS availability_status TEXT NOT NULL DEFAULT 'offline';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'chk_agent_availability_status'
  ) THEN
    ALTER TABLE agent
      ADD CONSTRAINT chk_agent_availability_status
      CHECK (availability_status IN ('available', 'paused', 'offline'));
  END IF;
END $$;

-- Sincronizar agentes que ya tenían auto_assign_enabled = true
UPDATE agent
SET availability_status = 'available'
WHERE auto_assign_enabled = true AND availability_status = 'offline';

CREATE TABLE IF NOT EXISTS agent_session (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  logged_in_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  logged_out_at TIMESTAMPTZ,
  logout_reason TEXT,
  duration_seconds INTEGER,
  ip_address TEXT,
  user_agent TEXT
);

CREATE INDEX IF NOT EXISTS idx_agent_session_agent_login
  ON agent_session (agent_id, logged_in_at DESC);

CREATE INDEX IF NOT EXISTS idx_agent_session_open
  ON agent_session (last_activity_at ASC)
  WHERE logged_out_at IS NULL;
