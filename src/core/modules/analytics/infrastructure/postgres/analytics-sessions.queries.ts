import type { Pool } from "pg";
import type {
  AgentSessionAgentSummaryDto,
  AgentSessionMetricItemDto,
  AgentSessionsAnalyticsDto,
} from "../../domain/analytics.types";
import type { AnalyticsFilter } from "../../application/ports/analytics.repository.port";

type SessionRow = {
  session_id: string;
  agent_id: string;
  agent_name: string;
  agent_email: string;
  role: "agent" | "manager" | "admin";
  primary_department_id: string | null;
  primary_department_name: string | null;
  logged_in_at: Date;
  last_activity_at: Date;
  logged_out_at: Date | null;
  duration_seconds: number;
  availability_status: "available" | "paused" | "offline";
  auto_assign_enabled_now: boolean;
  activated_auto_assign_in_session: boolean;
  logout_reason: string | null;
};

/**
 * Consulta historial de sesiones de agentes en el período [from, to],
 * incluyendo estado de conexión, activación de auto-asignación y cierres por inactividad.
 */
export async function queryAgentSessions(
  pool: Pool,
  filter: AnalyticsFilter & { agentId?: string },
): Promise<AgentSessionsAnalyticsDto> {
  const scopedDept =
    filter.departmentIds && filter.departmentIds.length > 0 ? filter.departmentIds : null;

  const { rows } = await pool.query<SessionRow>(
    `
    SELECT
      s.id AS session_id,
      a.id AS agent_id,
      a.name AS agent_name,
      a.email AS agent_email,
      a.role,
      a.primary_department_id,
      d.name AS primary_department_name,
      s.logged_in_at,
      s.last_activity_at,
      s.logged_out_at,
      GREATEST(
        0,
        COALESCE(
          s.duration_seconds,
          EXTRACT(EPOCH FROM (COALESCE(s.logged_out_at, NOW()) - s.logged_in_at))::int
        )
      )::int AS duration_seconds,
      COALESCE(a.availability_status, 'offline') AS availability_status,
      COALESCE(a.auto_assign_enabled, false) AS auto_assign_enabled_now,
      (
        (s.logged_out_at IS NULL AND COALESCE(a.auto_assign_enabled, false) = true)
        OR EXISTS (
          SELECT 1
          FROM audit_event ae
          WHERE ae.actor_id = s.agent_id
            AND ae.action = 'AGENT_SHIFT_STARTED'
            AND ae.occurred_at >= s.logged_in_at
            AND ae.occurred_at <= COALESCE(s.logged_out_at, NOW())
        )
      ) AS activated_auto_assign_in_session,
      s.logout_reason
    FROM agent_session s
    JOIN agent a ON a.id = s.agent_id
    LEFT JOIN department d ON d.id = a.primary_department_id
    WHERE s.logged_in_at <= $2
      AND COALESCE(s.logged_out_at, NOW()) >= $1
      AND ($3::uuid[] IS NULL OR a.primary_department_id = ANY($3::uuid[]))
      AND ($4::uuid IS NULL OR a.id = $4::uuid)
    ORDER BY s.logged_in_at DESC
    `,
    [filter.from, filter.to, scopedDept, filter.agentId ?? null],
  );

  const sessions: AgentSessionMetricItemDto[] = rows.map((row) => {
    const isConnected = row.logged_out_at === null;
    const closedByInactivity = row.logout_reason === "inactivity_timeout";
    return {
      sessionId: row.session_id,
      agentId: row.agent_id,
      agentName: row.agent_name,
      agentEmail: row.agent_email,
      role: row.role,
      primaryDepartmentId: row.primary_department_id,
      primaryDepartmentName: row.primary_department_name,
      loggedInAt: row.logged_in_at.toISOString(),
      lastActivityAt: row.last_activity_at.toISOString(),
      loggedOutAt: row.logged_out_at ? row.logged_out_at.toISOString() : null,
      durationSeconds: Number(row.duration_seconds) || 0,
      isConnected,
      availabilityStatus: row.availability_status,
      autoAssignEnabledNow: row.auto_assign_enabled_now,
      activatedAutoAssignInSession: row.activated_auto_assign_in_session,
      logoutReason: row.logout_reason,
      closedByInactivity,
    };
  });

  const agentMap = new Map<string, AgentSessionAgentSummaryDto>();
  for (const s of sessions) {
    const existing = agentMap.get(s.agentId);
    if (!existing) {
      agentMap.set(s.agentId, {
        agentId: s.agentId,
        agentName: s.agentName,
        agentEmail: s.agentEmail,
        role: s.role,
        primaryDepartmentId: s.primaryDepartmentId,
        primaryDepartmentName: s.primaryDepartmentName,
        sessionsCount: 1,
        firstLoginAt: s.loggedInAt,
        lastActivityAt: s.lastActivityAt,
        totalDurationSeconds: s.durationSeconds,
        isConnectedNow: s.isConnected,
        availabilityStatus: s.availabilityStatus,
        autoAssignEnabledNow: s.autoAssignEnabledNow,
        autoAssignActivationsCount: s.activatedAutoAssignInSession ? 1 : 0,
        inactivityClosuresCount: s.closedByInactivity ? 1 : 0,
      });
    } else {
      existing.sessionsCount += 1;
      if (s.loggedInAt < existing.firstLoginAt) existing.firstLoginAt = s.loggedInAt;
      if (s.lastActivityAt > existing.lastActivityAt) existing.lastActivityAt = s.lastActivityAt;
      existing.totalDurationSeconds += s.durationSeconds;
      if (s.isConnected) existing.isConnectedNow = true;
      if (s.activatedAutoAssignInSession) existing.autoAssignActivationsCount += 1;
      if (s.closedByInactivity) existing.inactivityClosuresCount += 1;
    }
  }

  const byAgent = Array.from(agentMap.values()).sort(
    (a, b) => b.totalDurationSeconds - a.totalDurationSeconds,
  );

  const connectedNow = byAgent.filter((a) => a.isConnectedNow).length;
  const autoAssignActiveNow = byAgent.filter((a) => a.autoAssignEnabledNow).length;
  const inactivityClosures = sessions.filter((s) => s.closedByInactivity).length;
  const totalDurationSeconds = sessions.reduce((acc, s) => acc + s.durationSeconds, 0);

  return {
    summary: {
      totalSessions: sessions.length,
      uniqueAgents: byAgent.length,
      connectedNow,
      autoAssignActiveNow,
      inactivityClosures,
      totalDurationSeconds,
    },
    byAgent,
    sessions,
  };
}
