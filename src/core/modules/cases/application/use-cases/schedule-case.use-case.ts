import { businessError, notFound } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import type { Case, CaseStatus } from "../../domain/case.entity";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";

import type { CaseScheduleTag, CaseSchedulingMetadata } from "../../domain/contexts/case-context";
import type { DrainDepartmentQueueService } from "../../../escalation/application/services/drain-department-queue.service";

const SCHEDULABLE: CaseStatus[] = ["NEW", "ACTIVE", "WAITING_USER", "HUMAN_ACTIVE", "ESCALATED", "PAUSED"];

export class ScheduleCaseUseCase {
  constructor(
    private readonly deps: {
      caseRepo: CaseRepositoryPort;
      conversationRepo?: ConversationRepositoryPort;
      messageRepo?: MessageRepositoryPort;
      agentRepo?: AgentRepositoryPort;
      auditRepo: AuditRepositoryPort;
      logger: Logger;
      broadcaster?: RealtimeBroadcaster;
      drainQueue?: DrainDepartmentQueueService;
    },
  ) {}

  async execute(input: {
    caseId: string;
    agentUserId: string;
    scheduledAt: Date;
    scheduleTag?: CaseScheduleTag | string;
  }): Promise<Case> {
    const aggregate = await this.deps.caseRepo.findById(input.caseId);
    if (!aggregate) throw notFound(`Caso ${input.caseId} no encontrado`);
    if (!SCHEDULABLE.includes(aggregate.case.status)) {
      throw businessError(`No se puede agendar un caso en estado ${aggregate.case.status}`);
    }

    if (isNaN(input.scheduledAt.getTime()) || input.scheduledAt.getTime() <= Date.now()) {
      throw businessError("La fecha de agendamiento debe ser una fecha futura válida");
    }

    const rawTag = (input.scheduleTag ?? "AGENDADO").toString().trim().toUpperCase();
    const scheduleTag: CaseScheduleTag = rawTag.length > 0 ? rawTag : "AGENDADO";

    const schedulingMetadata: CaseSchedulingMetadata = {
      scheduledAt: input.scheduledAt.toISOString(),
      scheduleTag,
      scheduledByAgentId: input.agentUserId,
      notifiedAt: null,
    };

    const updatedContext = {
      ...aggregate.case.context,
      schedulingMetadata,
    };

    const result = await this.deps.caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: "WAITING_USER",
      context: updatedContext,
      currentState: aggregate.workflowInstance.currentState,
      expiresAt: input.scheduledAt,
    });

    if (this.deps.conversationRepo) {
      await this.deps.conversationRepo.setActiveCaseId(
        aggregate.case.conversationId,
        aggregate.case.id,
      );
      await this.deps.conversationRepo.setStatus(aggregate.case.conversationId, "pending");
      await this.deps.conversationRepo.touchLastActivity(aggregate.case.conversationId);
    }

    await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
      reason: "scheduled_human_followup",
      changedBy: input.agentUserId,
    });

    await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_SCHEDULED", {
      scheduledAt: input.scheduledAt.toISOString(),
      scheduleTag,
      agentUserId: input.agentUserId,
    });

    if (this.deps.messageRepo) {
      const actor = this.deps.agentRepo
        ? await this.deps.agentRepo.findById(input.agentUserId)
        : null;
      const actorName = actor?.name ?? "Agente";
      const scheduledLabel = input.scheduledAt.toLocaleString("es-EC", {
        timeZone: "America/Guayaquil",
        dateStyle: "short",
        timeStyle: "short",
      });
      const sysMsg = await this.deps.messageRepo.insertOutbound({
        conversationId: aggregate.case.conversationId,
        author: "system",
        body: `⏳ Caso puesto en espera (${scheduleTag}) por ${actorName} hasta ${scheduledLabel}.`,
        caseId: aggregate.case.id,
        agentId: input.agentUserId,
        status: "sent",
      });
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: aggregate.case.conversationId,
        messageId: sysMsg.id,
        author: "system",
      });
    }

    await this.deps.auditRepo.record({
      action: "CASE_SCHEDULED",
      category: "operational",
      resourceType: "case",
      resourceId: aggregate.case.id,
      actorId: input.agentUserId,
      departmentId: aggregate.case.departmentId,
      metadata: {
        ...schedulingMetadata,
        departmentId: aggregate.case.departmentId,
      },
    });

    this.deps.logger.info(
      { caseId: result.case.id, scheduledAt: input.scheduledAt.toISOString() },
      "caso agendado exitosamente en sección En Espera",
    );

    if (this.deps.drainQueue) {
      const deptId = aggregate.case.departmentId;
      const releasedAgentId = aggregate.case.assignedAgentId ?? input.agentUserId;
      const drainPromise =
        typeof this.deps.drainQueue.drainAfterSlotReleased === "function"
          ? this.deps.drainQueue.drainAfterSlotReleased({
              departmentId: deptId,
              agentId: releasedAgentId,
            })
          : deptId
            ? this.deps.drainQueue.drainQueueForDepartment(deptId)
            : releasedAgentId
              ? this.deps.drainQueue.drainQueueForAgent(releasedAgentId)
              : Promise.resolve(0);
      void drainPromise.catch((err) => {
        this.deps.logger.warn(
          { err, departmentId: deptId, agentId: releasedAgentId, caseId: aggregate.case.id },
          "error al drenar cola tras agendar caso en espera",
        );
      });
    }

    return result.case;
  }
}
