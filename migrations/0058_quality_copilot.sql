-- 0058_quality_copilot.sql
-- Sesiones y mensajes del Copiloto de Investigación de Calidad

CREATE TABLE IF NOT EXISTS quality_copilot_session (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id UUID NOT NULL REFERENCES agent(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quality_copilot_session_agent
  ON quality_copilot_session (agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS quality_copilot_message (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES quality_copilot_session(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  findings_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_quality_copilot_message_session
  ON quality_copilot_message (session_id, created_at ASC);
