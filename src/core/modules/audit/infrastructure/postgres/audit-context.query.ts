import type { Pool } from "pg";
import type {
  AuditContextLookupInput,
  AuditContextLookupResult,
} from "../../application/ports/audit.repository.port";

export async function queryAuditContext(
  pool: Pool,
  input: AuditContextLookupInput,
): Promise<AuditContextLookupResult> {
  const result: AuditContextLookupResult = {
    agents: {},
    departments: {},
    cases: {},
    conversations: {},
  };

  const tasks: Array<Promise<void>> = [];

  if (input.agentIds.length > 0) {
    tasks.push(
      pool
        .query<{ id: string; name: string; email: string | null }>(
          `SELECT id, name, email FROM agent WHERE id = ANY($1::uuid[])`,
          [input.agentIds],
        )
        .then(({ rows }) => {
          for (const r of rows) {
            result.agents[r.id] = { name: r.name, email: r.email };
          }
        }),
    );
  }

  if (input.departmentIds.length > 0) {
    tasks.push(
      pool
        .query<{ id: string; name: string }>(
          `SELECT id, name FROM department WHERE id = ANY($1::uuid[])`,
          [input.departmentIds],
        )
        .then(({ rows }) => {
          for (const r of rows) {
            result.departments[r.id] = { name: r.name };
          }
        }),
    );
  }

  if (input.caseIds.length > 0) {
    tasks.push(
      pool
        .query<{
          id: string;
          workflow_type: string;
          status: string;
          department_id: string | null;
          department_name: string | null;
          conversation_id: string;
          customer_name: string | null;
          customer_phone: string | null;
        }>(
          `SELECT c.id, c.workflow_type, c.status, c.department_id, d.name AS department_name,
                  c.conversation_id,
                  COALESCE(cust.full_name, conv.wa_profile_name) AS customer_name,
                  conv.wa_phone AS customer_phone
           FROM "case" c
           LEFT JOIN department d ON d.id = c.department_id
           LEFT JOIN conversation conv ON conv.id = c.conversation_id
           LEFT JOIN customer cust ON conv.customer_id = cust.id
             OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)
           WHERE c.id = ANY($1::uuid[])`,
          [input.caseIds],
        )
        .then(({ rows }) => {
          for (const r of rows) {
            result.cases[r.id] = {
              workflowType: r.workflow_type,
              status: r.status,
              departmentId: r.department_id,
              departmentName: r.department_name,
              customerName: r.customer_name,
              customerPhone: r.customer_phone,
              conversationId: r.conversation_id,
            };
          }
        }),
    );
  }

  if (input.conversationIds.length > 0) {
    tasks.push(
      pool
        .query<{
          id: string;
          customer_name: string | null;
          customer_phone: string | null;
        }>(
          `SELECT conv.id,
                  COALESCE(cust.full_name, conv.wa_profile_name) AS customer_name,
                  conv.wa_phone AS customer_phone
           FROM conversation conv
           LEFT JOIN customer cust ON conv.customer_id = cust.id
             OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)
           WHERE conv.id = ANY($1::uuid[])`,
          [input.conversationIds],
        )
        .then(({ rows }) => {
          for (const r of rows) {
            result.conversations[r.id] = {
              customerName: r.customer_name,
              customerPhone: r.customer_phone,
            };
          }
        }),
    );
  }

  await Promise.all(tasks);
  return result;
}
