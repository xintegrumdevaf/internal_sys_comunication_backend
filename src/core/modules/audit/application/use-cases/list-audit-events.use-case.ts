import type { Agent } from "../../../departments/domain/agent.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { AuditRepositoryPort, ListAuditEventsFilter } from "../ports/audit.repository.port";
import type { AuditEventDto } from "../dtos/audit.dto";
import { resolveAuditDepartmentScope } from "../audit-auth";
import {
  EMPTY_AUDIT_CONTEXT,
  extractLookupIds,
  humanizeAuditEvent,
} from "../services/audit-humanizer.service";

export interface ListAuditEventsInput {
  currentAgent: Agent;
  filter: ListAuditEventsFilter;
}

export class ListAuditEventsUseCase {
  constructor(
    private readonly auditRepo: AuditRepositoryPort,
    private readonly agentRepo: AgentRepositoryPort
  ) {}

  async execute(
    input: ListAuditEventsInput
  ): Promise<{ events: AuditEventDto[]; nextCursor: string | null }> {
    const { currentAgent, filter } = input;

    const departmentScope = await resolveAuditDepartmentScope(
      currentAgent,
      this.agentRepo,
      filter.departmentId
    );

    const queryFilter: ListAuditEventsFilter = {
      ...filter,
      departmentId:
        departmentScope && departmentScope.length === 1 ? departmentScope[0] : undefined,
      departmentIds:
        departmentScope && departmentScope.length > 1 ? departmentScope : undefined,
    };

    const { events, nextCursor } = await this.auditRepo.list(queryFilter);

    const context =
      events.length > 0 && typeof this.auditRepo.resolveContext === "function"
        ? await this.auditRepo.resolveContext(extractLookupIds(events))
        : EMPTY_AUDIT_CONTEXT;

    return {
      events: events.map((e) => {
        const humanized = humanizeAuditEvent(e, context);
        return {
          id: e.id,
          action: e.action,
          category: e.category,
          resourceType: e.resourceType,
          resourceId: e.resourceId,
          resourceLabel: humanized.resourceLabel,
          summary: humanized.summary,
          details: humanized.details,
          actor: {
            id: e.actorId,
            name: e.actorName ?? (e.actorType === "system" ? "Sistema" : "Desconocido"),
            email: e.actorEmail ?? null,
            role: e.actorRole ?? null,
            type: e.actorType,
          },
          department: humanized.resolvedDepartment,
          metadata: e.metadata,
          beforeState: e.beforeState,
          afterState: e.afterState,
          ipAddress: e.ipAddress,
          userAgent: e.userAgent,
          correlationId: e.correlationId,
          occurredAt: e.occurredAt.toISOString(),
        };
      }),
      nextCursor,
    };
  }
}
