import { notFound } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { Agent, AgentAvailabilityStatus } from "../../../departments/domain/agent.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DrainDepartmentQueueService } from "../../../escalation/application/services/drain-department-queue.service";
import { pruneActiveDepartmentIds } from "../../../departments/application/services/agent-department-scope.helper";

export type UpdateAgentAvailabilityInput = {
  agentId: string;
  availabilityStatus?: AgentAvailabilityStatus;
  autoAssignEnabled?: boolean;
  activeDepartmentIds?: string[];
  ipAddress?: string | null;
  userAgent?: string | null;
  correlationId?: string | null;
};

export type UpdateAgentAvailabilityDeps = {
  agentRepo: AgentRepositoryPort;
  auditRepo?: AuditRepositoryPort;
  drainQueue?: DrainDepartmentQueueService;
  logger: Logger;
};

/**
 * Permite a cualquier agente autenticado cambiar su propio estado de disponibilidad
 * y colas de departamentos activos en turno para el balanceador automático AutoAssignAgentService.
 */
export class UpdateAgentAvailabilityUseCase {
  constructor(private readonly deps: UpdateAgentAvailabilityDeps) {}

  async execute(input: UpdateAgentAvailabilityInput): Promise<Agent> {
    const current = await this.deps.agentRepo.findById(input.agentId);
    if (!current) {
      throw notFound(`Agente ${input.agentId} no encontrado`);
    }

    const patch: {
      availabilityStatus?: AgentAvailabilityStatus;
      autoAssignEnabled?: boolean;
      activeDepartmentIds?: string[];
    } = {};

    if (input.availabilityStatus !== undefined) {
      patch.availabilityStatus = input.availabilityStatus;
      // Si el agente pasa a pausa o desconectado, se apaga también la asignación automática
      if (input.availabilityStatus === "paused" || input.availabilityStatus === "offline") {
        patch.autoAssignEnabled = false;
      }
    }

    if (input.autoAssignEnabled !== undefined) {
      if (input.availabilityStatus === "paused" || input.availabilityStatus === "offline") {
        patch.autoAssignEnabled = false;
      } else {
        patch.autoAssignEnabled = input.autoAssignEnabled;
        // Activar asignación automática implica estar disponible en turno
        if (input.autoAssignEnabled && input.availabilityStatus === undefined) {
          patch.availabilityStatus = "available";
        }
      }
    }

    if (input.activeDepartmentIds !== undefined) {
      const filtered =
        pruneActiveDepartmentIds(
          input.activeDepartmentIds,
          current.primaryDepartmentId,
          current.departmentIds,
        ) ?? [];
      patch.activeDepartmentIds = filtered;

      if (
        input.autoAssignEnabled === undefined &&
        input.availabilityStatus !== "paused" &&
        input.availabilityStatus !== "offline" &&
        filtered.length > 0 &&
        !current.autoAssignEnabled
      ) {
        patch.autoAssignEnabled = true;
        patch.availabilityStatus = "available";
      }
    } else if (current.activeDepartmentIds !== undefined) {
      const sanitized = pruneActiveDepartmentIds(
        current.activeDepartmentIds,
        current.primaryDepartmentId,
        current.departmentIds,
      );
      if (
        sanitized !== undefined &&
        (sanitized.length !== current.activeDepartmentIds.length ||
          sanitized.some((id, idx) => id !== current.activeDepartmentIds![idx]))
      ) {
        patch.activeDepartmentIds = sanitized;
      }
    }

    const updated = await this.deps.agentRepo.update(current.id, patch);

    if (this.deps.auditRepo) {
      const switchChanged = current.autoAssignEnabled !== updated.autoAssignEnabled;
      const presenceChanged = current.availabilityStatus !== updated.availabilityStatus;
      const isSwitchOn = updated.autoAssignEnabled;
      const action = switchChanged
        ? isSwitchOn
          ? "AGENT_SHIFT_STARTED"
          : "AGENT_SHIFT_ENDED"
        : "AGENT_AVAILABILITY_CHANGED";

      await this.deps.auditRepo.record({
        action,
        category: "operational",
        resourceType: "agent",
        resourceId: updated.id,
        actorType: "agent",
        actorId: updated.id,
        departmentId: updated.primaryDepartmentId,
        beforeState: {
          availabilityStatus: current.availabilityStatus ?? "offline",
          autoAssignEnabled: current.autoAssignEnabled,
          activeDepartmentIds: current.activeDepartmentIds,
        },
        afterState: {
          availabilityStatus: updated.availabilityStatus ?? "offline",
          autoAssignEnabled: updated.autoAssignEnabled,
          activeDepartmentIds: updated.activeDepartmentIds,
        },
        metadata: {
          switch: isSwitchOn ? "ON" : "OFF",
          shiftStatus: isSwitchOn ? "OPEN" : "CLOSED",
          availabilityStatus: updated.availabilityStatus ?? "offline",
          presenceChanged,
          switchChanged,
          previousAutoAssign: current.autoAssignEnabled,
          currentAutoAssign: updated.autoAssignEnabled,
          previousActiveDepartments: current.activeDepartmentIds,
          currentActiveDepartments: updated.activeDepartmentIds,
          description: switchChanged
            ? isSwitchOn
              ? "Asignación automática activada (ON)"
              : "Asignación automática pausada (OFF)"
            : presenceChanged
              ? `Presencia actualizada a ${updated.availabilityStatus}`
              : "Colas de atención actualizadas",
        },
        ipAddress: input.ipAddress,
        userAgent: input.userAgent,
        correlationId: input.correlationId,
      });
    }

    this.deps.logger.info(
      { agentId: updated.id, autoAssignEnabled: updated.autoAssignEnabled },
      "disponibilidad de auto-asignación actualizada por el agente",
    );

    if (this.deps.drainQueue && updated.autoAssignEnabled) {
      void this.deps.drainQueue.drainQueueForAgent(updated.id).catch((err) => {
        this.deps.logger.warn({ err, agentId: updated.id }, "error al drenar colas tras activar disponibilidad");
      });
    }

    return updated;
  }
}
