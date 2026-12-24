-- 0059_copilot_ia_schema.sql
-- Schema de solo lectura (ia.*) para el Copiloto IA Operativo de GoTicket

CREATE SCHEMA IF NOT EXISTS ia;

-- Rol de solo lectura sin acceso a tablas sensibles de public
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'copiloto') THEN
    CREATE ROLE copiloto NOLOGIN;
  END IF;
END
$$;

CREATE OR REPLACE VIEW ia.departments AS
SELECT
  id,
  slug,
  name,
  active,
  visibility,
  max_concurrent_cases,
  ai_waiting_rescue_minutes,
  created_at
FROM public.department;

CREATE OR REPLACE VIEW ia.agents AS
SELECT
  id,
  name,
  role,
  primary_department_id,
  active,
  auto_assign_enabled,
  availability_status,
  created_at
FROM public.agent;

CREATE OR REPLACE VIEW ia.customers AS
SELECT
  id,
  full_name,
  wa_phone,
  created_at
FROM public.customer;

CREATE OR REPLACE VIEW ia.conversations AS
SELECT
  id,
  wa_phone,
  wa_profile_name,
  customer_id,
  active_case_id,
  status,
  unread_count,
  last_activity_at,
  created_at,
  updated_at
FROM public.conversation;

CREATE OR REPLACE VIEW ia.cases AS
SELECT
  id,
  conversation_id,
  department_id,
  assigned_agent_id,
  workflow_type,
  status,
  last_activity_at,
  expires_at,
  created_at,
  updated_at
FROM public."case";

CREATE OR REPLACE VIEW ia.escalations AS
SELECT
  id,
  case_id,
  department_id,
  assigned_agent_id,
  priority,
  reason,
  status,
  created_at,
  resolved_at
FROM public.escalation;

CREATE OR REPLACE VIEW ia.messages AS
SELECT
  id,
  conversation_id,
  case_id,
  direction,
  author,
  agent_id,
  type,
  body,
  caption,
  status,
  created_at
FROM public.message;

CREATE OR REPLACE VIEW ia.campaigns AS
SELECT
  id,
  name,
  status,
  template_name,
  total_recipients,
  sent_count,
  failed_count,
  created_at,
  started_at,
  completed_at
FROM public.campaign;

CREATE OR REPLACE VIEW ia.quality_reviews AS
SELECT
  id,
  conversation_id,
  case_id,
  agent_id,
  department_id,
  cordiality_score,
  status,
  trigger_kind,
  summary,
  efficiency_notes,
  created_at,
  completed_at
FROM public.quality_review;

GRANT USAGE ON SCHEMA ia TO copiloto;
GRANT SELECT ON ALL TABLES IN SCHEMA ia TO copiloto;
