import type { Logger } from "../../../../../shared/logging/logger";
import { TERMINAL_CASE_STATUSES } from "../../../cases/domain/case.entity";
import type { CaseContext } from "../../../cases/domain/contexts/case-context";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { EscalationRepositoryPort } from "../ports/escalation.repository.port";

/**
 * Elimina metadata de agendamiento (`schedulingMetadata`) para que un caso
 * transferido, reclamado o reasignado pase de inmediato a atención activa.
 */
export function clearSchedulingMetadata(context: CaseContext): CaseContext {
  if (!context.schedulingMetadata) return context;
  return { ...context, schedulingMetadata: undefined } as CaseContext;
}

/**
 * Garantiza que la conversación quede en estado `open` y con `activeCaseId`
 * apuntando al caso humano vigente tras un claim, asignación o transferencia.
 */
export async function syncConversationOpenOnHandoff(
  conversationRepo: ConversationRepositoryPort | undefined,
  conversationId: string,
  caseId: string,
): Promise<void> {
  if (!conversationRepo) return;
  if (typeof conversationRepo.findById === "function" && typeof conversationRepo.setStatus === "function") {
    const conv = await conversationRepo.findById(conversationId);
    if (conv && conv.status !== "open") {
      await conversationRepo.setStatus(conversationId, "open");
    }
  }
  await conversationRepo.setActiveCaseId(conversationId, caseId);
}

/**
 * Cancela cualquier caso hermano no terminal en la misma conversación
 * (con 1 reintento ante conflicto de versión) para evitar casos paralelos
 * con distintos dueños tras un claim, asignación o transferencia.
 */
export async function cancelSiblingNonTerminalCases(input: {
  caseRepo: CaseRepositoryPort;
  escalationRepo?: EscalationRepositoryPort;
  conversationId: string;
  keepCaseId: string;
  actorAgentId: string;
  reason: string;
  logger: Logger;
}): Promise<void> {
  const { caseRepo, escalationRepo, conversationId, keepCaseId, actorAgentId, reason, logger } = input;
  if (typeof caseRepo.listByConversation !== "function") return;

  const siblingCases = await caseRepo.listByConversation(conversationId);
  for (const sibling of siblingCases) {
    if (sibling.id === keepCaseId || TERMINAL_CASE_STATUSES.includes(sibling.status)) {
      continue;
    }
    try {
      let siblingAgg = await caseRepo.findById(sibling.id);
      if (!siblingAgg || TERMINAL_CASE_STATUSES.includes(siblingAgg.case.status)) {
        continue;
      }
      try {
        await caseRepo.applyTransition({
          caseId: siblingAgg.case.id,
          expectedCaseVersion: siblingAgg.case.version,
          expectedWorkflowVersion: siblingAgg.workflowInstance.version,
          status: "CANCELLED",
          context: siblingAgg.case.context,
          currentState: siblingAgg.workflowInstance.currentState,
          expiresAt: null,
        });
      } catch {
        siblingAgg = await caseRepo.findById(sibling.id);
        if (!siblingAgg || TERMINAL_CASE_STATUSES.includes(siblingAgg.case.status)) {
          continue;
        }
        await caseRepo.applyTransition({
          caseId: siblingAgg.case.id,
          expectedCaseVersion: siblingAgg.case.version,
          expectedWorkflowVersion: siblingAgg.workflowInstance.version,
          status: "CANCELLED",
          context: siblingAgg.case.context,
          currentState: siblingAgg.workflowInstance.currentState,
          expiresAt: null,
        });
      }

      await caseRepo.setAssignedAgent(siblingAgg.case.id, null);
      await caseRepo.setAutomationEnabled(siblingAgg.case.id, false, {
        reason,
        changedBy: actorAgentId,
      });
      await caseRepo.appendEvent(siblingAgg.case.id, "CASE_CANCELLED", {
        reason,
        supersededByCaseId: keepCaseId,
        agentUserId: actorAgentId,
      });

      if (escalationRepo) {
        const siblingEsc = await escalationRepo.findByCaseId(siblingAgg.case.id);
        if (siblingEsc && siblingEsc.status !== "RESOLVED") {
          await escalationRepo.updateAssignment(siblingEsc.id, {
            assignedAgentId: null,
            status: "RESOLVED",
          });
        }
      }
    } catch (err) {
      logger.warn(
        { err, keepCaseId, siblingCaseId: sibling.id, reason },
        "no se pudo cancelar caso hermano huérfano durante handoff",
      );
    }
  }
}
