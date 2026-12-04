import { TERMINAL_CASE_STATUSES } from "../../domain/case.entity";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { Interpretation } from "../ports/interpretation.port";
import type { Logger } from "../../../../../shared/logging/logger";
import { mapIntentToWorkflowType } from "./intent-workflow-mapper";
import { confidenceThreshold } from "./confidence-threshold";
import { ExpirationService } from "./expiration.service";
import type { DepartmentRoutingService } from "../../../departments/application/services/department-routing.service";

export type ArbitrationDecision =
  | { action: "CONTINUE_ACTIVE"; caseId: string }
  | { action: "CANCEL_ACTIVE"; caseId: string }
  | {
    action: "ACTIVATE";
    workflowType: string;
    /** Caso `PAUSED` no expirado del `workflowType` destino a reanudar, o null para crear uno nuevo. */
    resumeCaseId: string | null;
    /** Caso activo actual que hay que pausar antes de activar el destino, o null si no habia ninguno. */
    pauseCaseId: string | null;
  }
  | { action: "CLARIFY" }
  | { action: "REQUEST_HUMAN"; caseId: string | null; departmentId?: string | null; reason?: string };

/**
 * docs/spec/02_STATE_MACHINE.md §4 + §7 — un solo caso automatizado activo
 * por conversacion. Servicio de solo lectura/decision: nunca escribe.
 */
export class CaseArbitrationService {
  private readonly expirationService: ExpirationService;

  constructor(
    private readonly caseRepo: CaseRepositoryPort,
    logger: Logger,
    private readonly routingService?: DepartmentRoutingService,
  ) {
    this.expirationService = new ExpirationService(caseRepo, logger);
  }

  async decide(input: { conversationId: string; interpretation: Interpretation }): Promise<ArbitrationDecision> {
    const { conversationId, interpretation } = input;

    const dynamicRouting = this.routingService
      ? await this.routingService.resolveByIntent(interpretation.intent)
      : null;

    if (interpretation.type === "REQUEST_HUMAN") {
      const active = await this.caseRepo.findActiveByConversation(conversationId);
      const pendingHuman = active ? null : await this.findPendingHumanCase(conversationId);
      const fallbackDepartmentId =
        dynamicRouting?.departmentId ?? (await this.resolveFallbackDepartmentId(interpretation.intent));
      return {
        action: "REQUEST_HUMAN",
        caseId: active?.case.id ?? pendingHuman?.id ?? null,
        ...(fallbackDepartmentId ? { departmentId: fallbackDepartmentId } : {}),
        ...(dynamicRouting?.label ? { reason: dynamicRouting.label } : {}),
      };
    }

    if (interpretation.type === "UNCLEAR") {
      return { action: "CLARIFY" };
    }

    const targetWorkflowType = dynamicRouting?.workflowType || mapIntentToWorkflowType(interpretation.intent);
    const activeAggregate = await this.caseRepo.findActiveByConversation(conversationId);
    const meetsConfidence = interpretation.confidence >= confidenceThreshold(interpretation.intent);

    // Si el enrutamiento está configurado expresamente como human_direct,
    // o si el intent no tiene workflowType automatizado asignado (ej: support.service_cancellation, general.complaint)
    // pero la intención fue comprendida con suficiente confianza:
    // NO forzar CLARIFY; derivar directamente a atención humana / departamento correspondiente.
    const isHumanDirect = dynamicRouting?.handlingMode === "human_direct";
    const isIntentWithoutWorkflow = !targetWorkflowType && Boolean(interpretation.intent) && interpretation.intent !== "unknown";

    if (meetsConfidence && (isHumanDirect || isIntentWithoutWorkflow)) {
      const reason = dynamicRouting?.label || interpretation.intent;
      const pendingHuman = activeAggregate ? null : await this.findPendingHumanCase(conversationId);
      const fallbackDepartmentId =
        dynamicRouting?.departmentId ?? (await this.resolveFallbackDepartmentId(interpretation.intent));
      return {
        action: "REQUEST_HUMAN",
        caseId: activeAggregate?.case.id ?? pendingHuman?.id ?? null,
        ...(fallbackDepartmentId ? { departmentId: fallbackDepartmentId } : {}),
        ...(reason ? { reason } : {}),
      };
    }

    if (activeAggregate) {
      const activeCase = activeAggregate.case;

      if (interpretation.type === "CANCEL") {
        return { action: "CANCEL_ACTIVE", caseId: activeCase.id };
      }

      if (interpretation.type === "DENY") {
        const currentState = activeAggregate.workflowInstance.currentState;
        const allowsGracefulDenial =
          currentState === "WAITING_USER_UPGRADE" ||
          currentState === "WAITING_USER_SPECIALIST" ||
          currentState === "WAITING_USER_INQUIRY" ||
          currentState === "WAITING_USER_DIAGNOSTIC";
        if (allowsGracefulDenial) {
          return { action: "CONTINUE_ACTIVE", caseId: activeCase.id };
        }
        return { action: "REQUEST_HUMAN", caseId: activeCase.id };
      }

      if (
        interpretation.type === "CONTINUE" ||
        interpretation.type === "ANSWER" ||
        interpretation.type === "CONFIRM"
      ) {
        return { action: "CONTINUE_ACTIVE", caseId: activeCase.id };
      }

      if (targetWorkflowType && targetWorkflowType === activeCase.workflowType) {
        return { action: "CONTINUE_ACTIVE", caseId: activeCase.id };
      }

      // Solo un NEW_INTENT o CHANGE_TOPIC explícito de alta confianza hacia un workflowType distinto
      // pausa el caso activo y activa el nuevo flujo.
      if (
        (interpretation.type === "NEW_INTENT" || interpretation.type === "CHANGE_TOPIC") &&
        targetWorkflowType &&
        targetWorkflowType !== activeCase.workflowType &&
        meetsConfidence
      ) {
        const resumeCaseId = await this.findResumableCaseId(conversationId, targetWorkflowType);
        return {
          action: "ACTIVATE",
          workflowType: targetWorkflowType,
          resumeCaseId,
          pauseCaseId: activeCase.id,
        };
      }

      // §7: baja confianza con caso activo → continuar ese caso (no pausar/crear).
      if (!meetsConfidence) {
        return { action: "CONTINUE_ACTIVE", caseId: activeCase.id };
      }

      return { action: "CLARIFY" };
    }

    if (!targetWorkflowType || !meetsConfidence) {
      return { action: "CLARIFY" };
    }

    // Si la conversación ya tiene un caso escalado o en atención humana no expirado:
    // - Si tiene un agente asignado (assignedAgentId) o esta en HUMAN_ACTIVE, mantener atencion humana.
    // - Si esta en ESCALATED sin agente asignado (pool/triage sin reclamar), y llega un NEW_INTENT valido
    //   con alta confianza, permitir activar el workflow automatizado para recopilar la informacion del cliente.
    const pendingHumanCase = await this.findPendingHumanCase(conversationId);
    if (pendingHumanCase) {
      return { action: "REQUEST_HUMAN", caseId: pendingHumanCase.id };
    }

    const resumeCaseId = await this.findResumableCaseId(conversationId, targetWorkflowType);
    return { action: "ACTIVATE", workflowType: targetWorkflowType, resumeCaseId, pauseCaseId: null };
  }

  private async findPendingHumanCase(conversationId: string) {
    const allCases = await this.caseRepo.listByConversation(conversationId);
    return (
      allCases.find(
        (c) =>
          !TERMINAL_CASE_STATUSES.includes(c.status) &&
          !this.expirationService.isExpired(c) &&
          (c.status === "HUMAN_ACTIVE" || c.status === "ESCALATED" || Boolean(c.assignedAgentId)),
      ) ?? null
    );
  }

  private async resolveFallbackDepartmentId(intent: string): Promise<string | undefined> {
    if (!this.routingService) return undefined;
    const prefix = intent.split(".")[0]?.toLowerCase();
    const familyWorkflow =
      prefix === "billing"
        ? "BILLING_BALANCE"
        : prefix === "support"
          ? "SUPPORT_INTERNET"
          : prefix === "sales"
            ? "SALES"
            : null;
    if (!familyWorkflow) return undefined;
    const deptId = await this.routingService.resolveDepartmentId(familyWorkflow);
    return deptId ?? undefined;
  }

  private async findResumableCaseId(conversationId: string, workflowType: string): Promise<string | null> {
    const paused = await this.caseRepo.findPausedByConversationAndType(conversationId, workflowType);
    if (!paused || this.expirationService.isExpired(paused.case)) {
      return null;
    }
    return paused.case.id;
  }
}
