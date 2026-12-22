import type { Agent } from "../../../departments/domain/agent.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type {
  QualityReviewRepositoryPort,
  QualityScoreEvolutionDto,
  QualityScoreGranularity,
} from "../ports/quality-review.repository.port";
import { resolveQualityDepartmentScope } from "../quality-auth";

/**
 * Obtiene la evolución temporal del score de calidad por agente y su variación
 * frente al período anterior equivalente.
 */
export class GetQualityScoreEvolutionUseCase {
  constructor(
    private readonly deps: {
      qualityRepo: QualityReviewRepositoryPort;
      agentRepo: AgentRepositoryPort;
    },
  ) {}

  async execute(input: {
    actor: Agent;
    from: Date;
    to: Date;
    granularity: QualityScoreGranularity;
    departmentId?: string;
    agentId?: string;
  }): Promise<QualityScoreEvolutionDto> {
    const departmentIds = await resolveQualityDepartmentScope(
      input.actor,
      this.deps.agentRepo,
      input.departmentId,
    );

    if (!this.deps.qualityRepo.getScoreEvolution) {
      return {
        granularity: input.granularity,
        from: input.from.toISOString(),
        to: input.to.toISOString(),
        previousFrom: input.from.toISOString(),
        previousTo: input.from.toISOString(),
        buckets: [],
        agents: [],
      };
    }

    return this.deps.qualityRepo.getScoreEvolution({
      from: input.from,
      to: input.to,
      granularity: input.granularity,
      departmentIds,
      agentId: input.agentId,
    });
  }
}
