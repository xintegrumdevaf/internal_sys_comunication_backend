import type { Logger } from "../../../../../shared/logging/logger";
import { TERMINAL_CASE_STATUSES } from "../../domain/case.entity";
import type { Conversation } from "../../../conversations/domain/conversation.entity";
import type { Message } from "../../../conversations/domain/message.entity";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { Department } from "../../../departments/domain/department.entity";
import { resolveGeneralDepartment } from "../../../departments/application/services/general-department.helper";
import type { EscalationService } from "../../../escalation/application/services/escalation.service";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import type { SystemSettingsService } from "../../../settings/application/services/system-settings.service";
import type { DepartmentResolverService } from "./department-resolver.service";

export type AiWaitingRescueDeps = {
  caseRepo: CaseRepositoryPort;
  conversationRepo: ConversationRepositoryPort;
  escalationService: EscalationService;
  departmentResolver: DepartmentResolverService;
  departmentRepo: DepartmentRepositoryPort;
  agentRepo?: AgentRepositoryPort;
  auditRepo?: AuditRepositoryPort;
  messageRepo?: MessageRepositoryPort;
  broadcaster?: RealtimeBroadcaster;
  settingsService?: SystemSettingsService;
  queueOverflowService?: { overflowStaleQueues: (now?: Date) => Promise<number> };
  drainQueue?: { drainAllActiveDepartments: () => Promise<number> };
  logger: Logger;
  checkIntervalMs?: number;
};

/**
 * Rescata periódicamente casos que quedaron esperando al cliente con IA
 * (`WAITING_USER`, por defecto >= 45 min) o atascados en `NEW`/`ACTIVE` (>= 5 min)
 * y los escala al departamento correspondiente con auto-asignación a asesor en turno,
 * sin enviar mensajes automáticos molestos al cliente por WhatsApp.
 */
export class AiWaitingRescueService {
  private timer: NodeJS.Timeout | null = null;
  private isRunning = false;

  constructor(private readonly deps: AiWaitingRescueDeps) {}

  start(): void {
    if (this.timer) return;
    const interval = this.deps.checkIntervalMs ?? 120_000;
    this.timer = setInterval(() => {
      void this.rescueStaleCases().catch((err) => {
        this.deps.logger.error({ err }, "error en ciclo de rescate de casos en espera con IA");
      });
    }, interval);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async rescueStaleCases(now: Date = new Date()): Promise<number> {
    if (this.isRunning) return 0;
    if (typeof this.deps.caseRepo.listStaleAiCases !== "function") return 0;

    this.isRunning = true;
    let rescuedCount = 0;

    try {
      const thresholds = this.deps.settingsService
        ? await this.deps.settingsService.getAiRescueThresholds()
        : { waitingMinutes: 15, stuckMinutes: 5 };

      const departments = await this.deps.departmentRepo.list();
      const departmentsById = new Map<string, Department>(
        departments.map((d) => [d.id, d]),
      );

      // Usamos el umbral mínimo configurado entre el global y los departamentos activos
      // para que la consulta SQL no omita áreas con tiempos más estrictos que el global.
      let minWaitingMinutes = thresholds.waitingMinutes;
      for (const dept of departments) {
        if (
          dept.active &&
          typeof dept.aiWaitingRescueMinutes === "number" &&
          dept.aiWaitingRescueMinutes >= 1 &&
          dept.aiWaitingRescueMinutes < minWaitingMinutes
        ) {
          minWaitingMinutes = dept.aiWaitingRescueMinutes;
        }
      }

      const waitingCutoff = new Date(now.getTime() - minWaitingMinutes * 60_000);
      const stuckCutoff = new Date(now.getTime() - thresholds.stuckMinutes * 60_000);

      const candidates = await this.deps.caseRepo.listStaleAiCases({
        waitingCutoff,
        stuckCutoff,
        limit: 50,
      });

      for (const candidate of candidates) {
        try {
          const rescued = await this.rescueSingleCase(
            candidate.id,
            thresholds,
            departmentsById,
            now,
          );
          if (rescued) rescuedCount += 1;
        } catch (err) {
          this.deps.logger.warn(
            { err, caseId: candidate.id, conversationId: candidate.conversationId },
            "error rescatando caso estancado con IA",
          );
        }
      }

      try {
        rescuedCount += await this.rescueOrphanClarifyConversations(
          now,
          thresholds,
          departmentsById,
        );
      } catch (err) {
        this.deps.logger.warn(
          { err },
          "error rescatando conversaciones abiertas sin caso activo tras CLARIFY",
        );
      }

      if (this.deps.queueOverflowService) {
        try {
          await this.deps.queueOverflowService.overflowStaleQueues(now);
        } catch (err) {
          this.deps.logger.warn({ err }, "error en desborde automático de colas sin asesores");
        }
      }

      if (this.deps.drainQueue) {
        try {
          await this.deps.drainQueue.drainAllActiveDepartments();
        } catch (err) {
          this.deps.logger.warn({ err }, "error en barrido periódico de drenaje de colas");
        }
      }

      return rescuedCount;
    } finally {
      this.isRunning = false;
    }
  }

  private async rescueSingleCase(
    caseId: string,
    thresholds: { waitingMinutes: number; stuckMinutes: number },
    departmentsById: Map<string, Department>,
    now: Date,
  ): Promise<boolean> {
    const aggregate = await this.deps.caseRepo.findById(caseId);
    if (!aggregate) return false;

    const currentCase = aggregate.case;
    if (TERMINAL_CASE_STATUSES.includes(currentCase.status)) return false;
    if (
      currentCase.status === "HUMAN_ACTIVE" ||
      currentCase.status === "ESCALATED" ||
      currentCase.status === "PAUSED"
    ) {
      return false;
    }
    if (currentCase.assignedAgentId !== null) return false;
    if (currentCase.context?.schedulingMetadata?.scheduledAt) return false;

    const autoState = await this.deps.caseRepo.getAutomationState(currentCase.id);
    if (autoState && !autoState.enabled) return false;

    const conv = await this.deps.conversationRepo.findById(currentCase.conversationId);
    if (!conv || conv.status === "resolved" || conv.status === "closed") {
      return false;
    }

    let departmentId = currentCase.departmentId;
    let departmentNeedsAssignment = false;
    if (!departmentId) {
      departmentId = await this.deps.departmentResolver.resolveDepartmentId(
        currentCase.workflowType,
      );
      if (!departmentId) {
        const general = await resolveGeneralDepartment(this.deps.departmentRepo);
        departmentId = general?.id ?? null;
      }
      departmentNeedsAssignment = Boolean(departmentId);
    }

    const dept = departmentId
      ? (departmentsById.get(departmentId) ?? (await this.deps.departmentRepo.findById(departmentId)))
      : null;

    const isStuck = currentCase.status === "NEW" || currentCase.status === "ACTIVE";
    const hasDepartmentCustomThreshold =
      !isStuck &&
      typeof dept?.aiWaitingRescueMinutes === "number" &&
      dept.aiWaitingRescueMinutes >= 1;
    const thresholdMinutes = isStuck
      ? thresholds.stuckMinutes
      : hasDepartmentCustomThreshold
        ? dept!.aiWaitingRescueMinutes!
        : thresholds.waitingMinutes;
    const elapsedMinutes = Math.max(
      1,
      Math.round((now.getTime() - currentCase.lastActivityAt.getTime()) / 60_000),
    );
    if (elapsedMinutes < thresholdMinutes) {
      return false;
    }

    if (departmentNeedsAssignment && departmentId) {
      await this.deps.caseRepo.applyTransition({
        caseId: currentCase.id,
        expectedCaseVersion: currentCase.version,
        expectedWorkflowVersion: aggregate.workflowInstance.version,
        status: currentCase.status,
        context: currentCase.context,
        currentState: aggregate.workflowInstance.currentState,
        departmentId,
        expiresAt: currentCase.expiresAt,
      });
    }

    const reason = isStuck ? "AI_STUCK_TIMEOUT" : "AI_WAITING_TIMEOUT";
    const escalated = await this.deps.escalationService.escalateExistingCase({
      caseId: currentCase.id,
      reason,
      priority: isStuck ? "high" : "normal",
    });

    if (escalated.case.status !== "ESCALATED" && escalated.case.status !== "HUMAN_ACTIVE") {
      this.deps.logger.warn(
        {
          caseId: currentCase.id,
          conversationId: conv.id,
          status: escalated.case.status,
          reason,
        },
        "rescate omitido: el caso no quedó en ESCALATED ni HUMAN_ACTIVE tras escalateExistingCase",
      );
      return false;
    }

    if (conv.status !== "open") {
      await this.deps.conversationRepo.setStatus(conv.id, "open");
    }

    const areaLabel = dept?.name ?? "el área correspondiente";
    const assignedAgentId = escalated.case.assignedAgentId;
    const assignedAgent =
      assignedAgentId && this.deps.agentRepo
        ? await this.deps.agentRepo.findById(assignedAgentId)
        : null;
    const thresholdSource = isStuck
      ? "global_stuck"
      : hasDepartmentCustomThreshold
        ? "department"
        : "global";

    const systemBody = isStuck
      ? `⏱️ Caso derivado automáticamente a ${areaLabel} por bloqueo en flujo de IA (${elapsedMinutes} min sin avanzar; umbral: ${thresholdMinutes} min).`
      : `⏱️ Caso derivado automáticamente a ${areaLabel} tras ${elapsedMinutes} min en espera de respuesta con IA (límite configurado: ${thresholdMinutes} min).`;

    if (this.deps.messageRepo) {
      const sysMessage = await this.deps.messageRepo.insertOutbound({
        conversationId: conv.id,
        author: "system",
        body: systemBody,
        caseId: escalated.case.id,
        status: "sent",
      });
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: conv.id,
        messageId: sysMessage.id,
        author: "system",
      });
    }

    await this.deps.caseRepo.appendEvent(currentCase.id, "CASE_AI_TIMEOUT_RESCUED", {
      reason,
      elapsedMinutes,
      thresholdMinutes,
      thresholdSource,
      departmentId,
      departmentName: dept?.name ?? null,
      assignedAgentId,
      assignedAgentName: assignedAgent?.name ?? null,
    });

    if (this.deps.auditRepo) {
      const assignmentDetail = assignedAgent
        ? ` y asignado automáticamente a ${assignedAgent.name}`
        : " (quedó en cola de espera sin asesor disponible)";
      const thresholdOriginLabel =
        thresholdSource === "department"
          ? `límite del departamento ${areaLabel}: ${thresholdMinutes} min`
          : `límite global: ${thresholdMinutes} min`;
      const summary = isStuck
        ? `Derivación automática por bloqueo en flujo de IA hacia ${areaLabel} tras ${elapsedMinutes} min sin avanzar (${thresholdOriginLabel})${assignmentDetail}.`
        : `Derivación automática desde espera con IA hacia ${areaLabel} tras ${elapsedMinutes} min sin respuesta (${thresholdOriginLabel})${assignmentDetail}.`;

      await this.deps.auditRepo.record({
        action: "CASE_AI_TIMEOUT_RESCUED",
        category: "operational",
        resourceType: "case",
        resourceId: currentCase.id,
        actorType: "system",
        actorId: null,
        departmentId,
        metadata: {
          reason,
          elapsedMinutes,
          thresholdMinutes,
          thresholdSource,
          departmentId,
          departmentName: dept?.name ?? null,
          assignedAgentId,
          assignedAgentName: assignedAgent?.name ?? null,
          conversationId: conv.id,
          workflowType: currentCase.workflowType,
          summary,
        },
      });
    }

    this.deps.logger.info(
      {
        caseId: currentCase.id,
        conversationId: conv.id,
        reason,
        elapsedMinutes,
        thresholdMinutes,
        thresholdSource,
        departmentId,
        assignedAgentId,
      },
      "caso rescatado automáticamente desde espera con IA y derivado a atención humana",
    );

    return true;
  }

  /**
   * Rescata conversaciones abiertas (`status = 'open'`) que quedaron sin caso activo
   * tras un `CLARIFY` de la IA (ej. "No logré comprender del todo tu solicitud...")
   * cuando el cliente no volvió a responder tras `waitingMinutes`.
   */
  private async rescueOrphanClarifyConversations(
    now: Date,
    thresholds: { waitingMinutes: number; stuckMinutes: number },
    departmentsById: Map<string, Department>,
  ): Promise<number> {
    if (!this.deps.messageRepo) return 0;
    if (typeof this.deps.conversationRepo.listStaleOpenWithoutCase !== "function") return 0;

    const cutoff = new Date(now.getTime() - thresholds.waitingMinutes * 60_000);
    const maxAgeCutoff = new Date(now.getTime() - 48 * 60 * 60_000);
    const candidates = await this.deps.conversationRepo.listStaleOpenWithoutCase({
      cutoff,
      maxAgeCutoff,
      limit: 30,
    });

    let count = 0;
    for (const conv of candidates) {
      try {
        const rescued = await this.rescueSingleOrphanClarify(
          conv,
          thresholds.waitingMinutes,
          departmentsById,
          now,
        );
        if (rescued) count += 1;
      } catch (err) {
        this.deps.logger.warn(
          { err, conversationId: conv.id },
          "error rescatando conversación huérfana tras CLARIFY",
        );
      }
    }
    return count;
  }

  private async rescueSingleOrphanClarify(
    conv: Conversation,
    waitingMinutes: number,
    departmentsById: Map<string, Department>,
    now: Date,
  ): Promise<boolean> {
    if (conv.status !== "open" || conv.activeCaseId !== null) return false;

    const existingCases = await this.deps.caseRepo.listByConversation(conv.id);
    const hasOpenCase = existingCases.some((c) => !TERMINAL_CASE_STATUSES.includes(c.status));
    if (hasOpenCase) return false;

    const rawMessages = await this.deps.messageRepo!.listByConversation(conv.id, { limit: 8 });
    const chronological = [...rawMessages].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
    const nonSystem = chronological.filter((m) => m.author !== "system");
    const lastMsg = nonSystem[nonSystem.length - 1];
    if (!lastMsg || !isClarifyAiMessage(lastMsg)) return false;

    const elapsedMinutes = Math.max(
      1,
      Math.round((now.getTime() - lastMsg.createdAt.getTime()) / 60_000),
    );
    if (elapsedMinutes < waitingMinutes) return false;

    const priorContextMessages = nonSystem.slice(0, -1).slice(-6);
    const inferred = await this.inferWorkflowForOrphanClarify(priorContextMessages);

    const triaged = await this.deps.escalationService.sendToTriage({
      conversationId: conv.id,
      reason: "AI_CLARIFY_TIMEOUT",
      correlationId: `rescue-clarify-${conv.id.slice(0, 8)}-${now.getTime()}`,
      departmentId: inferred.departmentId,
      workflowType: inferred.workflowType,
      priority: "normal",
    });

    const effectiveDeptId = triaged.case.departmentId;
    const dept = effectiveDeptId
      ? (departmentsById.get(effectiveDeptId) ?? (await this.deps.departmentRepo.findById(effectiveDeptId)))
      : null;
    const areaLabel = dept?.name ?? "el área correspondiente";
    const assignedAgentId = triaged.case.assignedAgentId;
    const assignedAgent =
      assignedAgentId && this.deps.agentRepo
        ? await this.deps.agentRepo.findById(assignedAgentId)
        : null;

    const systemBody = `⏱️ Caso derivado automáticamente a ${areaLabel} tras ${elapsedMinutes} min sin respuesta luego de solicitud de aclaración IA (límite configurado: ${waitingMinutes} min).`;

    const sysMessage = await this.deps.messageRepo!.insertOutbound({
      conversationId: conv.id,
      author: "system",
      body: systemBody,
      caseId: triaged.case.id,
      status: "sent",
    });
    this.deps.broadcaster?.publish({
      type: "MESSAGE_SENT",
      conversationId: conv.id,
      messageId: sysMessage.id,
      author: "system",
    });

    await this.deps.caseRepo.appendEvent(triaged.case.id, "CASE_AI_TIMEOUT_RESCUED", {
      reason: "AI_CLARIFY_TIMEOUT",
      elapsedMinutes,
      thresholdMinutes: waitingMinutes,
      thresholdSource: "global",
      departmentId: effectiveDeptId,
      departmentName: dept?.name ?? null,
      assignedAgentId,
      assignedAgentName: assignedAgent?.name ?? null,
    });

    if (this.deps.auditRepo) {
      const assignmentDetail = assignedAgent
        ? ` y asignado automáticamente a ${assignedAgent.name}`
        : " (quedó en cola de espera sin asesor disponible)";
      await this.deps.auditRepo.record({
        action: "CASE_AI_TIMEOUT_RESCUED",
        category: "operational",
        resourceType: "case",
        resourceId: triaged.case.id,
        actorType: "system",
        actorId: null,
        departmentId: effectiveDeptId,
        metadata: {
          reason: "AI_CLARIFY_TIMEOUT",
          elapsedMinutes,
          thresholdMinutes: waitingMinutes,
          thresholdSource: "global",
          departmentId: effectiveDeptId,
          departmentName: dept?.name ?? null,
          assignedAgentId,
          assignedAgentName: assignedAgent?.name ?? null,
          conversationId: conv.id,
          workflowType: triaged.case.workflowType,
          summary: `Derivación automática tras aclaración IA sin respuesta hacia ${areaLabel} (${elapsedMinutes} min; límite global: ${waitingMinutes} min)${assignmentDetail}.`,
        },
      });
    }

    this.deps.logger.info(
      {
        caseId: triaged.case.id,
        conversationId: conv.id,
        reason: "AI_CLARIFY_TIMEOUT",
        elapsedMinutes,
        thresholdMinutes: waitingMinutes,
        departmentId: effectiveDeptId,
        assignedAgentId,
      },
      "conversación huérfana tras CLARIFY rescatada y derivada a atención humana",
    );

    return true;
  }

  private async inferWorkflowForOrphanClarify(
    priorMessages: Message[],
  ): Promise<{ departmentId: string | null; workflowType?: string }> {
    const customerText = priorMessages
      .filter((m) => m.author === "customer")
      .map((m) => `${m.body ?? ""} ${m.caption ?? ""}`)
      .join(" ");
    const recentCombinedText = priorMessages
      .map((m) => `${m.body ?? ""} ${m.caption ?? ""}`)
      .join(" ");

    const isSupportCue =
      /sin internet|no tengo internet|luz roja|m[oó]dem|router|wifi|wi-fi|lento|cort[oó] el internet|sin se[nñ]al|fibra|clave/i.test(
        customerText,
      );
    if (isSupportCue) {
      const deptId = await this.deps.departmentResolver.resolveDepartmentId("SUPPORT_INTERNET");
      return {
        departmentId: deptId,
        workflowType: deptId ? "SUPPORT_INTERNET" : undefined,
      };
    }

    const isBillingCue =
      /transferencia|dep[oó]sito|comprobante|pago|pagar|cancelar|saldo|factura|deuda|suspensi[oó]n|falta de pago/i.test(
        customerText,
      ) ||
      /falta de pago|orden de suspensi[oó]n|regularizar su pago|valores pendientes/i.test(
        recentCombinedText,
      );
    if (isBillingCue) {
      const deptId = await this.deps.departmentResolver.resolveDepartmentId("BILLING_BALANCE");
      return {
        departmentId: deptId,
        workflowType: deptId ? "BILLING_BALANCE" : undefined,
      };
    }

    return { departmentId: null };
  }
}

function isClarifyAiMessage(message: Message): boolean {
  if (message.direction !== "outbound" || message.author !== "ai") return false;
  if (message.caption?.includes('"action":"CLARIFY"')) return true;
  const body = message.body ?? "";
  return (
    body.includes("No logré comprender del todo") ||
    body.includes("¿En qué te puedo ayudar") ||
    body.includes("¿Tienes algún inconveniente")
  );
}
