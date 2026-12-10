import { notFound } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import { TERMINAL_CASE_STATUSES, type Case } from "../../../cases/domain/case.entity";
import { emptyContextFor, type CaseContext } from "../../../cases/domain/contexts/case-context";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { WorkflowExecutionRepositoryPort } from "../../../cases/application/ports/workflow-execution.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { Escalation } from "../../domain/escalation.entity";
import type { EscalationRepositoryPort } from "../ports/escalation.repository.port";
import { type CaseSummaryBuilderService } from "./case-summary-builder.service";
import { businessReplyForReason } from "./business-reply-catalog";
import type { AutoAssignAgentService } from "./auto-assign-agent.service";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import { resolveGeneralDepartment } from "../../../departments/application/services/general-department.helper";

export type EscalationServiceDeps = {
  caseRepo: CaseRepositoryPort;
  escalationRepo: EscalationRepositoryPort;
  workflowExecutionRepo: WorkflowExecutionRepositoryPort;
  conversationRepo: ConversationRepositoryPort;
  departmentRepo: DepartmentRepositoryPort;
  summaryBuilder: CaseSummaryBuilderService;
  logger: Logger;
  broadcaster?: RealtimeBroadcaster;
  /**
   * docs/spec/06_BACKEND_GAPS.md §2 — si se provee, cada escalacion con
   * departamento resuelto (nunca el pool de triage) intenta auto-asignarse
   * a un agente humano disponible del departamento. Opcional para no
   * romper construcciones existentes de EscalationService en tests.
   */
  autoAssign?: AutoAssignAgentService;
  auditRepo?: AuditRepositoryPort;
  messageRepo?: MessageRepositoryPort;
};

/**
 * Política de errores → ESCALATED + automation off + fila escalation
 * (docs/spec/02_STATE_MACHINE.md §5 + §10, 03_API_CONTRACT.md §D).
 */
export class EscalationService {
  constructor(private readonly deps: EscalationServiceDeps) {}

  /**
   * Persiste la fila `escalation` + summary si aún no existe.
   * No cambia el status del caso (útil tras AdvanceCase que ya pasó a ESCALATED).
   */
  async ensureEscalationRecord(input: {
    caseId: string;
    reason: string;
    priority?: "low" | "normal" | "high" | "urgent";
    correlationId?: string;
  }): Promise<{ escalation: Escalation; caseEntity: Case }> {
    const log = this.deps.logger.child({
      correlationId: input.correlationId,
      caseId: input.caseId,
    });
    const existing = await this.deps.escalationRepo.findByCaseId(input.caseId);
    const aggregate = await this.deps.caseRepo.findById(input.caseId);
    if (!aggregate) {
      throw notFound(`Caso ${input.caseId} no encontrado`);
    }
    if (existing) {
      const autoState = await this.deps.caseRepo.getAutomationState(aggregate.case.id);
      if (autoState?.enabled !== false) {
        await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
          reason: input.reason,
        });
      }
      const reopened = await this.reopenPendingEscalationIfNeeded(aggregate.case, existing);
      if (reopened) return reopened;
      return { escalation: existing, caseEntity: aggregate.case };
    }

    await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
      reason: input.reason,
    });
    const result = await this.persistEscalation(aggregate.case, input.reason, input.priority ?? "normal");
    log.info(
      { escalationId: result.escalation.id, reason: input.reason },
      "registro de escalacion persistido",
    );
    return result;
  }

  /**
   * Escala un caso existente (error técnico no recuperable / ESCALATED del motor).
   * Idempotente si ya existe fila `escalation` para el caseId.
   */
  async escalateExistingCase(input: {
    caseId: string;
    reason: string;
    priority?: "low" | "normal" | "high" | "urgent";
    correlationId?: string;
  }): Promise<{ case: Case; escalation: Escalation; customerMessage: string }> {
    const { caseRepo, escalationRepo, conversationRepo } = this.deps;
    const log = this.deps.logger.child({
      correlationId: input.correlationId,
      caseId: input.caseId,
    });
    const aggregate = await caseRepo.findById(input.caseId);
    if (!aggregate) {
      throw notFound(`Caso ${input.caseId} no encontrado`);
    }

    const existing = await escalationRepo.findByCaseId(input.caseId);
    const alreadyInHumanFlow =
      aggregate.case.status === "ESCALATED" || aggregate.case.status === "HUMAN_ACTIVE";
    if (existing && alreadyInHumanFlow) {
      const autoState = await caseRepo.getAutomationState(aggregate.case.id);
      if (autoState?.enabled !== false) {
        await caseRepo.setAutomationEnabled(aggregate.case.id, false, { reason: input.reason });
      }
      await conversationRepo.setActiveCaseId(aggregate.case.conversationId, aggregate.case.id);
      const reopened = await this.reopenPendingEscalationIfNeeded(aggregate.case, existing);
      const effectiveCase = reopened ? reopened.caseEntity : aggregate.case;
      const effectiveEscalation = reopened ? reopened.escalation : existing;
      const department = effectiveCase.departmentId
        ? await this.deps.departmentRepo.findById(effectiveCase.departmentId)
        : null;
      return {
        case: effectiveCase,
        escalation: effectiveEscalation,
        customerMessage: businessReplyForReason(input.reason, department?.slug ?? null),
      };
    }

    let caseEntity = aggregate.case;
    if (!alreadyInHumanFlow) {
      const transitioned = await caseRepo.applyTransition({
        caseId: aggregate.case.id,
        expectedCaseVersion: aggregate.case.version,
        expectedWorkflowVersion: aggregate.workflowInstance.version,
        status: "ESCALATED",
        context: aggregate.case.context,
        currentState: aggregate.workflowInstance.currentState,
        expiresAt: null,
      });
      caseEntity = transitioned.case;
      await caseRepo.appendEvent(caseEntity.id, "CASE_ESCALATED", { reason: input.reason });
    }

    await caseRepo.setAutomationEnabled(caseEntity.id, false, { reason: input.reason });
    await conversationRepo.setActiveCaseId(caseEntity.conversationId, caseEntity.id);

    const department = caseEntity.departmentId
      ? await this.deps.departmentRepo.findById(caseEntity.departmentId)
      : null;
    const customerMessage = businessReplyForReason(input.reason, department?.slug ?? null);

    // Se calcula el mensaje/evento ANTES del auto-assign (usa el status
    // ESCALATED "puro" para el catalogo de respuestas); el resultado que se
    // devuelve si usa el caso ya actualizado (puede quedar HUMAN_ACTIVE).
    const conv = await conversationRepo.findById(caseEntity.conversationId);
    if (conv && (conv.status === "resolved" || conv.status === "closed")) {
      await conversationRepo.setStatus(conv.id, "open");
    }
    this.deps.broadcaster?.publish({
      type: "CASE_ESCALATED",
      caseId: caseEntity.id,
      conversationId: caseEntity.conversationId,
      departmentId: caseEntity.departmentId,
      at: new Date().toISOString(),
      customerName: conv?.waProfileName ?? null,
      customerPhone: conv?.waPhone ?? null,
      reason: input.reason ?? null,
    });

    if (existing) {
      const effectiveDepartment =
        department ?? (await resolveGeneralDepartment(this.deps.departmentRepo));
      const effectiveDepartmentId = caseEntity.departmentId ?? effectiveDepartment?.id ?? null;
      const reopened = await escalationRepo.updateAssignment(existing.id, {
        assignedAgentId: null,
        status: "PENDING",
        departmentId: effectiveDepartmentId,
      });
      if (effectiveDepartment) {
        const autoAssigned = await this.tryAutoAssign(caseEntity, reopened, effectiveDepartment.id);
        if (autoAssigned) {
          log.warn(
            { escalationId: autoAssigned.escalation.id, reason: input.reason },
            "caso reactivado vuelto a escalar y auto-asignado",
          );
          return {
            case: autoAssigned.caseEntity,
            escalation: autoAssigned.escalation,
            customerMessage,
          };
        }
      }
      log.warn(
        { escalationId: reopened.id, reason: input.reason },
        "caso reactivado vuelto a escalar en cola pendiente",
      );
      await this.recordQueueSystemMessage(
        caseEntity,
        effectiveDepartment?.name ?? null,
        input.reason,
      );
      return { case: caseEntity, escalation: reopened, customerMessage };
    }

    const persisted = await this.persistEscalation(caseEntity, input.reason, input.priority ?? "normal");
    log.warn(
      { escalationId: persisted.escalation.id, reason: input.reason },
      "caso escalado con resumen estructurado",
    );
    return { case: persisted.caseEntity, escalation: persisted.escalation, customerMessage };
  }

  /**
   * Enruta casos no clasificados o de fallback al departamento General (cuando existe)
   * como `GENERAL_INQUIRY` con auto-asignación habilitada; solo cae al pool sin
   * departamento (`UNCLASSIFIED`) si no existe ningún departamento General activo.
   */
  async sendToTriage(input: {
    conversationId: string;
    reason: string;
    correlationId: string;
    departmentId?: string | null;
    workflowType?: string;
    priority?: "low" | "normal" | "high" | "urgent";
    suppressQueueSystemMessage?: boolean;
  }): Promise<{ case: Case; escalation: Escalation; customerMessage: string }> {
    const { caseRepo, conversationRepo, departmentRepo } = this.deps;
    const log = this.deps.logger.child({
      correlationId: input.correlationId,
      conversationId: input.conversationId,
    });

    if (typeof caseRepo.listByConversation === "function") {
      const existingCases = await caseRepo.listByConversation(input.conversationId);
      const openCases = existingCases.filter(
        (c) => !TERMINAL_CASE_STATUSES.includes(c.status) && c.status !== "PAUSED",
      );
      if (openCases.length > 0) {
        const conv = await conversationRepo.findById(input.conversationId);
        const reusable =
          (conv?.activeCaseId ? openCases.find((c) => c.id === conv.activeCaseId) : undefined) ??
          openCases.find((c) => Boolean(c.assignedAgentId)) ??
          openCases.find((c) => c.status === "HUMAN_ACTIVE" || c.status === "ESCALATED") ??
          openCases[0];

        if (reusable) {
          if (
            input.departmentId &&
            reusable.departmentId === null &&
            reusable.status !== "HUMAN_ACTIVE" &&
            reusable.status !== "ESCALATED"
          ) {
            const agg = await caseRepo.findById(reusable.id);
            if (agg) {
              await caseRepo.applyTransition({
                caseId: agg.case.id,
                expectedCaseVersion: agg.case.version,
                expectedWorkflowVersion: agg.workflowInstance.version,
                status: agg.case.status,
                context: agg.case.context,
                currentState: agg.workflowInstance.currentState,
                departmentId: input.departmentId,
                expiresAt: agg.case.expiresAt,
              });
            }
          }
          log.info(
            { reusedCaseId: reusable.id, status: reusable.status, reason: input.reason },
            "sendToTriage reutiliza caso abierto existente para evitar duplicados",
          );
          return this.escalateExistingCase({
            caseId: reusable.id,
            reason: input.reason,
            priority: input.priority,
            correlationId: input.correlationId,
          });
        }
      }
    }

    const resolvedGeneral = !input.departmentId
      ? await resolveGeneralDepartment(departmentRepo)
      : null;
    const targetDepartmentId = input.departmentId ?? resolvedGeneral?.id ?? null;
    const routedToGeneralFallback = !input.departmentId && Boolean(resolvedGeneral);
    const workflowType =
      input.workflowType ?? (routedToGeneralFallback ? "GENERAL_INQUIRY" : "UNCLASSIFIED");
    const knownWorkflowTypes = new Set<CaseContext["workflowType"]>([
      "SUPPORT_INTERNET",
      "BILLING_BALANCE",
      "SALES",
      "SALES_PACKAGES",
      "HOME_RELOCATION",
      "UNCLASSIFIED",
      "GENERAL_INQUIRY",
    ]);
    const contextWorkflowType: CaseContext["workflowType"] = knownWorkflowTypes.has(
      workflowType as CaseContext["workflowType"],
    )
      ? (workflowType as CaseContext["workflowType"])
      : "GENERAL_INQUIRY";

    const aggregate = await caseRepo.create({
      conversationId: input.conversationId,
      workflowType,
      departmentId: targetDepartmentId,
      context: emptyContextFor(contextWorkflowType),
      initialState: "TRIAGE",
      expiresAt: null,
    });

    const transitioned = await caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: "ESCALATED",
      context: aggregate.case.context,
      currentState: "TRIAGE",
      expiresAt: null,
    });

    await caseRepo.setAutomationEnabled(transitioned.case.id, false, { reason: input.reason });
    await caseRepo.appendEvent(transitioned.case.id, "CASE_ESCALATED", {
      reason: input.reason,
      triage: true,
      routedToGeneral: routedToGeneralFallback,
      correlationId: input.correlationId,
    });
    await conversationRepo.setActiveCaseId(input.conversationId, null);

    const { escalation, caseEntity } = await this.persistEscalation(
      transitioned.case,
      input.reason,
      input.priority ?? "normal",
      { suppressQueueSystemMessage: input.suppressQueueSystemMessage },
    );
    const customerMessage = routedToGeneralFallback
      ? businessReplyForReason(input.reason, resolvedGeneral?.slug ?? null)
      : businessReplyForReason("TRIAGE");

    log.info(
      {
        caseId: transitioned.case.id,
        escalationId: escalation.id,
        departmentId: targetDepartmentId,
        workflowType,
      },
      routedToGeneralFallback
        ? "caso no clasificado derivado automáticamente a departamento General"
        : "caso enviado al pool de triage / cola de departamento",
    );
    const conv = await conversationRepo.findById(input.conversationId);
    if (conv && (conv.status === "resolved" || conv.status === "closed")) {
      await conversationRepo.setStatus(conv.id, "open");
    }
    this.deps.broadcaster?.publish({
      type: "CASE_ESCALATED",
      caseId: transitioned.case.id,
      conversationId: input.conversationId,
      departmentId: targetDepartmentId,
      at: new Date().toISOString(),
      customerName: conv?.waProfileName ?? null,
      customerPhone: conv?.waPhone ?? null,
      reason: input.reason ?? null,
    });
    return { case: caseEntity, escalation, customerMessage };
  }

  customerMessageFor(reason: string, departmentSlug?: string | null): string {
    return businessReplyForReason(reason, departmentSlug);
  }

  private async persistEscalation(
    caseEntity: Case,
    reason: string,
    priority: "low" | "normal" | "high" | "urgent",
    options?: { suppressQueueSystemMessage?: boolean },
  ): Promise<{ escalation: Escalation; caseEntity: Case }> {
    const executions = await this.deps.workflowExecutionRepo.listByCase(caseEntity.id);
    const events = await this.deps.caseRepo.listEvents(caseEntity.id);
    const department = caseEntity.departmentId
      ? await this.deps.departmentRepo.findById(caseEntity.departmentId)
      : await resolveGeneralDepartment(this.deps.departmentRepo);
    const effectiveDepartmentId = caseEntity.departmentId ?? department?.id ?? null;

    const summary = this.deps.summaryBuilder.build({
      caseEntity,
      reason,
      executions,
      events,
      departmentSlug: department?.slug ?? null,
    });

    let escalation = await this.deps.escalationRepo.create({
      caseId: caseEntity.id,
      departmentId: effectiveDepartmentId,
      priority,
      reason,
      summary,
      assignedAgentId: caseEntity.assignedAgentId,
    });

    if (caseEntity.assignedAgentId) {
      escalation = await this.deps.escalationRepo.updateAssignment(escalation.id, {
        assignedAgentId: caseEntity.assignedAgentId,
        status: "ASSIGNED",
        departmentId: effectiveDepartmentId,
      });
      return { escalation, caseEntity };
    }

    if (department) {
      const autoAssigned = await this.tryAutoAssign(caseEntity, escalation, department.id);
      if (autoAssigned) return autoAssigned;
    }

    if (!options?.suppressQueueSystemMessage) {
      await this.recordQueueSystemMessage(caseEntity, department?.name ?? null, reason);
    }

    return { escalation, caseEntity };
  }

  private async recordQueueSystemMessage(
    caseEntity: Case,
    departmentName: string | null,
    reason: string,
  ): Promise<void> {
    if (!this.deps.messageRepo) return;
    const cleanReason = reason.trim() || "Escalación automática";
    const body = departmentName
      ? `📥 Caso derivado a la cola del área ${departmentName} (pendiente de asignación). Motivo: ${cleanReason}`
      : `📥 Caso enviado al pool de triage (pendiente de clasificación). Motivo: ${cleanReason}`;
    const sysMsg = await this.deps.messageRepo.insertOutbound({
      conversationId: caseEntity.conversationId,
      author: "system",
      body,
      caseId: caseEntity.id,
      status: "sent",
    });
    this.deps.broadcaster?.publish({
      type: "MESSAGE_SENT",
      conversationId: caseEntity.conversationId,
      messageId: sysMsg.id,
      author: "system",
    });
  }

  private async reopenPendingEscalationIfNeeded(
    caseEntity: Case,
    existing: Escalation,
  ): Promise<{ escalation: Escalation; caseEntity: Case } | null> {
    if (
      existing.status === "PENDING" ||
      caseEntity.status !== "ESCALATED" ||
      caseEntity.assignedAgentId
    ) {
      return null;
    }

    const department = caseEntity.departmentId
      ? await this.deps.departmentRepo.findById(caseEntity.departmentId)
      : await resolveGeneralDepartment(this.deps.departmentRepo);
    const reopened = await this.deps.escalationRepo.updateAssignment(existing.id, {
      assignedAgentId: null,
      status: "PENDING",
      departmentId: caseEntity.departmentId ?? department?.id ?? null,
    });
    if (department) {
      const autoAssigned = await this.tryAutoAssign(caseEntity, reopened, department.id);
      if (autoAssigned) return autoAssigned;
    }
    await this.recordQueueSystemMessage(caseEntity, department?.name ?? null, existing.reason);
    return { escalation: reopened, caseEntity };
  }

  /**
   * docs/spec/06_BACKEND_GAPS.md §2 — algoritmo de asignacion automatica.
   * Nunca se aplica al pool de triage (`department` es null ahi) — ese
   * sigue requiriendo clasificacion humana por manager/admin.
   */
  private async tryAutoAssign(
    caseEntity: Case,
    escalation: Escalation,
    departmentId: string,
  ): Promise<{ escalation: Escalation; caseEntity: Case } | null> {
    if (!this.deps.autoAssign) return null;
    const log = this.deps.logger.child({ caseId: caseEntity.id, departmentId });

    const agent = await this.deps.autoAssign.pickAgentForDepartment(departmentId);
    if (!agent) {
      const diagnostic =
        typeof this.deps.autoAssign.diagnoseDepartmentAvailability === "function"
          ? await this.deps.autoAssign.diagnoseDepartmentAvailability(departmentId)
          : null;
      log.info(
        { evaluatedAgents: diagnostic?.evaluatedAgents ?? [] },
        "sin agentes disponibles para auto-asignacion; queda pendiente en el pool",
      );
      if (this.deps.auditRepo) {
        const dept = await this.deps.departmentRepo.findById(departmentId);
        await this.deps.auditRepo.record({
          action: "CASE_AUTO_ASSIGN_SKIPPED",
          category: "operational",
          resourceType: "case",
          resourceId: caseEntity.id,
          actorType: "system",
          actorId: null,
          departmentId,
          metadata: {
            departmentId,
            departmentName: dept?.name ?? null,
            maxConcurrency: diagnostic?.maxConcurrency ?? null,
            evaluatedCount: diagnostic?.evaluatedAgents.length ?? 0,
            summaryText:
              diagnostic?.summaryText ?? "Sin asesores disponibles en el departamento",
            evaluatedAgents:
              diagnostic?.evaluatedAgents.map((item) => ({
                agentId: item.agentId,
                agentName: item.agentName,
                reasonCode: item.reasonCode,
                reasonLabel: item.reasonLabel,
                activeCases: item.activeCases,
                maxConcurrency: item.maxConcurrency,
              })) ?? [],
          },
        });
      }
      return null;
    }

    const aggregateBeforeClaim = await this.deps.caseRepo.findById(caseEntity.id);
    if (aggregateBeforeClaim && aggregateBeforeClaim.case.assignedAgentId) {
      return null;
    }

    let expectedCaseVersion = aggregateBeforeClaim?.case.version ?? caseEntity.version;
    if (typeof this.deps.caseRepo.claimUnassignedAgent === "function") {
      const nextVersion = await this.deps.caseRepo.claimUnassignedAgent(
        caseEntity.id,
        agent.id,
        expectedCaseVersion,
      );
      if (nextVersion === null) {
        log.info("el caso ya fue tomado por otro agente durante tryAutoAssign");
        return null;
      }
      expectedCaseVersion = nextVersion;
    } else {
      await this.deps.caseRepo.setAssignedAgent(caseEntity.id, agent.id);
    }

    let updatedCase = caseEntity;
    if (caseEntity.status === "ESCALATED") {
      const aggregate = await this.deps.caseRepo.findById(caseEntity.id);
      if (aggregate) {
        const transitioned = await this.deps.caseRepo.applyTransition({
          caseId: caseEntity.id,
          expectedCaseVersion,
          expectedWorkflowVersion: aggregate.workflowInstance.version,
          status: "HUMAN_ACTIVE",
          context: aggregate.case.context,
          currentState: aggregate.workflowInstance.currentState,
          expiresAt: aggregate.case.expiresAt,
        });
        updatedCase = transitioned.case;
      }
    } else {
      const fresh = await this.deps.caseRepo.findById(caseEntity.id);
      if (fresh) updatedCase = fresh.case;
    }

    const updatedEscalation = await this.deps.escalationRepo.updateAssignment(escalation.id, {
      assignedAgentId: agent.id,
      status: "ASSIGNED",
    });

    const existingAutoState = await this.deps.caseRepo.getAutomationState(caseEntity.id);
    const preservedReason =
      existingAutoState?.disabledReason &&
      existingAutoState.disabledReason !== "AUTO_ASSIGNED"
        ? existingAutoState.disabledReason
        : "AUTO_ASSIGNED";

    await this.deps.caseRepo.setAutomationEnabled(caseEntity.id, false, {
      reason: preservedReason,
    });
    await this.deps.caseRepo.appendEvent(caseEntity.id, "AUTOMATION_DISABLED", {
      reason: preservedReason,
    });
    await this.deps.conversationRepo.setActiveCaseId(caseEntity.conversationId, caseEntity.id);
    const conv = await this.deps.conversationRepo.findById(caseEntity.conversationId);
    if (conv && (conv.status === "resolved" || conv.status === "closed")) {
      await this.deps.conversationRepo.setStatus(conv.id, "open");
    }
    this.deps.broadcaster?.publish({
      type: "AUTOMATION_DISABLED",
      caseId: caseEntity.id,
      conversationId: caseEntity.conversationId,
    });

    const dept = await this.deps.departmentRepo.findById(departmentId);
    const deptLabel = dept?.name ?? "el área correspondiente";

    await this.deps.caseRepo.appendEvent(caseEntity.id, "HUMAN_ASSIGNED", {
      agentUserId: agent.id,
      via: "auto_assign",
    });

    if (this.deps.messageRepo) {
      const reasonSuffix =
        preservedReason && preservedReason !== "AUTO_ASSIGNED"
          ? ` (motivo: ${preservedReason})`
          : "";
      const sysMsg = await this.deps.messageRepo.insertOutbound({
        conversationId: caseEntity.conversationId,
        author: "system",
        body: `🤖 Caso asignado automáticamente a ${agent.name} (${deptLabel}) por disponibilidad en turno${reasonSuffix}.`,
        caseId: caseEntity.id,
        status: "sent",
      });
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: caseEntity.conversationId,
        messageId: sysMsg.id,
        author: "system",
      });
    }

    await this.deps.auditRepo?.record({
      action: "CASE_AUTO_ASSIGNED",
      category: "operational",
      resourceType: "case",
      resourceId: caseEntity.id,
      actorType: "system",
      actorId: null, // sistema, no un agente humano (docs/spec/06_BACKEND_GAPS.md §2)
      departmentId,
      metadata: {
        assignedAgentId: agent.id,
        assignedAgentName: agent.name,
        departmentId,
        departmentName: dept?.name ?? null,
        reason: preservedReason !== "AUTO_ASSIGNED" ? preservedReason : "auto_assign",
        via: "auto_assign",
      },
    });
    this.deps.broadcaster?.publish({
      type: "HUMAN_ASSIGNED",
      caseId: caseEntity.id,
      agentUserId: agent.id,
      conversationId: caseEntity.conversationId,
      customerName: conv?.waProfileName ?? null,
      customerPhone: conv?.waPhone ?? null,
    });

    log.info({ agentId: agent.id }, "caso auto-asignado a agente humano");
    return { escalation: updatedEscalation, caseEntity: updatedCase };
  }
}
