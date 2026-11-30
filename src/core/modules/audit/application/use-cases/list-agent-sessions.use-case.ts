import type { Agent } from "../../../departments/domain/agent.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type {
  AgentSessionRepositoryPort,
  AgentSessionStats,
  ListAgentSessionsFilter,
} from "../../../auth/application/ports/agent-session.repository.port";
import type { SessionLogoutReason } from "../../../auth/domain/agent-session.entity";
import { resolveAuditDepartmentScope } from "../audit-auth";

export interface AgentSessionDto {
  id: string;
  agent: {
    id: string;
    name: string;
    email: string | null;
    role: string | null;
  };
  department: {
    id: string;
    name: string;
  } | null;
  status: "active" | "closed";
  loggedInAt: string;
  lastActivityAt: string;
  loggedOutAt: string | null;
  logoutReason: SessionLogoutReason | null;
  durationSeconds: number;
  ipAddress: string | null;
  userAgent: string | null;
}

export class ListAgentSessionsUseCase {
  constructor(
    private readonly sessionRepo: AgentSessionRepositoryPort,
    private readonly agentRepo: AgentRepositoryPort,
  ) {}

  async execute(input: {
    currentAgent: Agent;
    filter: ListAgentSessionsFilter;
  }): Promise<{
    sessions: AgentSessionDto[];
    stats: AgentSessionStats;
    nextCursor: string | null;
  }> {
    const departmentScope = await resolveAuditDepartmentScope(
      input.currentAgent,
      this.agentRepo,
      input.filter.departmentId,
    );

    const scopedFilter: ListAgentSessionsFilter = {
      ...input.filter,
      departmentId:
        departmentScope && departmentScope.length === 1 ? departmentScope[0] : undefined,
      departmentIds:
        departmentScope && departmentScope.length > 1 ? departmentScope : undefined,
    };

    const [{ sessions, nextCursor }, stats] = await Promise.all([
      this.sessionRepo.list(scopedFilter),
      this.sessionRepo.getStats({
        agentId: scopedFilter.agentId,
        departmentId: scopedFilter.departmentId,
        departmentIds: scopedFilter.departmentIds,
        from: scopedFilter.from,
        to: scopedFilter.to,
        search: scopedFilter.search,
      }),
    ]);

    return {
      sessions: sessions.map((s) => ({
        id: s.id,
        agent: {
          id: s.agentId,
          name: s.agentName ?? "Agente",
          email: s.agentEmail ?? null,
          role: s.agentRole ?? null,
        },
        department: s.departmentId
          ? { id: s.departmentId, name: s.departmentName ?? "Departamento" }
          : null,
        status: s.loggedOutAt ? "closed" : "active",
        loggedInAt: s.loggedInAt.toISOString(),
        lastActivityAt: s.lastActivityAt.toISOString(),
        loggedOutAt: s.loggedOutAt ? s.loggedOutAt.toISOString() : null,
        logoutReason: s.logoutReason,
        durationSeconds: s.durationSeconds ?? 0,
        ipAddress: s.ipAddress,
        userAgent: s.userAgent,
      })),
      stats,
      nextCursor,
    };
  }
}
