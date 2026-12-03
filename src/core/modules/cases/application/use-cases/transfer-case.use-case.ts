import { notFound, validationError } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import { TERMINAL_CASE_STATUSES, type Case } from "../../domain/case.entity";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { AutoAssignAgentService } from "../../../escalation/application/services/auto-assign-agent.service";
import type { EscalationRepositoryPort } from "../../../escalation/application/ports/escalation.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";

import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { DrainDepartmentQueueService } from "../../../escalation/application/services/drain-department-queue.service";

export type TransferCaseDeps = {
  caseRepo: CaseRepositoryPort;
  departmentRepo: DepartmentRepositoryPort;
  auditRepo: AuditRepositoryPort;
  logger: Logger;
  autoAssign?: AutoAssignAgentService;
  escalationRepo?: EscalationRepositoryPort;
  drainQueue?: DrainDepartmentQueueService;
  broadcaster?: RealtimeBroadcaster;
  messageRepo?: MessageRepositoryPort;
  agentRepo?: AgentRepositoryPort;
  conversationRepo?: ConversationRepositoryPort;
};

/**
 * Transferencia de departamento / agente (03_API_CONTRACT.md §C.2), auditada.
 * Conserva context y currentState; no reinicia el workflow.
 * Auto-asigna automáticamente a un agente elegible del nuevo departamento si está disponible
 * o asigna directamente al agente indicado en toAgentId.
 * Deja un respaldo visible en la conversación mediante un mensaje del sistema.
 */
export class TransferCaseUseCase {
  constructor(private readonly deps: TransferCaseDeps) {}

  async execute(input: {
    caseId: string;
    toDepartmentId?: string;
    toAgentId?: string;
    reason: string;
    agentUserId: string;
  }): Promise<Case> {
    const reason = input.reason?.trim() ? input.reason.trim() : "Transferencia de caso";
    const aggregate = await this.deps.caseRepo.findById(input.caseId);
    if (!aggregate) throw notFound(`Caso ${input.caseId} no encontrado`);

    if (!input.toDepartmentId && !input.toAgentId) {
      throw validationError("Debe especificar departamento o agente destino para transferir");
    }

    let assignedAgent: import("../../../departments/domain/agent.entity").Agent | null = null;
    let targetDeptId = input.toDepartmentId ?? aggregate.case.departmentId;

    if (input.toAgentId && this.deps.agentRepo) {
      assignedAgent = await this.deps.agentRepo.findById(input.toAgentId);
      if (!assignedAgent) {
        throw notFound(`Agente destino ${input.toAgentId} no encontrado`);
      }
      if (!input.toDepartmentId && assignedAgent.primaryDepartmentId) {
        targetDeptId = assignedAgent.primaryDepartmentId;
      }
    } else if (targetDeptId && this.deps.autoAssign) {
      // Intentar auto-asignar a un agente elegible del nuevo departamento (solo si está disponible y conectado)
      assignedAgent = await this.deps.autoAssign.pickAgentForDepartment(targetDeptId);
    }

    let dept = null;
    if (targetDeptId) {
      dept = await this.deps.departmentRepo.findById(targetDeptId);
      if (!dept && input.toDepartmentId) {
        throw notFound(`Departamento ${input.toDepartmentId} no encontrado`);
      }
    }

    const isTerminal = aggregate.case.status === "COMPLETED" || aggregate.case.status === "CANCELLED";
    const nextStatus = isTerminal
      ? aggregate.case.status
      : (assignedAgent ? "HUMAN_ACTIVE" : "ESCALATED");

    const result = await this.deps.caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: nextStatus,
      context: aggregate.case.context,
      currentState: aggregate.workflowInstance.currentState,
      departmentId: targetDeptId,
      expiresAt: aggregate.case.expiresAt,
    });

    await this.deps.caseRepo.setAssignedAgent(
      aggregate.case.id,
      assignedAgent ? assignedAgent.id : null,
    );

    if (this.deps.escalationRepo) {
      const escalation = await this.deps.escalationRepo.findByCaseId(aggregate.case.id);
      if (escalation) {
        await this.deps.escalationRepo.updateAssignment(escalation.id, {
          assignedAgentId: assignedAgent ? assignedAgent.id : null,
          status: assignedAgent ? "ASSIGNED" : "PENDING",
          departmentId: targetDeptId,
        });
      } else if (!assignedAgent && !isTerminal) {
        // Garantizar que un caso transferido a cola sin agente disponible entre en la cola FIFO
        await this.deps.escalationRepo.create({
          caseId: aggregate.case.id,
          departmentId: targetDeptId ?? null,
          assignedAgentId: null,
          priority: "normal",
          reason,
          summary: {
            problem: reason,
            workflow: aggregate.case.workflowType,
            department: dept?.name ?? null,
            status: "ESCALATED",
            reason,
            completedSteps: [],
            results: {},
            pendingAction: "Atender caso transferido en cola",
            timeline: [],
          },
        });
      }
    }

    await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_TRANSFERRED", {
      toDepartmentId: targetDeptId,
      fromDepartmentId: aggregate.case.departmentId,
      fromAgentId: aggregate.case.assignedAgentId ?? input.agentUserId,
      initiatedByAgentId: input.agentUserId,
      reason,
      assignedAgentId: assignedAgent ? assignedAgent.id : null,
    });

    const disableReason = input.toAgentId
      ? "MANUAL_TRANSFER"
      : (assignedAgent ? "TRANSFER_AUTO_ASSIGN" : "TRANSFER_QUEUE");

    await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
      reason: disableReason,
      changedBy: input.agentUserId,
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "AUTOMATION_DISABLED", {
      reason: disableReason,
    });
    this.deps.broadcaster?.publish({
      type: "AUTOMATION_DISABLED",
      caseId: aggregate.case.id,
      conversationId: aggregate.case.conversationId,
    });

    if (this.deps.conversationRepo) {
      await this.deps.conversationRepo.setActiveCaseId(aggregate.case.conversationId, aggregate.case.id);
      await this.deps.conversationRepo.touchLastActivity(aggregate.case.conversationId);
    }

    // Cancelar cualquier caso hermano huérfano no terminal en la misma conversación
    // para evitar múltiples casos ESCALATED/HUMAN_ACTIVE coexistiendo tras la transferencia.
    if (!isTerminal && typeof this.deps.caseRepo.listByConversation === "function") {
      const siblingCases = await this.deps.caseRepo.listByConversation(aggregate.case.conversationId);
      for (const sibling of siblingCases) {
        if (sibling.id === aggregate.case.id || TERMINAL_CASE_STATUSES.includes(sibling.status)) {
          continue;
        }
        try {
          const siblingAgg = await this.deps.caseRepo.findById(sibling.id);
          if (!siblingAgg || TERMINAL_CASE_STATUSES.includes(siblingAgg.case.status)) {
            continue;
          }
          await this.deps.caseRepo.applyTransition({
            caseId: siblingAgg.case.id,
            expectedCaseVersion: siblingAgg.case.version,
            expectedWorkflowVersion: siblingAgg.workflowInstance.version,
            status: "CANCELLED",
            context: siblingAgg.case.context,
            currentState: siblingAgg.workflowInstance.currentState,
            expiresAt: null,
          });
          await this.deps.caseRepo.setAssignedAgent(siblingAgg.case.id, null);
          await this.deps.caseRepo.setAutomationEnabled(siblingAgg.case.id, false, {
            reason: "SUPERSEDED_BY_CASE_TRANSFER",
            changedBy: input.agentUserId,
          });
          await this.deps.caseRepo.appendEvent(siblingAgg.case.id, "CASE_CANCELLED", {
            reason: "SUPERSEDED_BY_CASE_TRANSFER",
            transferredCaseId: aggregate.case.id,
            agentUserId: input.agentUserId,
          });
          if (this.deps.escalationRepo) {
            const siblingEsc = await this.deps.escalationRepo.findByCaseId(siblingAgg.case.id);
            if (siblingEsc && siblingEsc.status !== "RESOLVED") {
              await this.deps.escalationRepo.updateAssignment(siblingEsc.id, {
                assignedAgentId: null,
                status: "RESOLVED",
              });
            }
          }
        } catch (err) {
          this.deps.logger.warn(
            { err, caseId: aggregate.case.id, siblingCaseId: sibling.id },
            "no se pudo cancelar caso hermano huérfano al transferir caso",
          );
        }
      }
    }

    if (assignedAgent) {
      await this.deps.caseRepo.appendEvent(aggregate.case.id, "HUMAN_ASSIGNED", {
        agentUserId: assignedAgent.id,
        via: input.toAgentId ? "manual_transfer" : "auto_assign",
        departmentId: targetDeptId,
      });
    }

    await this.deps.auditRepo.record({
      action: "CASE_TRANSFERRED",
      resourceType: "case",
      resourceId: aggregate.case.id,
      actorId: input.agentUserId,
      departmentId: targetDeptId,
      metadata: {
        toDepartmentId: targetDeptId,
        toDepartmentName: dept?.name ?? null,
        reason,
        previousDepartmentId: aggregate.case.departmentId,
        assignedAgentId: assignedAgent ? assignedAgent.id : null,
        assignedAgentName: assignedAgent ? assignedAgent.name : null,
      },
    });

    if (assignedAgent) {
      await this.deps.auditRepo.record({
        action: input.toAgentId ? "CASE_ASSIGNED" : "CASE_AUTO_ASSIGNED",
        resourceType: "case",
        resourceId: aggregate.case.id,
        actorId: input.agentUserId,
        departmentId: targetDeptId,
        metadata: {
          assignedAgentId: assignedAgent.id,
          assignedAgentName: assignedAgent.name,
          departmentId: targetDeptId,
          departmentName: dept?.name ?? null,
          reason: input.toAgentId ? "manual_transfer" : "transfer_auto_assign",
          transferNote: reason || undefined,
        },
      });
    }

    // Registrar respaldo visible en la conversación para trazabilidad del equipo
    if (this.deps.messageRepo) {
      const actor = this.deps.agentRepo
        ? await this.deps.agentRepo.findById(input.agentUserId)
        : null;
      const actorName = actor?.name || "Agente";

      let systemMessageText = "";
      const reasonPart = reason ? `. Motivo: ${reason}` : "";

      if (input.toAgentId) {
        // Transferencia explícita a un agente seleccionado manualmente
        let destinationText = "";
        if (dept && assignedAgent) {
          destinationText = `al área ${dept.name} (${assignedAgent.name})`;
        } else if (assignedAgent) {
          destinationText = `a ${assignedAgent.name}`;
        } else if (dept) {
          destinationText = `al área ${dept.name}`;
        } else {
          destinationText = "a otra área";
        }
        systemMessageText = `Caso transferido ${destinationText} por ${actorName}${reasonPart}`;
      } else {
        // Transferencia al área/departamento (sin selección manual de agente)
        const areaName = dept ? `al área ${dept.name}` : "a otra área";
        if (assignedAgent) {
          systemMessageText = `Caso transferido ${areaName} por ${actorName}. Asignado automáticamente a ${assignedAgent.name}${reasonPart}`;
        } else {
          systemMessageText = `Caso transferido ${areaName} por ${actorName} (en cola de espera)${reasonPart}`;
        }
      }

      const sysMessage = await this.deps.messageRepo.insertOutbound({
        conversationId: aggregate.case.conversationId,
        author: "system",
        body: systemMessageText,
        caseId: aggregate.case.id,
        agentId: input.agentUserId,
        status: "sent",
      });

      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: aggregate.case.conversationId,
        messageId: sysMessage.id,
        author: "system",
      });
    }

    if (this.deps.broadcaster) {
      const shouldResolveConv = Boolean(assignedAgent) || nextStatus === "ESCALATED";
      const conv =
        shouldResolveConv && this.deps.conversationRepo
          ? await this.deps.conversationRepo.findById(aggregate.case.conversationId)
          : null;

      if (assignedAgent) {
        this.deps.broadcaster.publish({
          type: "HUMAN_ASSIGNED",
          caseId: aggregate.case.id,
          agentUserId: assignedAgent.id,
          conversationId: aggregate.case.conversationId,
          customerName: conv?.waProfileName ?? null,
          customerPhone: conv?.waPhone ?? null,
        });
      } else {
        this.deps.broadcaster.publish({
          type: "HUMAN_UNASSIGNED",
          caseId: aggregate.case.id,
          conversationId: aggregate.case.conversationId,
        });
        if (nextStatus === "ESCALATED") {
          this.deps.broadcaster.publish({
            type: "CASE_ESCALATED",
            caseId: aggregate.case.id,
            conversationId: aggregate.case.conversationId,
            departmentId: targetDeptId,
            at: new Date().toISOString(),
            customerName: conv?.waProfileName ?? null,
            customerPhone: conv?.waPhone ?? null,
            reason,
          });
        }
      }
    }

    this.deps.logger?.info(
      {
        caseId: result.case.id,
        toDepartmentId: targetDeptId,
        assignedAgentId: assignedAgent ? assignedAgent.id : null,
      },
      "caso transferido",
    );

    if (
      this.deps.drainQueue &&
      aggregate.case.status === "HUMAN_ACTIVE" &&
      aggregate.case.assignedAgentId &&
      aggregate.case.assignedAgentId !== (assignedAgent?.id ?? null)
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
              previousDepartmentId: aggregate.case.departmentId,
              previousAgentId: aggregate.case.assignedAgentId,
            },
            "error al drenar cola origen tras transferir caso",
          );
        });
    }

    const fresh = await this.deps.caseRepo.findById(aggregate.case.id);
    return fresh ? fresh.case : result.case;
  }
}
