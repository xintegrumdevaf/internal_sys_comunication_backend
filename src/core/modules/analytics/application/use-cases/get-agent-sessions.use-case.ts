import type { Agent } from "../../../departments/domain/agent.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { AgentSessionsAnalyticsDto } from "../../domain/analytics.types";
import type { AnalyticsRepositoryPort } from "../ports/analytics.repository.port";
import { resolveAnalyticsDepartmentScope } from "../analytics-auth";

/**
 * Obtiene el control de asistencia y sesiones de agentes (ingresos, tiempo en el sistema,
 * estado de conexión, activación de auto-asignación y cierres por inactividad).
 */
export class GetAgentSessionsUseCase {
  constructor(
    private readonly deps: {
      analyticsRepo: AnalyticsRepositoryPort;
      agentRepo: AgentRepositoryPort;
    },
  ) {}

  async execute(input: {
    actor: Agent;
    from: Date;
    to: Date;
    departmentId?: string;
    agentId?: string;
  }): Promise<AgentSessionsAnalyticsDto> {
    const departmentIds = await resolveAnalyticsDepartmentScope(
      input.actor,
      this.deps.agentRepo,
      input.departmentId,
    );

    return this.deps.analyticsRepo.getAgentSessions({
      from: input.from,
      to: input.to,
      departmentIds,
      agentId: input.agentId,
    });
  }
}
