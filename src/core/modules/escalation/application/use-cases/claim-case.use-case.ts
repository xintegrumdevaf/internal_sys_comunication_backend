import { businessError, notFound } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { EscalationRepositoryPort } from "../ports/escalation.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import { assertCanWriteCase, resolveActingAgent } from "./agent-case-auth";
import { isGeneralDepartment } from "../../../departments/application/services/general-department.helper";
import {
  cancelSiblingNonTerminalCases,
  clearSchedulingMetadata,
  syncConversationOpenOnHandoff,
} from "../services/case-handoff.helper";

export type ClaimCaseDeps = {
  caseRepo: CaseRepositoryPort;
  escalationRepo: EscalationRepositoryPort;
  agentRepo: AgentRepositoryPort;
  departmentRepo: DepartmentRepositoryPort;
  auditRepo: AuditRepositoryPort;
  logger: Logger;
  conversationRepo?: ConversationRepositoryPort;
  messageRepo?: MessageRepositoryPort;
  broadcaster?: RealtimeBroadcaster;
};

/**
 * Reclama un caso sin asignar (03_API_CONTRACT.md §C.2 claim + 02_STATE_MACHINE §11).
 */
export class ClaimCaseUseCase {
  constructor(private readonly deps: ClaimCaseDeps) {}

  async execute(input: { caseId: string; agentUserId: string }): Promise<void> {
    const agent = await resolveActingAgent(this.deps.agentRepo, input.agentUserId);
    const aggregate = await this.deps.caseRepo.findById(input.caseId);
    if (!aggregate) {
      throw notFound(`Caso ${input.caseId} no encontrado`);
    }

    if (aggregate.case.assignedAgentId) {
      throw businessError("El caso ya tiene un agente asignado; usa reassign");
    }
    if (aggregate.case.status === "COMPLETED" || aggregate.case.status === "CANCELLED") {
      throw businessError("No se puede reclamar un caso ya finalizado");
    }

    await assertCanWriteCase({
      agent,
      caseEntity: aggregate.case,
      mode: "claim",
      agentRepo: this.deps.agentRepo,
      departmentRepo: this.deps.departmentRepo,
    });

    let expectedCaseVersion = aggregate.case.version;
    if (typeof this.deps.caseRepo.claimUnassignedAgent === "function") {
      const nextVersion = await this.deps.caseRepo.claimUnassignedAgent(
        aggregate.case.id,
        agent.id,
        aggregate.case.version,
      );
      if (nextVersion === null) {
        throw businessError("El caso ya fue tomado por otro agente");
      }
      expectedCaseVersion = nextVersion;
    } else {
      await this.deps.caseRepo.setAssignedAgent(aggregate.case.id, agent.id);
    }

    // Si el caso está en el pool de triage (sin departamento), asignado a General/fallback,
    // o el agente que lo reclama no pertenece al departamento actual del caso,
    // adopta el departamento principal del agente.
    const previousDepartmentId = aggregate.case.departmentId;
    const isGeneralOrTriage = await isGeneralDepartment(
      this.deps.departmentRepo,
      previousDepartmentId,
    );
    const agentBelongsToCaseDept =
      previousDepartmentId !== null &&
      (agent.primaryDepartmentId === previousDepartmentId ||
        (agent.departmentIds ?? []).includes(previousDepartmentId));
    const targetDepartmentId =
      (isGeneralOrTriage || !agentBelongsToCaseDept) && agent.primaryDepartmentId
        ? agent.primaryDepartmentId
        : previousDepartmentId ?? agent.primaryDepartmentId ?? null;
    const departmentChanged =
      previousDepartmentId !== null &&
      targetDepartmentId !== null &&
      previousDepartmentId !== targetDepartmentId;

    const nextContext = clearSchedulingMetadata(aggregate.case.context);

    if (
      aggregate.case.status !== "HUMAN_ACTIVE" ||
      aggregate.case.departmentId !== targetDepartmentId ||
      nextContext !== aggregate.case.context
    ) {
      await this.deps.caseRepo.applyTransition({
        caseId: aggregate.case.id,
        expectedCaseVersion,
        expectedWorkflowVersion: aggregate.workflowInstance.version,
        status: "HUMAN_ACTIVE",
        context: nextContext,
        currentState: aggregate.workflowInstance.currentState,
        departmentId: targetDepartmentId,
        expiresAt: null,
      });
    }

    await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
      reason: "CASE_CLAIMED",
      changedBy: agent.id,
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "AUTOMATION_DISABLED", {
      reason: "CASE_CLAIMED",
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
      actorAgentId: agent.id,
      reason: "SUPERSEDED_BY_CASE_CLAIM",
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
        agentUserId: agent.id,
        conversationId: aggregate.case.conversationId,
        customerName: conv?.waProfileName ?? null,
        customerPhone: conv?.waPhone ?? null,
      });
    }

    const escalation = await this.deps.escalationRepo.findByCaseId(aggregate.case.id);
    if (escalation) {
      await this.deps.escalationRepo.updateAssignment(escalation.id, {
        assignedAgentId: agent.id,
        status: "ASSIGNED",
        departmentId: targetDepartmentId,
      });
    }

    await this.deps.caseRepo.appendEvent(aggregate.case.id, "HUMAN_ASSIGNED", {
      agentUserId: agent.id,
      via: "claim",
    });

    if (departmentChanged) {
      await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_DEPARTMENT_CHANGED", {
        fromDepartmentId: previousDepartmentId,
        toDepartmentId: targetDepartmentId,
        agentUserId: agent.id,
        reason: "CLAIMED_BY_OTHER_DEPARTMENT_AGENT",
      });
    }

    const dept = targetDepartmentId
      ? await this.deps.departmentRepo.findById(targetDepartmentId)
      : null;
    const previousDept = departmentChanged && previousDepartmentId
      ? await this.deps.departmentRepo.findById(previousDepartmentId)
      : null;

    if (this.deps.messageRepo) {
      const body = departmentChanged
        ? `👤 ${agent.name} reclamó y tomó atención del caso (área actualizada de ${previousDept?.name ?? previousDepartmentId} a ${dept?.name ?? targetDepartmentId}).`
        : `👤 ${agent.name} reclamó y tomó atención del caso${dept ? ` en el área ${dept.name}` : ""}.`;
      const sysMsg = await this.deps.messageRepo.insertOutbound({
        conversationId: aggregate.case.conversationId,
        author: "system",
        body,
        caseId: aggregate.case.id,
        agentId: agent.id,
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
      action: "CASE_CLAIMED",
      category: "operational",
      resourceType: "case",
      resourceId: aggregate.case.id,
      actorId: agent.id,
      departmentId: targetDepartmentId,
      metadata: {
        assignedAgentId: agent.id,
        assignedAgentName: agent.name,
        departmentId: targetDepartmentId,
        departmentName: dept?.name ?? null,
        ...(departmentChanged
          ? {
              previousDepartmentId,
              previousDepartmentName: previousDept?.name ?? null,
            }
          : {}),
        reason: "HUMAN_CLAIMED",
      },
    });
    this.deps.logger.info({ caseId: aggregate.case.id, agentId: agent.id }, "caso reclamado");
  }
}
