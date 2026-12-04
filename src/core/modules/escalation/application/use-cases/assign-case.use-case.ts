import {
  authorizationError,
  businessError,
  notFound,
  validationError,
} from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { EscalationRepositoryPort } from "../ports/escalation.repository.port";
import { resolveActingAgent } from "./agent-case-auth";

import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import type { DrainDepartmentQueueService } from "../services/drain-department-queue.service";
import {
  cancelSiblingNonTerminalCases,
  clearSchedulingMetadata,
  syncConversationOpenOnHandoff,
} from "../services/case-handoff.helper";

export type AssignCaseDeps = {
  caseRepo: CaseRepositoryPort;
  escalationRepo: EscalationRepositoryPort;
  agentRepo: AgentRepositoryPort;
  departmentRepo: DepartmentRepositoryPort;
  auditRepo: AuditRepositoryPort;
  logger: Logger;
  messageRepo?: MessageRepositoryPort;
  broadcaster?: RealtimeBroadcaster;
  conversationRepo?: ConversationRepositoryPort;
  drainQueue?: DrainDepartmentQueueService;
};

/**
 * Asigna/reasigna (manager/admin). En triage puede fijar `departmentId`
 * (03_API_CONTRACT.md §C.2 + 02_STATE_MACHINE.md §10).
 */
export class AssignCaseUseCase {
  constructor(private readonly deps: AssignCaseDeps) {}

  async execute(input: {
    caseId: string;
    actorAgentId: string;
    agentUserId: string;
    departmentId?: string | null;
    reassign?: boolean;
  }): Promise<void> {
    const actor = await resolveActingAgent(this.deps.agentRepo, input.actorAgentId);
    if (actor.role !== "manager" && actor.role !== "admin") {
      throw authorizationError("Solo manager o admin pueden assign/reassign");
    }

    const target = await resolveActingAgent(this.deps.agentRepo, input.agentUserId);
    const aggregate = await this.deps.caseRepo.findById(input.caseId);
    if (!aggregate) {
      throw notFound(`Caso ${input.caseId} no encontrado`);
    }

    if (input.reassign && !aggregate.case.assignedAgentId) {
      throw validationError("El caso no está asignado; usa claim o assign");
    }

    const isTriage = aggregate.case.departmentId === null;

    if (!isTriage && actor.role === "manager") {
      const belongs = await this.deps.agentRepo.belongsToDepartment(
        actor.id,
        aggregate.case.departmentId!,
      );
      const primary = actor.primaryDepartmentId === aggregate.case.departmentId;
      if (!belongs && !primary) {
        throw authorizationError("Manager sin alcance sobre el departamento del caso");
      }
    }

    let departmentId = aggregate.case.departmentId;
    if (input.departmentId !== undefined) {
      if (!isTriage && actor.role !== "admin") {
        throw authorizationError(
          "Solo se reclasifica departamento desde el pool de triage o como admin",
        );
      }
      departmentId = input.departmentId;
      if (departmentId) {
        const dept = await this.deps.departmentRepo.findById(departmentId);
        if (!dept) throw notFound(`Departamento ${departmentId} no encontrado`);
      }
    }

    if (aggregate.case.status === "COMPLETED" || aggregate.case.status === "CANCELLED") {
      throw businessError("No se puede asignar o reasignar un caso ya finalizado");
    }

    const nextContext = clearSchedulingMetadata(aggregate.case.context);

    if (
      departmentId !== aggregate.case.departmentId ||
      aggregate.case.status !== "HUMAN_ACTIVE" ||
      nextContext !== aggregate.case.context
    ) {
      await this.deps.caseRepo.applyTransition({
        caseId: aggregate.case.id,
        expectedCaseVersion: aggregate.case.version,
        expectedWorkflowVersion: aggregate.workflowInstance.version,
        status: "HUMAN_ACTIVE",
        context: nextContext,
        currentState: aggregate.workflowInstance.currentState,
        departmentId,
        expiresAt: aggregate.case.expiresAt,
      });
    }

    await this.deps.caseRepo.setAssignedAgent(aggregate.case.id, target.id);

    await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
      reason: input.reassign ? "CASE_REASSIGNED" : "CASE_ASSIGNED",
      changedBy: actor.id,
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "AUTOMATION_DISABLED", {
      reason: input.reassign ? "CASE_REASSIGNED" : "CASE_ASSIGNED",
    });

    await syncConversationOpenOnHandoff(
      this.deps.conversationRepo,
      aggregate.case.conversationId,
      aggregate.case.id,
    );
    await cancelSiblingNonTerminalCases({
      caseRepo: this.deps.caseRepo,
      escalationRepo: this.deps.escalationRepo,
      conversationId: aggregate.case.conversationId,
      keepCaseId: aggregate.case.id,
      actorAgentId: actor.id,
      reason: "SUPERSEDED_BY_CASE_ASSIGN",
      logger: this.deps.logger,
    });

    if (this.deps.broadcaster) {
      const conv = this.deps.conversationRepo
        ? await this.deps.conversationRepo.findById(aggregate.case.conversationId)
        : null;
      this.deps.broadcaster.publish({
        type: "AUTOMATION_DISABLED",
        caseId: aggregate.case.id,
        conversationId: aggregate.case.conversationId,
      });
      this.deps.broadcaster.publish({
        type: "HUMAN_ASSIGNED",
        caseId: aggregate.case.id,
        agentUserId: target.id,
        previousAgentUserId:
          aggregate.case.assignedAgentId && aggregate.case.assignedAgentId !== target.id
            ? aggregate.case.assignedAgentId
            : null,
        conversationId: aggregate.case.conversationId,
        customerName: conv?.waProfileName ?? null,
        customerPhone: conv?.waPhone ?? null,
      });
    }

    const escalation = await this.deps.escalationRepo.findByCaseId(aggregate.case.id);
    if (escalation) {
      await this.deps.escalationRepo.updateAssignment(escalation.id, {
        assignedAgentId: target.id,
        status: "ASSIGNED",
        departmentId,
      });
    }

    await this.deps.caseRepo.appendEvent(aggregate.case.id, "HUMAN_ASSIGNED", {
      agentUserId: target.id,
      via: input.reassign ? "reassign" : "assign",
      departmentId,
    });
    await this.deps.auditRepo.record({
      action: input.reassign ? "CASE_REASSIGNED" : "CASE_ASSIGNED",
      resourceType: "case",
      resourceId: aggregate.case.id,
      actorId: actor.id,
      departmentId,
      metadata: {
        assignedAgentId: target.id,
        assignedAgentName: target.name,
        previousAgentId: aggregate.case.assignedAgentId,
        departmentId,
      },
    });

    if (this.deps.messageRepo) {
      const previousAgent =
        aggregate.case.assignedAgentId && aggregate.case.assignedAgentId !== target.id
          ? await this.deps.agentRepo.findById(aggregate.case.assignedAgentId)
          : null;
      const targetDept = departmentId ? await this.deps.departmentRepo.findById(departmentId) : null;
      const deptSuffix = targetDept ? ` (${targetDept.name})` : "";
      const systemText = input.reassign
        ? previousAgent
          ? `🔄 Caso reasignado de ${previousAgent.name} a ${target.name}${deptSuffix} por ${actor.name}.`
          : `🔄 Caso reasignado a ${target.name}${deptSuffix} por ${actor.name}.`
        : `👤 Caso asignado a ${target.name}${deptSuffix} por ${actor.name}.`;
      const sysMsg = await this.deps.messageRepo.insertOutbound({
        conversationId: aggregate.case.conversationId,
        author: "system",
        body: systemText,
        caseId: aggregate.case.id,
        agentId: actor.id,
        status: "sent",
      });
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: aggregate.case.conversationId,
        messageId: sysMsg.id,
        author: "system",
      });
    }

    this.deps.logger.info(
      { caseId: aggregate.case.id, assignedAgentId: target.id, actorId: actor.id },
      "caso asignado",
    );

    if (
      this.deps.drainQueue &&
      aggregate.case.status === "HUMAN_ACTIVE" &&
      aggregate.case.assignedAgentId &&
      aggregate.case.assignedAgentId !== target.id
    ) {
      void this.deps.drainQueue
        .drainAfterSlotReleased({
          departmentId: aggregate.case.departmentId,
          agentId: aggregate.case.assignedAgentId,
        })
        .catch((err) => {
          this.deps.logger.warn(
            {
              err,
              caseId: aggregate.case.id,
              previousAgentId: aggregate.case.assignedAgentId,
            },
            "error al drenar cola del agente anterior tras reasignación",
          );
        });
    }
  }
}
