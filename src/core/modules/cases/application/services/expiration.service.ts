import { TERMINAL_CASE_STATUSES, type Case, type CaseStatus } from "../../domain/case.entity";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import type { Logger } from "../../../../../shared/logging/logger";
import type { EnqueueQualityReviewService } from "../../../quality/application/services/enqueue-quality-review.service";

/**
 * docs/spec/02_STATE_MACHINE.md §8: `case.expires_at = last_activity_at +
 * expiration_hours(workflow_type)`. Un caso EXPIRED no bloquea abrir un Case
 * nuevo del mismo workflow_type en la misma conversacion mas adelante.
 */
export class ExpirationService {
  constructor(
    private readonly caseRepo: CaseRepositoryPort,
    private readonly logger: Logger,
    private readonly enqueueQualityReview?: EnqueueQualityReviewService,
    private readonly auditRepo?: AuditRepositoryPort,
    private readonly messageRepo?: MessageRepositoryPort,
    private readonly broadcaster?: RealtimeBroadcaster,
  ) {}

  private async recordExpirationTrace(caseEntity: Case, lazy: boolean): Promise<void> {
    if (this.messageRepo) {
      const sysMsg = await this.messageRepo.insertOutbound({
        conversationId: caseEntity.conversationId,
        author: "system",
        body: "⌛ Caso cerrado automáticamente por expiración tras inactividad.",
        caseId: caseEntity.id,
        status: "sent",
      });
      this.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: caseEntity.conversationId,
        messageId: sysMsg.id,
        author: "system",
      });
    }
    await this.auditRepo?.record({
      action: "CASE_EXPIRED",
      category: "system",
      resourceType: "case",
      resourceId: caseEntity.id,
      actorType: "system",
      actorId: null,
      departmentId: caseEntity.departmentId,
      metadata: {
        reason: "TIMEOUT",
        workflowType: caseEntity.workflowType,
        departmentId: caseEntity.departmentId,
        mode: lazy ? "lazy" : "sweep",
      },
    });
  }

  isExpired(caseEntity: Case, now: Date = new Date()): boolean {
    const nonExpirableStatuses: readonly string[] = [
      ...TERMINAL_CASE_STATUSES,
      "HUMAN_ACTIVE",
      "SCHEDULED",
    ];
    if (
      nonExpirableStatuses.includes(caseEntity.status) ||
      Boolean(caseEntity.context.schedulingMetadata?.scheduledAt)
    ) {
      return false;
    }
    if (caseEntity.expiresAt !== null) {
      return caseEntity.expiresAt.getTime() <= now.getTime();
    }
    // docs/spec/02_STATE_MACHINE.md §2 row 33 + §8: si expiresAt es null (ej. caso escalado sin timer explícito),
    // vence por inactividad tras 24 horas (duración estándar en todos los workflows).
    const defaultExpirationMs = 24 * 60 * 60 * 1000;
    return now.getTime() - caseEntity.lastActivityAt.getTime() >= defaultExpirationMs;
  }

  /**
   * docs/spec/02_STATE_MACHINE.md §8: Expiración perezosa al leer un caso puntual.
   * Mueve a EXPIRED si está vencido por inactividad.
   */
  async expireCase(caseId: string, now: Date = new Date()): Promise<Case | null> {
    const aggregate = await this.caseRepo.findById(caseId);
    if (!aggregate || !this.isExpired(aggregate.case, now)) {
      return null;
    }

    const result = await this.caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: "EXPIRED",
      context: aggregate.case.context,
      currentState: aggregate.workflowInstance.currentState,
      expiresAt: null,
    });
    await this.caseRepo.appendEvent(aggregate.case.id, "CASE_EXPIRED", {});
    await this.recordExpirationTrace(result.case, true);
    this.logger.info(
      { caseId: aggregate.case.id, workflowType: aggregate.case.workflowType },
      "caso vencido por inactividad (expiracion perezosa)",
    );

    if (this.enqueueQualityReview) {
      void this.enqueueQualityReview.tryAutoEnqueue(result.case).catch((err) => {
        this.logger.warn(
          { err, caseId: result.case.id },
          "no se pudo encolar review de calidad tras expirar",
        );
      });
    }

    return result.case;
  }

  /**
   * Calculo perezoso + barrido: mueve a EXPIRED todos los casos vencidos en
   * estado no terminal. Se puede invocar desde un proceso periodico o al leer
   * un caso puntual (aqui se expone el barrido completo, la lectura puntual
   * puede llamar `isExpired` directamente sin tocar la base).
   */
  async expireDueCases(now: Date = new Date()): Promise<Case[]> {
    const candidates = await this.caseRepo.listAutomatableExpiring(now);
    const expired: Case[] = [];

    for (const candidate of candidates) {
      const aggregate = await this.caseRepo.findById(candidate.id);
      if (!aggregate || !this.isExpired(aggregate.case, now)) {
        continue;
      }

      const result = await this.caseRepo.applyTransition({
        caseId: aggregate.case.id,
        expectedCaseVersion: aggregate.case.version,
        expectedWorkflowVersion: aggregate.workflowInstance.version,
        status: "EXPIRED",
        context: aggregate.case.context,
        currentState: aggregate.workflowInstance.currentState,
        expiresAt: null,
      });
      await this.caseRepo.appendEvent(aggregate.case.id, "CASE_EXPIRED", {});
      await this.recordExpirationTrace(result.case, false);
      this.logger.info(
        { caseId: aggregate.case.id, workflowType: aggregate.case.workflowType },
        "caso vencido por inactividad",
      );
      expired.push(result.case);

      if (this.enqueueQualityReview) {
        void this.enqueueQualityReview.tryAutoEnqueue(result.case).catch((err) => {
          this.logger.warn(
            { err, caseId: result.case.id },
            "no se pudo encolar review de calidad tras expirar",
          );
        });
      }
    }

    if (candidates.length > 0) {
      this.logger.info(
        { candidateCount: candidates.length, expiredCount: expired.length },
        "barrido de expiracion de casos completado",
      );
    }

    return expired;
  }
}
