-- Migración 0057: Limpia UUIDs huérfanos en agent.active_department_ids cuando
-- un departamento fue revocado del agente (ya no es primary_department_id ni
-- existe en agent_membership).

UPDATE agent a
SET active_department_ids = COALESCE(
  (
    SELECT array_agg(u.dept_id ORDER BY u.ord)
    FROM unnest(a.active_department_ids) WITH ORDINALITY AS u(dept_id, ord)
    WHERE u.dept_id = a.primary_department_id
       OR EXISTS (
         SELECT 1
         FROM agent_membership am
         WHERE am.agent_id = a.id
           AND am.department_id = u.dept_id
       )
  ),
  '{}'::uuid[]
)
WHERE a.active_department_ids IS NOT NULL;
