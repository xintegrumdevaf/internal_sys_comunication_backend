import type { Pool } from "pg";
import type { QualityCopilotRepositoryPort } from "../../application/ports/quality-copilot.repository.port";
import { validateCopilotSql } from "../../application/services/copilot-sql-validator";
import type {
  QualityCopilotCandidate,
  QualityCopilotFinding,
  QualityCopilotMessage,
  QualityCopilotSession,
} from "../../domain/quality-copilot.types";

export class QualityCopilotRepositoryPg implements QualityCopilotRepositoryPort {
  constructor(private readonly pool: Pool) {}

  async createSession(agentId: string, title: string): Promise<QualityCopilotSession> {
    const { rows } = await this.pool.query<{
      id: string;
      agent_id: string;
      title: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `INSERT INTO quality_copilot_session (agent_id, title)
       VALUES ($1::uuid, $2)
       RETURNING id, agent_id, title, created_at, updated_at`,
      [agentId, title.slice(0, 120)],
    );
    const r = rows[0]!;
    return {
      id: r.id,
      agentId: r.agent_id,
      title: r.title,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  }

  async findSessionById(sessionId: string, agentId: string): Promise<QualityCopilotSession | null> {
    const { rows } = await this.pool.query<{
      id: string;
      agent_id: string;
      title: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, agent_id, title, created_at, updated_at
       FROM quality_copilot_session
       WHERE id = $1::uuid AND agent_id = $2::uuid`,
      [sessionId, agentId],
    );
    const r = rows[0]!;
    if (!r) return null;
    return {
      id: r.id,
      agentId: r.agent_id,
      title: r.title,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    };
  }

  async listSessions(agentId: string, limit = 30): Promise<QualityCopilotSession[]> {
    const { rows } = await this.pool.query<{
      id: string;
      agent_id: string;
      title: string;
      created_at: Date;
      updated_at: Date;
    }>(
      `SELECT id, agent_id, title, created_at, updated_at
       FROM quality_copilot_session
       WHERE agent_id = $1::uuid
       ORDER BY updated_at DESC
       LIMIT $2`,
      [agentId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      agentId: r.agent_id,
      title: r.title,
      createdAt: r.created_at.toISOString(),
      updatedAt: r.updated_at.toISOString(),
    }));
  }

  async listMessages(sessionId: string): Promise<QualityCopilotMessage[]> {
    const { rows } = await this.pool.query<{
      id: string;
      session_id: string;
      role: "user" | "assistant";
      content: string;
      findings_json: QualityCopilotFinding[] | null;
      created_at: Date;
    }>(
      `SELECT id, session_id, role, content, findings_json, created_at
       FROM quality_copilot_message
       WHERE session_id = $1::uuid
       ORDER BY created_at ASC`,
      [sessionId],
    );
    return rows.map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      findings: r.findings_json ?? null,
      createdAt: r.created_at.toISOString(),
    }));
  }

  async addMessage(input: {
    sessionId: string;
    role: "user" | "assistant";
    content: string;
    findings?: QualityCopilotFinding[] | null;
  }): Promise<QualityCopilotMessage> {
    const { rows } = await this.pool.query<{
      id: string;
      session_id: string;
      role: "user" | "assistant";
      content: string;
      findings_json: QualityCopilotFinding[] | null;
      created_at: Date;
    }>(
      `INSERT INTO quality_copilot_message (session_id, role, content, findings_json)
       VALUES ($1::uuid, $2, $3, $4::jsonb)
       RETURNING id, session_id, role, content, findings_json, created_at`,
      [
        input.sessionId,
        input.role,
        input.content,
        input.findings ? JSON.stringify(input.findings) : null,
      ],
    );
    await this.pool.query(
      `UPDATE quality_copilot_session SET updated_at = now() WHERE id = $1::uuid`,
      [input.sessionId],
    );
    const r = rows[0]!;
    return {
      id: r.id,
      sessionId: r.session_id,
      role: r.role,
      content: r.content,
      findings: r.findings_json ?? null,
      createdAt: r.created_at.toISOString(),
    };
  }

  async searchCandidates(input: {
    keywords: string[];
    from?: string;
    to?: string;
    departmentId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ candidates: QualityCopilotCandidate[]; total: number }> {
    const whereClauses: string[] = [];
    const params: unknown[] = [];
    let idx = 1;

    if (input.from) {
      whereClauses.push(`conv.last_activity_at >= $${idx}::timestamptz`);
      params.push(input.from);
      idx++;
    }
    if (input.to) {
      whereClauses.push(`conv.last_activity_at <= $${idx}::timestamptz`);
      params.push(input.to);
      idx++;
    }
    if (input.departmentId) {
      whereClauses.push(
        `EXISTS (SELECT 1 FROM "case" c WHERE c.conversation_id = conv.id AND c.department_id = $${idx}::uuid)`,
      );
      params.push(input.departmentId);
      idx++;
    }
    if (input.keywords.length > 0) {
      const patterns = input.keywords.map((k) => `%${k}%`);
      whereClauses.push(
        `EXISTS (
          SELECT 1 FROM message m
          WHERE m.conversation_id = conv.id
            AND m.body ILIKE ANY($${idx}::text[])
        )`,
      );
      params.push(patterns);
      idx++;
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const countResult = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count FROM conversation conv ${whereSql}`,
      params,
    );
    const total = parseInt(countResult.rows[0]?.count ?? "0", 10);

    const limitVal = Math.min(150, Math.max(5, input.limit ?? 50));
    const offsetVal = Math.max(0, input.offset ?? 0);
    params.push(limitVal, offsetVal);

    const { rows } = await this.pool.query<{
      conversation_id: string;
      customer_name: string | null;
      wa_phone: string;
      department_name: string | null;
      last_activity_at: Date;
      messages_snippet: string | null;
    }>(
      `SELECT
         conv.id AS conversation_id,
         COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone) AS customer_name,
         conv.wa_phone,
         (
           SELECT d.name
           FROM "case" c
           JOIN department d ON d.id = c.department_id
           WHERE c.conversation_id = conv.id
           ORDER BY c.updated_at DESC
           LIMIT 1
         ) AS department_name,
         conv.last_activity_at,
         (
           SELECT string_agg('[' || m.author || '] ' || left(COALESCE(m.body, ''), 220), E'\n')
           FROM (
             SELECT author, body
             FROM message
             WHERE conversation_id = conv.id
             ORDER BY created_at DESC
             LIMIT 12
           ) m
         ) AS messages_snippet
       FROM conversation conv
       LEFT JOIN customer cust ON cust.id = conv.customer_id
       ${whereSql}
       ORDER BY conv.last_activity_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      params,
    );

    const candidates = rows.map((r) => ({
      conversationId: r.conversation_id,
      customerName: r.customer_name ?? r.wa_phone,
      waPhone: r.wa_phone,
      departmentName: r.department_name,
      lastActivityAt: r.last_activity_at.toISOString(),
      messagesSnippet: r.messages_snippet ?? "",
    }));

    return { candidates, total };
  }

  async executeReadOnlySql(
    rawSql: string,
  ): Promise<{ ok: true; rows: Record<string, unknown>[]; sql: string } | { ok: false; error: string }> {
    const validation = validateCopilotSql(rawSql);
    if (!validation.valid) {
      return { ok: false, error: validation.error };
    }

    const client = await this.pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = '10s'");
      await client.query("SET LOCAL ROLE copiloto");
      const result = await client.query<Record<string, unknown>>(validation.sql);
      await client.query("COMMIT");
      return { ok: true, rows: result.rows.slice(0, 50), sql: validation.sql };
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      client.release();
    }
  }

  async readConversationDetail(conversationId: string): Promise<QualityCopilotCandidate | null> {
    const { rows } = await this.pool.query<{
      conversation_id: string;
      customer_name: string | null;
      wa_phone: string;
      department_name: string | null;
      last_activity_at: Date;
      messages_snippet: string | null;
    }>(
      `SELECT
         conv.id AS conversation_id,
         COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone) AS customer_name,
         conv.wa_phone,
         (
           SELECT d.name
           FROM "case" c
           JOIN department d ON d.id = c.department_id
           WHERE c.conversation_id = conv.id
           ORDER BY c.updated_at DESC
           LIMIT 1
         ) AS department_name,
         conv.last_activity_at,
         (
           SELECT string_agg('[' || m.author || ' | ' || to_char(m.created_at, 'YYYY-MM-DD HH24:MI') || '] ' || COALESCE(m.body, ''), E'\n')
           FROM (
             SELECT author, body, created_at
             FROM message
             WHERE conversation_id = conv.id
             ORDER BY created_at ASC
             LIMIT 40
           ) m
         ) AS messages_snippet
       FROM conversation conv
       LEFT JOIN customer cust ON cust.id = conv.customer_id
       WHERE conv.id = $1::uuid`,
      [conversationId],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      conversationId: r.conversation_id,
      customerName: r.customer_name ?? r.wa_phone,
      waPhone: r.wa_phone,
      departmentName: r.department_name,
      lastActivityAt: r.last_activity_at.toISOString(),
      messagesSnippet: r.messages_snippet ?? "",
    };
  }
}
