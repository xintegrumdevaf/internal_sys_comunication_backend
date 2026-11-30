import type { Pool } from "pg";
import type { AgentRole } from "../../../departments/domain/agent.entity";
import type {
  AgentSessionRecord,
  SessionLogoutReason,
} from "../../domain/agent-session.entity";
import type {
  AgentSessionRepositoryPort,
  AgentSessionStats,
  CreateAgentSessionInput,
  ListAgentSessionsFilter,
} from "../../application/ports/agent-session.repository.port";

type SessionRow = {
  id: string;
  agent_id: string;
  agent_name?: string | null;
  agent_email?: string | null;
  agent_role?: AgentRole | null;
  department_id?: string | null;
  department_name?: string | null;
  token_hash: string;
  logged_in_at: Date;
  last_activity_at: Date;
  logged_out_at: Date | null;
  logout_reason: SessionLogoutReason | null;
  duration_seconds: number | null;
  ip_address: string | null;
  user_agent: string | null;
};

function mapRow(row: SessionRow): AgentSessionRecord {
  const durationSeconds =
    row.duration_seconds !== null && row.duration_seconds !== undefined
      ? Number(row.duration_seconds)
      : row.logged_out_at
        ? Math.max(0, Math.round((row.logged_out_at.getTime() - row.logged_in_at.getTime()) / 1000))
        : Math.max(0, Math.round((Date.now() - row.logged_in_at.getTime()) / 1000));

  return {
    id: row.id,
    agentId: row.agent_id,
    agentName: row.agent_name ?? null,
    agentEmail: row.agent_email ?? null,
    agentRole: row.agent_role ?? null,
    departmentId: row.department_id ?? null,
    departmentName: row.department_name ?? null,
    tokenHash: row.token_hash,
    loggedInAt: row.logged_in_at,
    lastActivityAt: row.last_activity_at,
    loggedOutAt: row.logged_out_at,
    logoutReason: row.logout_reason,
    durationSeconds,
    ipAddress: row.ip_address,
    userAgent: row.user_agent,
  };
}

export class AgentSessionRepositoryPg implements AgentSessionRepositoryPort {
  constructor(private readonly pool: Pool) {}

  async create(input: CreateAgentSessionInput): Promise<AgentSessionRecord> {
    const { rows } = await this.pool.query<SessionRow>(
      `INSERT INTO agent_session (agent_id, token_hash, ip_address, user_agent)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (token_hash) DO UPDATE SET
         last_activity_at = now(),
         logged_out_at = NULL,
         logout_reason = NULL
       RETURNING *`,
      [input.agentId, input.tokenHash, input.ipAddress ?? null, input.userAgent ?? null],
    );
    return mapRow(rows[0]!);
  }

  async findByTokenHash(tokenHash: string): Promise<AgentSessionRecord | null> {
    const { rows } = await this.pool.query<SessionRow>(
      `SELECT * FROM agent_session
       WHERE token_hash = $1
       LIMIT 1`,
      [tokenHash],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findOpenByTokenHash(tokenHash: string): Promise<AgentSessionRecord | null> {
    const { rows } = await this.pool.query<SessionRow>(
      `SELECT * FROM agent_session
       WHERE token_hash = $1 AND logged_out_at IS NULL
       LIMIT 1`,
      [tokenHash],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async touchActivity(tokenHash: string, now: Date = new Date()): Promise<void> {
    await this.pool.query(
      `UPDATE agent_session
       SET last_activity_at = $2
       WHERE token_hash = $1 AND logged_out_at IS NULL`,
      [tokenHash, now],
    );
  }

  async closeByTokenHash(
    tokenHash: string,
    reason: SessionLogoutReason,
    now: Date = new Date(),
  ): Promise<AgentSessionRecord | null> {
    const { rows } = await this.pool.query<SessionRow>(
      `UPDATE agent_session
       SET logged_out_at = $2,
           logout_reason = $3,
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM ($2::timestamptz - logged_in_at))::int)
       WHERE token_hash = $1 AND logged_out_at IS NULL
       RETURNING *`,
      [tokenHash, now, reason],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async closeOpenById(
    id: string,
    reason: SessionLogoutReason,
    now: Date = new Date(),
  ): Promise<AgentSessionRecord | null> {
    const { rows } = await this.pool.query<SessionRow>(
      `UPDATE agent_session
       SET logged_out_at = $2,
           logout_reason = $3,
           duration_seconds = GREATEST(0, EXTRACT(EPOCH FROM ($2::timestamptz - logged_in_at))::int)
       WHERE id = $1 AND logged_out_at IS NULL
       RETURNING *`,
      [id, now, reason],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async listExpiredOpenSessions(cutoff: Date, limit = 50): Promise<AgentSessionRecord[]> {
    const { rows } = await this.pool.query<SessionRow>(
      `SELECT s.*, ag.name AS agent_name, ag.email AS agent_email, ag.role AS agent_role,
              ag.primary_department_id AS department_id, d.name AS department_name
       FROM agent_session s
       JOIN agent ag ON ag.id = s.agent_id
       LEFT JOIN department d ON d.id = ag.primary_department_id
       WHERE s.logged_out_at IS NULL
         AND s.last_activity_at <= $1
       ORDER BY s.last_activity_at ASC
       LIMIT $2`,
      [cutoff, limit],
    );
    return rows.map(mapRow);
  }

  async countOpenSessionsByAgent(agentId: string): Promise<number> {
    const { rows } = await this.pool.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM agent_session
       WHERE agent_id = $1 AND logged_out_at IS NULL`,
      [agentId],
    );
    return Number(rows[0]?.count ?? 0);
  }

  async list(filter: ListAgentSessionsFilter): Promise<{
    sessions: AgentSessionRecord[];
    nextCursor: string | null;
  }> {
    const limit = Math.min(Math.max(filter.limit ?? 30, 1), 100);
    const { whereSql, values } = this.buildWhere(filter);

    values.push(limit + 1);
    const limitParam = values.length;

    const { rows } = await this.pool.query<SessionRow>(
      `SELECT s.*,
              ag.name AS agent_name,
              ag.email AS agent_email,
              ag.role AS agent_role,
              ag.primary_department_id AS department_id,
              d.name AS department_name
       FROM agent_session s
       JOIN agent ag ON ag.id = s.agent_id
       LEFT JOIN department d ON d.id = ag.primary_department_id
       ${whereSql}
       ORDER BY s.logged_in_at DESC
       LIMIT $${limitParam}`,
      values,
    );

    const hasMore = rows.length > limit;
    const slice = hasMore ? rows.slice(0, limit) : rows;
    const last = slice[slice.length - 1];
    return {
      sessions: slice.map(mapRow),
      nextCursor: hasMore && last ? last.logged_in_at.toISOString() : null,
    };
  }

  async getStats(
    filter: Omit<ListAgentSessionsFilter, "limit" | "cursor" | "status">,
  ): Promise<AgentSessionStats> {
    const { whereSql, values } = this.buildWhere(filter);
    const { rows } = await this.pool.query<{
      active_count: string;
      closed_count: string;
      inactivity_count: string;
      avg_duration: string | null;
    }>(
      `SELECT
         COUNT(*) FILTER (WHERE s.logged_out_at IS NULL)::text AS active_count,
         COUNT(*) FILTER (WHERE s.logged_out_at IS NOT NULL)::text AS closed_count,
         COUNT(*) FILTER (WHERE s.logout_reason = 'inactivity_timeout')::text AS inactivity_count,
         COALESCE(
           ROUND(AVG(
             COALESCE(s.duration_seconds, EXTRACT(EPOCH FROM (now() - s.logged_in_at)))
           ))::text,
           '0'
         ) AS avg_duration
       FROM agent_session s
       JOIN agent ag ON ag.id = s.agent_id
       ${whereSql}`,
      values,
    );

    const r = rows[0];
    return {
      activeCount: Number(r?.active_count ?? 0),
      closedCount: Number(r?.closed_count ?? 0),
      inactivityExpiredCount: Number(r?.inactivity_count ?? 0),
      avgDurationSeconds: Number(r?.avg_duration ?? 0),
    };
  }

  private buildWhere(filter: ListAgentSessionsFilter): { whereSql: string; values: unknown[] } {
    const clauses: string[] = [];
    const values: unknown[] = [];

    if (filter.agentId) {
      values.push(filter.agentId);
      clauses.push(`s.agent_id = $${values.length}`);
    }
    if (filter.departmentId) {
      values.push(filter.departmentId);
      clauses.push(`ag.primary_department_id = $${values.length}`);
    } else if (filter.departmentIds && filter.departmentIds.length > 0) {
      values.push(filter.departmentIds);
      clauses.push(`ag.primary_department_id = ANY($${values.length}::uuid[])`);
    }
    if (filter.status === "active") {
      clauses.push(`s.logged_out_at IS NULL`);
    } else if (filter.status === "closed") {
      clauses.push(`s.logged_out_at IS NOT NULL`);
    }
    if (filter.from) {
      values.push(filter.from);
      clauses.push(`s.logged_in_at >= $${values.length}`);
    }
    if (filter.to) {
      values.push(filter.to);
      clauses.push(`s.logged_in_at <= $${values.length}`);
    }
    if (filter.cursor) {
      values.push(new Date(filter.cursor));
      clauses.push(`s.logged_in_at < $${values.length}`);
    }
    if (filter.search) {
      values.push(`%${filter.search}%`);
      clauses.push(`(ag.name ILIKE $${values.length} OR ag.email ILIKE $${values.length})`);
    }

    return {
      whereSql: clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "",
      values,
    };
  }
}
