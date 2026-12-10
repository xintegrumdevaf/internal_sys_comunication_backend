import { businessError, notFound } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { CaseStatus } from "../../../cases/domain/case.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { EscalationRepositoryPort } from "../../../escalation/application/ports/escalation.repository.port";
import type { EscalationService } from "../../../escalation/application/services/escalation.service";
import { cancelSiblingNonTerminalCases } from "../../../escalation/application/services/case-handoff.helper";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import type { ConversationRepositoryPort } from "../ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../ports/message.repository.port";
import { resolveConversationCases } from "../services/resolve-conversation-cases";

const OPEN_CASE_STATUSES = new Set<CaseStatus>([
  "NEW",
  "ACTIVE",
  "WAITING_USER",
  "PAUSED",
  "ESCALATED",
  "HUMAN_ACTIVE",
]);

/**
 * Deriva una conversación sin caso abierto —incluyendo conversaciones ya resueltas
 * o cerradas que requieren reapertura— creando un caso nuevo en el área elegida
 * (con auto-asignación si hay asesores disponibles en turno o en su cola).
 */
export class DeriveConversationUseCase {
  constructor(
    private readonly deps: {
      conversationRepo: ConversationRepositoryPort;
      caseRepo: CaseRepositoryPort;
      escalationService: EscalationService;
      escalationRepo?: EscalationRepositoryPort;
      departmentRepo: DepartmentRepositoryPort;
      agentRepo?: AgentRepositoryPort;
      messageRepo?: MessageRepositoryPort;
      broadcaster?: RealtimeBroadcaster;
      logger?: Logger;
    },
  ) {}

  async execute(input: {
    conversationId: string;
    agentUserId: string;
    toDepartmentId: string;
    reason?: string;
  }): Promise<{ caseId: string; departmentId: string; departmentName: string; reopened: boolean }> {
    const conversation = await this.deps.conversationRepo.findById(input.conversationId);
    if (!conversation) throw notFound(`Conversacion ${input.conversationId} no encontrada`);

    const wasClosedOrResolved =
      conversation.status === "resolved" || conversation.status === "closed";

    const cases = await this.deps.caseRepo.listByConversation(conversation.id);
    if (wasClosedOrResolved) {
      // En conversaciones resueltas/cerradas, la UI solo considera activo un caso
      // referenciado explícitamente por activeCaseId. Cualquier otro caso no terminal
      // previo es un huérfano histórico y debe cancelarse antes de reabrir y derivar
      // (evitando bloquear al asesor con "ya tiene un caso" o que sendToTriage lo reutilice).
      const { activeCase } = resolveConversationCases(conversation, cases);
      if (activeCase) {
        throw businessError("Esta conversación ya tiene un caso. Transfiérelo desde el caso.");
      }
      const hasStaleOrphans = cases.some((item) => OPEN_CASE_STATUSES.has(item.status));
      if (hasStaleOrphans) {
        await cancelSiblingNonTerminalCases({
          caseRepo: this.deps.caseRepo,
          escalationRepo: this.deps.escalationRepo,
          conversationId: conversation.id,
          keepCaseId: "",
          actorAgentId: input.agentUserId,
          reason: "SUPERSEDED_BY_MANUAL_REOPEN",
          logger: this.deps.logger ?? {
            info: () => {},
            warn: () => {},
            error: () => {},
            debug: () => {},
            child: function () {
              return this;
            },
          },
        });
      }
    } else {
      const openCase = cases.find((item) => OPEN_CASE_STATUSES.has(item.status));
      if (openCase) {
        throw businessError("Esta conversación ya tiene un caso. Transfiérelo desde el caso.");
      }
    }

    const department = await this.deps.departmentRepo.findById(input.toDepartmentId);
    if (!department) throw notFound("Departamento no encontrado");

    const workflowType = inferWorkflowTypeForDepartment(department.slug, department.name);
    const reason =
      input.reason?.trim() ||
      (wasClosedOrResolved
        ? "Conversación reabierta y derivada manualmente"
        : "Caso real no identificado por el asistente");

    if (conversation.status !== "open") {
      await this.deps.conversationRepo.setStatus(conversation.id, "open");
    }

    const created = await this.deps.escalationService.sendToTriage({
      conversationId: conversation.id,
      reason,
      correlationId: `manual-derive-${conversation.id}-${Date.now()}`,
      departmentId: department.id,
      workflowType,
      suppressQueueSystemMessage: true,
    });

    await this.deps.conversationRepo.setActiveCaseId(conversation.id, created.case.id);
    await this.deps.conversationRepo.touchLastActivity(conversation.id);

    let actorName = "Agente";
    if (this.deps.agentRepo) {
      const actor = await this.deps.agentRepo.findById(input.agentUserId);
      if (actor?.name) actorName = actor.name;
    }

    if (this.deps.messageRepo) {
      const sysBody = wasClosedOrResolved
        ? `🔄 Conversación reabierta y derivada al área ${department.name} por ${actorName}. Motivo: ${reason}`
        : `Caso derivado al área ${department.name} por ${actorName}. Motivo: ${reason}`;
      const sysMessage = await this.deps.messageRepo.insertOutbound({
        conversationId: conversation.id,
        author: "system",
        body: sysBody,
        caseId: created.case.id,
        agentId: input.agentUserId,
        status: "sent",
      });
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: conversation.id,
        messageId: sysMessage.id,
        author: "system",
      });
    }

    this.deps.logger?.info(
      {
        conversationId: conversation.id,
        caseId: created.case.id,
        departmentId: department.id,
        reopened: wasClosedOrResolved,
      },
      wasClosedOrResolved
        ? "conversación resuelta/cerrada reabierta y derivada manualmente"
        : "conversación derivada manualmente",
    );

    return {
      caseId: created.case.id,
      departmentId: department.id,
      departmentName: department.name,
      reopened: wasClosedOrResolved,
    };
  }
}

function inferWorkflowTypeForDepartment(slug: string, name: string): string {
  const haystack = `${slug} ${name}`
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  if (/factur|cartera|cobro|pago|billing/.test(haystack)) return "BILLING_BALANCE";
  if (/traslad|mudanza|domicilio/.test(haystack)) return "HOME_RELOCATION";
  if (/soporte|tecnic|support|averia/.test(haystack)) return "SUPPORT_INTERNET";
  if (/venta|comercial|sales/.test(haystack)) return "SALES";
  return "GENERAL_INQUIRY";
}
