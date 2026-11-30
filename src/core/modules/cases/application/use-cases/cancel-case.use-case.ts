import { businessError, notFound } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import { ACTIVATABLE_CASE_STATUSES, type Case, type CaseStatus } from "../../domain/case.entity";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { EnqueueQualityReviewService } from "../../../quality/application/services/enqueue-quality-review.service";
import type { DrainDepartmentQueueService } from "../../../escalation/application/services/drain-department-queue.service";

const CANCELLABLE_STATUSES: CaseStatus[] = ["NEW", "ACTIVE", "PAUSED", "WAITING_USER"];

export type CancelCaseDeps = {
  caseRepo: CaseRepositoryPort;
  conversationRepo: ConversationRepositoryPort;
  logger: Logger;
  enqueueQualityReview?: EnqueueQualityReviewService;
  drainQueue?: DrainDepartmentQueueService;
};

/** docs/spec/02_STATE_MACHINE.md §2 — cancelacion explicita, cualquier estado activo -> CANCELLED. */
export class CancelCaseUseCase {
  constructor(private readonly deps: CancelCaseDeps) {}

  async execute(input: { caseId: string; reason: string }): Promise<Case> {
    const aggregate = await this.deps.caseRepo.findById(input.caseId);
    if (!aggregate) {
      throw notFound(`Caso ${input.caseId} no encontrado`);
    }
    if (!CANCELLABLE_STATUSES.includes(aggregate.case.status)) {
      throw businessError(`No se puede cancelar un caso en estado ${aggregate.case.status}`);
    }

    const wasActivatable = ACTIVATABLE_CASE_STATUSES.includes(aggregate.case.status);

    const result = await this.deps.caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: "CANCELLED",
      context: aggregate.case.context,
      currentState: aggregate.workflowInstance.currentState,
      expiresAt: null,
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_CANCELLED", { reason: input.reason });

    if (wasActivatable) {
      await this.deps.conversationRepo.setActiveCaseId(aggregate.case.conversationId, null);
    }

    if (this.deps.enqueueQualityReview) {
      void this.deps.enqueueQualityReview.tryAutoEnqueue(result.case).catch((err) => {
        this.deps.logger.warn(
          { err, caseId: result.case.id },
          "no se pudo encolar quality_review tras cancel",
        );
      });
    }

    this.deps.logger.info(
      { caseId: aggregate.case.id, previousStatus: aggregate.case.status, reason: input.reason },
      "caso cancelado explicitamente",
    );

    if (this.deps.drainQueue && (aggregate.case.departmentId || aggregate.case.assignedAgentId)) {
      void this.deps.drainQueue
        .drainAfterSlotReleased({
          departmentId: aggregate.case.departmentId,
          agentId: aggregate.case.assignedAgentId,
        })
        .catch((err) => {
          this.deps.logger.warn(
            { err, caseId: aggregate.case.id },
            "error al drenar cola tras cancelar caso",
          );
        });
    }

    return result.case;
  }
}
