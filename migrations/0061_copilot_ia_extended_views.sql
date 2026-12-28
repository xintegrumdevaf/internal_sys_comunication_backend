-- 0061_copilot_ia_extended_views.sql
-- Vistas extendidas de solo lectura en ia.* para el Copiloto IA Operativo:
-- hallazgos detallados, notas de coaching, etiquetas de clientes y progreso/errores de quality_review.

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
  completed_at,
  messages_total,
  messages_analyzed,
  error_message,
  started_at
FROM public.quality_review;

CREATE OR REPLACE VIEW ia.quality_findings AS
SELECT
  id,
  review_id,
  message_id,
  severity,
  category,
  excerpt,
  rationale,
  created_at
FROM public.quality_finding;

CREATE OR REPLACE VIEW ia.quality_coaching_notes AS
SELECT
  id,
  review_id,
  author_agent_id,
  body,
  ack_status,
  acknowledged_at,
  created_at
FROM public.quality_coaching_note;

CREATE OR REPLACE VIEW ia.tags AS
SELECT
  id,
  name,
  description,
  color,
  active,
  created_at,
  updated_at
FROM public.tag;

CREATE OR REPLACE VIEW ia.customer_tags AS
SELECT
  customer_id,
  tag_id,
  created_at
FROM public.customer_tag;

GRANT SELECT ON ALL TABLES IN SCHEMA ia TO copiloto;
