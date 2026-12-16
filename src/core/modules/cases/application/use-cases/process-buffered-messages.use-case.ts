import { randomUUID } from "node:crypto";
import { DomainError } from "../../../../../shared/errors/domain-errors";
import type { Logger } from "../../../../../shared/logging/logger";
import { TERMINAL_CASE_STATUSES, type Case } from "../../domain/case.entity";
import { emptyContextFor, type CaseContext } from "../../domain/contexts/case-context";
import type { SalesContext } from "../../domain/contexts/sales.context";
import type { BillingBalanceContext } from "../../domain/contexts/billing-balance.context";
import type { CrmBridgePort } from "../../../crm-bridge/application/ports/crm-bridge.port";
import type { CustomerRepositoryPort } from "../../../customers/application/ports/customer.repository.port";
import type { ConversationRepositoryPort } from "../../../conversations/application/ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../../../conversations/application/ports/message.repository.port";
import type { WhatsAppSenderPort } from "../../../conversations/application/ports/whatsapp-sender.port";
import type { Message } from "../../../conversations/domain/message.entity";
import type { ComposeCustomerReplyUseCase } from "../../../ai/application/use-cases/compose-customer-reply.use-case";
import type { ExtractReceiptDataUseCase } from "../../../ai/application/use-cases/extract-receipt-data.use-case";
import type { TranscribeAudioUseCase } from "../../../ai/application/use-cases/transcribe-audio.use-case";
import type { EscalationService } from "../../../escalation/application/services/escalation.service";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import type { CaseRepositoryPort } from "../ports/case.repository.port";
import type { Interpretation, InterpretationPort } from "../ports/interpretation.port";
import { businessReplyForReason } from "../../../escalation/application/services/business-reply-catalog";
import { type CaseArbitrationService } from "../services/case-arbitration.service";
import { type DepartmentResolverService } from "../services/department-resolver.service";
import { resolveReplyTemplate } from "../services/resolve-reply-template";
import { type WorkflowEngine } from "../engine/workflow-engine";
import { type AdvanceCaseUseCase } from "./advance-case.use-case";
import { normalizeNationalId } from "../../../customers/domain/national-id";
import {
  tokenizeRoutingText,
  type DepartmentRoutingService,
} from "../../../departments/application/services/department-routing.service";
import { ExpirationService } from "../services/expiration.service";
import { checkCustomerGuardrails } from "../../domain/guardrails";
import type { ConversationIdentityPort } from "../../../customers/application/ports/conversation-identity.port";
import { isUnsupportedMessageRecord } from "../../../conversations/domain/unsupported-message";
import { mapIntentToWorkflowType } from "../services/intent-workflow-mapper";

export type ProcessBufferedMessagesDeps = {
  caseRepo: CaseRepositoryPort;
  conversationRepo: ConversationRepositoryPort;
  messageRepo: MessageRepositoryPort;
  whatsappSender: WhatsAppSenderPort;
  departmentResolver: DepartmentResolverService;
  routingService?: DepartmentRoutingService;
  arbitrationService: CaseArbitrationService;
  interpretationProvider: InterpretationPort;
  engine: WorkflowEngine;
  advanceCase: AdvanceCaseUseCase;
  composeReply: ComposeCustomerReplyUseCase;
  transcribeAudio: TranscribeAudioUseCase;
  extractReceiptData: ExtractReceiptDataUseCase;
  logger: Logger;
  identity?: ConversationIdentityPort;
  escalationService?: EscalationService;
  broadcaster?: RealtimeBroadcaster;
  expirationService?: ExpirationService;
  crmBridge?: CrmBridgePort;
  customerRepo?: CustomerRepositoryPort;
};

export type ProcessBufferedMessagesInput = {
  conversationId: string;
  correlationId: string;
  /** Mensajes del lote del buffer (orden cronologico). */
  messages: Message[];
};

/**
 * Consumidor del flush del buffer/debounce (docs/spec/02_STATE_MACHINE.md §12 +
 * docs/spec/03_API_CONTRACT.md §A.1): media → interpret → arbitraje → avance →
 * composeReply → WhatsApp.
 */
export class ProcessBufferedMessagesUseCase {
  constructor(private readonly deps: ProcessBufferedMessagesDeps) {}

  async execute(input: ProcessBufferedMessagesInput): Promise<void> {
    const { conversationId, correlationId, messages } = input;
    const log = this.deps.logger.child({ correlationId, conversationId });

    try {
      const conversation = await this.deps.conversationRepo.findById(conversationId);
      const isConvClosedOrResolved =
        conversation?.status === "resolved" || conversation?.status === "closed";
      const cases = await this.deps.caseRepo.listByConversation(conversationId);
      const openCases = cases.filter((c) => !TERMINAL_CASE_STATUSES.includes(c.status));

      let targetCase: Case | null = null;
      if (conversation?.activeCaseId) {
        const activeMatch = openCases.find((c) => c.id === conversation.activeCaseId);
        if (activeMatch) targetCase = activeMatch;
      }
      if (!targetCase && !isConvClosedOrResolved) {
        targetCase =
          openCases.find((c) => Boolean(c.assignedAgentId) || c.status === "HUMAN_ACTIVE" || c.status === "ESCALATED") ??
          openCases.find((c) => c.status === "ACTIVE" || c.status === "WAITING_USER") ??
          openCases.find((c) => c.status === "NEW") ??
          null;
      }

      const scheduledMetadata = targetCase?.context.schedulingMetadata;
      if (targetCase && scheduledMetadata?.scheduledAt) {
        const currentScheduledCase = targetCase;
        const scheduledAtStr = scheduledMetadata.scheduledAt;
        const scheduledTime = new Date(scheduledAtStr).getTime();
        const nowMs = Date.now();
        const isScheduledInFuture = !Number.isNaN(scheduledTime) && scheduledTime > nowMs;

        if (isScheduledInFuture) {
          log.info(
            {
              caseId: currentScheduledCase.id,
              scheduledAt: scheduledAtStr,
            },
            "conversación en espera de retoma humana agendada: silenciando bot y evaluando intención",
          );
          await this.deps.caseRepo.setAutomationEnabled(currentScheduledCase.id, false, {
            reason: "scheduled_human_followup",
          });

          // Analizar la intención del mensaje recibido durante la espera agendada
          const priorMessages = await this.deps.messageRepo.listByConversation(conversationId, {
            limit: 10,
          });
          const inboundIds = new Set(messages.map((m) => m.id));
          const priorChronological = [...priorMessages]
            .reverse()
            .filter((m) => !inboundIds.has(m.id) && m.author !== "system");

          const recentMessagesForNlu = priorChronological
            .map((m) => ({ author: m.author, body: m.body?.trim() ?? "" }))
            .filter((m) => m.body.length > 0)
            .slice(-6);

          const customerText = messages.map((m) => m.body).join(" ").trim();
          const primaryMessageId = messages[0]?.id ?? "none";

          let scheduleInterpretation = null;
          try {
            scheduleInterpretation = await this.deps.interpretationProvider.interpretMessage({
              correlationId,
              conversationId,
              messageId: primaryMessageId,
              text: customerText,
              activeCase: {
                workflowType: currentScheduledCase.workflowType,
                pendingQuestion: `Seguimiento agendado para: ${scheduledAtStr}. Tag: ${currentScheduledCase.context.schedulingMetadata?.scheduleTag ?? "visita"}`,
              },
              recentMessages: recentMessagesForNlu,
            });
          } catch (err) {
            log.warn({ err, caseId: currentScheduledCase.id }, "fallo NLU en mensaje durante espera agendada");
          }

          const isConfirmationOrThanks = Boolean(
            scheduleInterpretation?.entities?.isClosing ||
            scheduleInterpretation?.entities?.isThankYou ||
            scheduleInterpretation?.entities?.isCourtesy ||
            scheduleInterpretation?.entities?.agreementConfirmed ||
            scheduleInterpretation?.type === "CANCEL",
          );

          if (isConfirmationOrThanks) {
            log.info(
              {
                caseId: currentScheduledCase.id,
                scheduledAt: scheduledAtStr,
                customerText: customerText.slice(0, 60),
                interpretation: scheduleInterpretation,
              },
              "Cliente confirmó o agradeció cita agendada: manteniendo conversación en espera y SLA pausado",
            );
            await this.deps.conversationRepo.setStatus(conversationId, "pending");
            await this.deps.conversationRepo.resetUnreadCount(conversationId);
            return;
          }

          // Si el cliente plantea dudas, quejas o pide reprogramar la fecha
          log.info(
            {
              caseId: currentScheduledCase.id,
              scheduledAt: scheduledAtStr,
              customerText: customerText.slice(0, 60),
              interpretation: scheduleInterpretation,
            },
            "Cliente solicita atención o reprogramación durante caso agendado: reabriendo para asesor humano",
          );
          await this.deps.conversationRepo.setStatus(conversationId, "open");
          await this.escalateToHuman(currentScheduledCase.id, log);
          return;
        } else {
          // La fecha agendada ya llegó o venció: reactivamos para el asesor humano
          log.info(
            { caseId: currentScheduledCase.id, scheduledAt: scheduledAtStr },
            "Fecha agendada cumplida: reactivando caso a HUMAN_ACTIVE y abriendo conversación",
          );
          await this.deps.conversationRepo.setStatus(conversationId, "open");
          await this.escalateToHuman(currentScheduledCase.id, log);
          return;
        }
      }

      const priorMessages = await this.deps.messageRepo.listByConversation(conversationId, {
        limit: 15,
      });
      const inboundIds = new Set(messages.map((message) => message.id));
      const lastPrior = [...priorMessages]
        .reverse()
        .find((message) => !inboundIds.has(message.id) && message.author !== "system");
      const isTemplateMessage = Boolean(lastPrior?.caption?.startsWith("template:"));
      const isRealHumanAgent =
        lastPrior?.author === "agent" &&
        Boolean(lastPrior?.agentId) &&
        !isTemplateMessage;
      const isCaseActive = Boolean(targetCase && !TERMINAL_CASE_STATUSES.includes(targetCase.status));
      const recentOutboundAgentOrCampaign =
        lastPrior?.author === "agent" &&
        isCaseActive &&
        Date.now() - lastPrior.createdAt.getTime() < 24 * 60 * 60 * 1000;
      const humanIntervenedRecently = isRealHumanAgent && recentOutboundAgentOrCampaign;
      const batchHasDocumentAttachment = messages.some(
        (m) => m.type.toLowerCase() === "document" || Boolean(m.mimeType?.toLowerCase().includes("pdf")),
      );

      if (targetCase) {
        // docs/spec/02_STATE_MACHINE.md §8: Expiración perezosa.
        // Si el caso candidato ya venció por inactividad (>24h), no bloquea abrir un caso nuevo ni silencia el bot.
        // Un agente/campaña que escribió en las últimas 24h o un documento adjunto entrante mantiene vivo el caso.
        const isHumanOrScheduled =
          targetCase.status === "HUMAN_ACTIVE" ||
          (targetCase.status as string) === "SCHEDULED" ||
          Boolean(targetCase.context.schedulingMetadata?.scheduledAt);
        const isCaseExpired = isHumanOrScheduled
          ? false
          : this.deps.expirationService
            ? this.deps.expirationService.isExpired(targetCase)
            : (targetCase.expiresAt !== null && targetCase.expiresAt.getTime() <= Date.now()) ||
              (targetCase.expiresAt === null && Date.now() - targetCase.lastActivityAt.getTime() >= 24 * 60 * 60 * 1000);

        if (isCaseExpired && humanIntervenedRecently) {
          log.info(
            { caseId: targetCase.id, messageId: lastPrior?.id, agentId: lastPrior?.agentId },
            "el agente humano inició la conversación en caso activo: silenciando bot",
          );
          return;
        }

        if (isCaseExpired && (recentOutboundAgentOrCampaign || batchHasDocumentAttachment)) {
          log.info(
            {
              caseId: targetCase.id,
              recentOutboundAgentOrCampaign,
              batchHasDocumentAttachment,
            },
            "caso con actividad reciente de agente/campaña o documento adjunto: se evita cierre por inactividad",
          );
        } else if (isCaseExpired) {
          log.info(
            { caseId: targetCase.id, status: targetCase.status, lastActivityAt: targetCase.lastActivityAt },
            "Caso previo vencido por inactividad: descartado para permitir nueva atención",
          );
          const expService =
            this.deps.expirationService ??
            new ExpirationService(this.deps.caseRepo, this.deps.logger);
          await expService.expireCase(targetCase.id).catch((err) => {
            log.warn({ err, caseId: targetCase?.id }, "fallo al expirar caso perezosamente");
          });
          targetCase = null;
        }
      }

      if (targetCase) {
        const autoState = await this.deps.caseRepo.getAutomationState(targetCase.id);
        const hasAssignedAgent = Boolean(targetCase.assignedAgentId);
        const isHumanStatus = targetCase.status === "HUMAN_ACTIVE" || targetCase.status === "ESCALATED";

        // Regla no negociable: si el asistente de IA deriva a un agente o ya está asignado,
        // el asistente de IA se desactiva y no puede responder a la conversación a menos que
        // el agente humano lo habilite expresamente (reactivate-automation) o que el caso se resuelva.
        const isAutomationDisabled =
          autoState?.enabled === false ||
          hasAssignedAgent ||
          isHumanStatus;

        if (isAutomationDisabled) {
          if (autoState?.enabled !== false && (hasAssignedAgent || isHumanStatus)) {
            await this.deps.caseRepo.setAutomationEnabled(targetCase.id, false, {
              reason: "HUMAN_ASSIGNED_ACTIVE",
            });
          }
          log.info(
            {
              caseId: targetCase.id,
              status: targetCase.status,
              assignedAgentId: targetCase.assignedAgentId,
              automationEnabled: false,
            },
            "conversación en manos de una persona: silenciando bot",
          );
          return;
        }
      }

      if (humanIntervenedRecently) {
        log.info(
          { messageId: lastPrior?.id, agentId: lastPrior?.agentId, caseId: targetCase?.id },
          "el último mensaje lo envió un agente humano en caso activo: silenciando bot",
        );
        return;
      }

      const activeAggregate = await this.deps.caseRepo.findActiveByConversation(conversationId);

      const { text, receiptEntities, primaryMessageId } = await this.prepareText(messages, log);

      const hasUnsupportedMedia = messages.some(isUnsupportedMessageRecord);
      const hasValidMediaInBatch = messages.some(
        (m) =>
          !isUnsupportedMessageRecord(m) &&
          ["image", "document", "video", "audio", "voice"].includes(m.type.toLowerCase()) &&
          Boolean(m.mediaId),
      );
      const requiresUnsupportedMediaRouting = hasUnsupportedMedia && !hasValidMediaInBatch;

      const hasDocumentAttachment = messages.some(
        (m) =>
          m.type === "document" ||
          m.mimeType?.includes("pdf"),
      );

      const prevCases = await this.deps.caseRepo.listByConversation(conversationId);
      let prevHasDebt = false;
      let inheritedContext: Record<string, unknown> = {};
      for (const pc of prevCases) {
        if (pc.context && typeof pc.context === "object") {
          const raw = (pc.context as Record<string, unknown>).data ?? pc.context;
          if (typeof raw === "object" && raw !== null) {
            const rawObj = raw as Record<string, unknown>;
            const bal = rawObj.balance as { hasDebt?: boolean; amount?: number; debt?: number; status?: string } | undefined;
            const hasDebt = Boolean(bal?.hasDebt || (bal?.amount ?? 0) > 0 || (bal?.debt ?? 0) > 0 || bal?.status === "DEBT");
            if (hasDebt) {
              prevHasDebt = true;
            }
            inheritedContext = {
              ...inheritedContext,
              ...rawObj,
              balance: hasDebt
                ? {
                    amount: bal?.amount ?? bal?.debt ?? undefined,
                    debt: bal?.amount ?? bal?.debt ?? undefined,
                    hasDebt: true,
                    status: "DEBT",
                    currency: "USD",
                  }
                : inheritedContext.balance ?? bal,
            };
          }
        }
      }



      const waitingStep = activeAggregate
        ? this.deps.engine.getDefinition(activeAggregate.case.workflowType)?.waitingSteps?.[
            activeAggregate.workflowInstance.currentState
          ]
        : undefined;

      const completedCases = prevCases
        .filter((c) => TERMINAL_CASE_STATUSES.includes(c.status))
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
      const lastCompletedCase = completedCases[0] ?? null;

      const closedMinutesAgo = lastCompletedCase
        ? Math.max(0, Math.round((Date.now() - lastCompletedCase.updatedAt.getTime()) / (60 * 1000)))
        : null;

      const previousCompletedCase =
        !activeAggregate && lastCompletedCase && closedMinutesAgo !== null && closedMinutesAgo <= 48 * 60
          ? {
              workflowType: lastCompletedCase.workflowType,
              closeReason: (lastCompletedCase.context as Record<string, unknown>)?.closeReason as string | undefined,
              resolutionNote: (lastCompletedCase.context as Record<string, unknown>)?.resolutionNote as string | null | undefined,
              closedMinutesAgo,
              summary:
                lastCompletedCase.workflowType === "SUPPORT_INTERNET"
                  ? `Soporte técnico previo resuelto hace ${closedMinutesAgo} min.`
                  : lastCompletedCase.workflowType === "BILLING_BALANCE"
                    ? `Consulta/pago de facturación previo atendido hace ${closedMinutesAgo} min.`
                    : `Caso previo ${lastCompletedCase.workflowType} cerrado hace ${closedMinutesAgo} min.`,
            }
          : null;

      const rawHistory = await this.deps.messageRepo.listByConversation(conversationId, { limit: 20 });
      // listByConversation devuelve mensajes en orden cronológico ASCENDENTE (creados antes -> creados después)
      const chronologicalHistory = [...rawHistory].sort(
        (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
      );
      const priorChronological = chronologicalHistory.filter(
        (m) => !messages.some((bm) => bm.id === m.id),
      );

      // Si no hay caso activo, ya se envió un acuse/despedida previa tras el cierre y el cliente
      // reacciona con otro emoji o sticker sin contenido verbal, guardar silencio absoluto sin llamar a NLU.
      if (
        !activeAggregate &&
        !requiresUnsupportedMediaRouting &&
        hasAlreadySentPostCloseAck(priorChronological, lastCompletedCase) &&
        isNonVerbalPostCloseMessage(text, messages)
      ) {
        log.info(
          { conversationId, text: text.slice(0, 60) },
          "Reacción o sticker no verbal recibido tras acuse post-cierre; guardando silencio para evitar bucle",
        );
        return;
      }

      const lastOutboundBeforeBatch = [...priorChronological]
        .reverse()
        .find((m) => m.direction === "outbound" && m.author !== "system");
      const lastOutboundWasTemplate = Boolean(lastOutboundBeforeBatch?.caption?.startsWith("template:"));

      const recentMessages = priorChronological
        .map((m) => {
          let bodyText = m.body?.trim() ?? "";
          if (isUnsupportedMessageRecord(m)) {
            bodyText = "[El cliente envió un archivo o imagen en WhatsApp no visible aquí]";
          } else if (!bodyText) {
            const mType = m.type.toLowerCase();
            if (mType === "image") {
              bodyText = m.caption?.trim()
                ? `[Foto adjunta: ${m.caption.trim()}]`
                : "[Imagen enviada por el cliente]";
            } else if (mType === "document") {
              const docActor = m.direction === "outbound" ? "enviado al cliente" : "enviado por el cliente";
              bodyText = m.caption?.trim() || m.filename?.trim()
                ? `[Documento ${docActor}: ${m.filename || m.caption}]`
                : `[Documento ${docActor}]`;
            } else if (mType === "sticker") {
              bodyText = "[Sticker enviado por el cliente]";
            } else if (mType === "audio" || mType === "voice") {
              bodyText = "[Audio de voz enviado por el cliente]";
            }
          }
          const isTemplateOutbound =
            m.direction === "outbound" && Boolean(m.caption?.startsWith("template:"));
          if (isTemplateOutbound && bodyText.trim().length > 0) {
            bodyText = `[Notificación/Campaña automática enviada al cliente]: ${bodyText}`;
          }
          return {
            author: isTemplateOutbound ? "system_notification" : m.author,
            body: bodyText,
          };
        })
        .filter((m) => m.body.trim().length > 0)
        .slice(requiresUnsupportedMediaRouting ? -15 : -10);

      let interpretation = await this.deps.interpretationProvider.interpretMessage({
        correlationId,
        conversationId,
        messageId: primaryMessageId,
        text,
        activeCase: activeAggregate
          ? {
              workflowType: activeAggregate.case.workflowType,
              pendingQuestion:
                waitingStep?.pendingQuestion ??
                (activeAggregate.case.context.workflowType === "SUPPORT_INTERNET"
                  ? activeAggregate.case.context.data.diagnostic?.lastQuestion
                  : undefined),
              requireAll: waitingStep?.requireAll,
              requireAny: waitingStep?.requireAny,
            }
          : null,
        recentMessages,
        previousCompletedCase,
        conversationStatus: conversation?.status,
        lastOutboundWasTemplate,
      });

      // Un comprobante visual (aunque falte monto, referencia o fecha) ya es un caso de pago.
      // No hace falta que el cliente escriba "pago realizado": la imagen basta para derivar a cartera.
      // Si además reporta que no tiene internet, el soporte sigue teniendo prioridad.
      const customerText = text.replace(/\[[^\]]*Adjunto[^\]]*\]/gi, "").trim();
      const reportsOutage =
        /no tengo internet|sin internet|sin servicio|no hay internet|luz roja|foco rojo|m[aá]s lento|no me funciona|router|m[oó]dem|ont\b|fibra/i.test(
          text,
        ) ||
        (interpretation.type !== "CANCEL" &&
          (interpretation.intent === "support.internet" ||
            interpretation.intent === "support.slow_internet") &&
          customerText.length > 0);
      const nowMs = Date.now();
      const RECENT_ATTACHMENT_WINDOW_MS = 30 * 60 * 1000; // 30 minutos de correlación temporal

      const hasAttachedImageOrDoc =
        messages.some(
          (m) =>
            m.type.toLowerCase() === "image" ||
            m.type.toLowerCase() === "document" ||
            Boolean(m.mediaId && m.type.toLowerCase() !== "audio" && m.type.toLowerCase() !== "voice" && m.type.toLowerCase() !== "video"),
        ) ||
        /\[Adjunto[^\]]*(imagen|foto|documento)/i.test(text);

      const hasRecentInboundAttachment = priorChronological.some(
        (m) =>
          m.direction === "inbound" &&
          m.author === "customer" &&
          (m.type.toLowerCase() === "image" ||
            m.type.toLowerCase() === "document" ||
            Boolean(m.mediaId && m.type.toLowerCase() !== "audio" && m.type.toLowerCase() !== "voice" && m.type.toLowerCase() !== "video")) &&
          (nowMs - m.createdAt.getTime()) <= RECENT_ATTACHMENT_WINDOW_MS,
      );

      const hasBatchAudioOrVideo = messages.some((m) => {
        const t = m.type.toLowerCase();
        return t === "audio" || t === "voice" || t === "video";
      });

      const hasPriorSupportContext = priorChronological.some(
        (m) =>
          /router|m[oó]dem|ont\b|luz roja|foco rojo|sin internet|no tengo internet|soporte|aver[ií]a/i.test(
            `${m.body ?? ""} ${m.caption ?? ""}`,
          ),
      );

      const isMinimalTokenOrBump =
        !hasBatchAudioOrVideo &&
        !hasPriorSupportContext &&
        (/^[\.\?!,\-_·\s]+$/.test(text) ||
          /^(aqu[ií]\s*(est[aá]|tiene|va)|ya\s*(lo\s*)?(envi[eé]|mand[eé]|pagan?|qued[oó])|listo|ah[ií]\s*est[aá]|revisen?)$/i.test(
            customerText,
          ));

      const isNonBillingActiveCase =
        Boolean(activeAggregate) &&
        activeAggregate?.case.workflowType !== "BILLING_BALANCE" &&
        activeAggregate?.case.workflowType !== "GENERAL_INQUIRY";

      const isPaymentRelated =
        interpretation.intent === "billing.record_payment" ||
        (hasAttachedImageOrDoc && activeAggregate?.case.workflowType === "BILLING_BALANCE") ||
        (!isNonBillingActiveCase && hasRecentInboundAttachment && isMinimalTokenOrBump);

      const hasAnyAttachment = hasAttachedImageOrDoc || hasRecentInboundAttachment;

      const visualReceipt =
        receiptEntities.isReceipt === true ||
        hasCompleteReceipt(receiptEntities) ||
        (receiptEntities.isReceipt !== false && hasAnyAttachment && isPaymentRelated);

      const hasRecentOutboundDocument = priorChronological.some(
        (m) =>
          m.direction === "outbound" &&
          (m.type.toLowerCase() === "document" ||
            Boolean(m.mimeType?.toLowerCase().includes("pdf")) ||
            Boolean(m.filename?.toLowerCase().endsWith(".pdf"))) &&
          nowMs - m.createdAt.getTime() <= 48 * 60 * 60 * 1000,
      );

      let contextCatalogRouting: Awaited<
        ReturnType<NonNullable<typeof this.deps.departmentResolver>["resolveBestRoutingForContext"]>
      > = null;

      const currentMessageHasRoutingTokens = tokenizeRoutingText(text).length > 0;
      const shouldConsultCatalogByContext =
        !visualReceipt &&
        !reportsOutage &&
        (hasDocumentAttachment ||
          (currentMessageHasRoutingTokens &&
            (hasRecentOutboundDocument ||
              interpretation.intent === "general.inquiry" ||
              interpretation.confidence < 0.75)));

      if (shouldConsultCatalogByContext && this.deps.departmentResolver) {
        const recentContextText = [
          ...recentMessages.map((m) => m.body),
          ...messages.map((m) => `${m.filename ?? ""} ${m.caption ?? ""}`.trim()),
        ]
          .filter(Boolean)
          .join(" ");

        contextCatalogRouting = await this.deps.departmentResolver.resolveBestRoutingForContext({
          messageText: text,
          recentContextText,
          preferredDepartmentId:
            activeAggregate?.case.departmentId ?? lastCompletedCase?.departmentId ?? null,
          preferredWorkflowType:
            activeAggregate?.case.workflowType ?? lastCompletedCase?.workflowType ?? null,
        });
      }

      if (visualReceipt && !reportsOutage) {
        const {
          isClosing: _isClosing,
          isThankYou: _isThankYou,
          isCourtesy: _isCourtesy,
          serviceConfirmed: _serviceConfirmed,
          ...cleanEntities
        } = interpretation.entities ?? {};
        interpretation = {
          type: "NEW_INTENT",
          intent: "billing.record_payment",
          entities: { ...cleanEntities, ...receiptEntities, isReceipt: true },
          confidence: Math.max(interpretation.confidence, 0.95),
        };
      } else if (
        contextCatalogRouting &&
        contextCatalogRouting.handlingMode === "ai_assisted" &&
        contextCatalogRouting.intentKey !== interpretation.intent
      ) {
        interpretation = {
          type: "NEW_INTENT",
          intent: contextCatalogRouting.intentKey,
          entities: interpretation.entities,
          confidence: Math.max(interpretation.confidence, 0.9),
        };
      } else if (Object.keys(receiptEntities).length > 0) {
        interpretation = {
          ...interpretation,
          entities: { ...interpretation.entities, ...receiptEntities },
        };
      }

      const normalizedCustomerText = customerText
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .trim();

      const hasOpeningGreeting =
        /(?:^|[\s¡!.,;:-])(hola|buenas(?:\s+(?:dias|tardes|noches))?|buenos\s+dias|saludos|que\s+tal)(?=$|[\s?!.,;:-])/i.test(
          normalizedCustomerText,
        );

      const mentionsNewPaymentSubmission =
        /\b(envio|envie|mando|mande|voy\s+a\s+(?:enviar|mandar|pasar)|le\s+(?:envio|mando|paso)|adjunto)\b/i.test(
          normalizedCustomerText,
        ) &&
        /\b(pago|comprobante|transferencia|deposito|internet|factura|plan|mensualidad)\b/i.test(
          normalizedCustomerText,
        );

      const mentionsPaymentOrReceiptQuestion =
        /\?/.test(customerText) ||
        /\b(foto\s+del\s+pago|ya\s+no\s+es\s+necesario|es\s+necesario)\b/i.test(normalizedCustomerText);

      if (
        !activeAggregate &&
        mentionsNewPaymentSubmission &&
        !reportsOutage &&
        !visualReceipt &&
        !requiresUnsupportedMediaRouting
      ) {
        const {
          isClosing: _isClosing,
          isThankYou: _isThankYou,
          isCourtesy: _isCourtesy,
          serviceConfirmed: _serviceConfirmed,
          ...cleanEntities
        } = interpretation.entities ?? {};
        interpretation = {
          type: "NEW_INTENT",
          intent: "billing.record_payment",
          entities: cleanEntities,
          confidence: Math.max(interpretation.confidence, 0.92),
        };
      }

      const hasExplicitNewRequest =
        (interpretation.type === "NEW_INTENT" ||
          interpretation.type === "CHANGE_TOPIC" ||
          interpretation.type === "REQUEST_HUMAN") &&
        Boolean(interpretation.intent) &&
        interpretation.intent !== "general.inquiry" &&
        interpretation.intent !== "unknown";

      // La IA analiza y decide el propósito real del mensaje (cierre, satisfacción o cortesía)
      // sin depender de listas de emojis ni expresiones regulares quemadas en código.
      // Nunca se trata como despedida post-cierre un saludo de apertura ("Buenas", "Buenos días", "Hola"),
      // una intención concreta nueva (ej. pago/soporte) ni un mensaje sobre un cierre antiguo (>48h).
      const rawClosingOrThankYou = Boolean(
        interpretation.entities?.isClosing ||
        interpretation.entities?.isThankYou ||
        interpretation.entities?.isCourtesy ||
        interpretation.entities?.serviceConfirmed ||
        interpretation.type === "CANCEL",
      );

      const isPostCampaignAck =
        lastOutboundWasTemplate &&
        (!lastCompletedCase ||
          (lastOutboundBeforeBatch !== undefined &&
            lastOutboundBeforeBatch.createdAt.getTime() >= lastCompletedCase.updatedAt.getTime()));

      const isWithinPostCloseWindow =
        isPostCampaignAck ||
        !lastCompletedCase ||
        (closedMinutesAgo !== null && closedMinutesAgo <= 48 * 60);

      const blocksPostCloseAck =
        hasOpeningGreeting ||
        hasExplicitNewRequest ||
        mentionsNewPaymentSubmission ||
        mentionsPaymentOrReceiptQuestion;

      const isClosingOrThankYou =
        rawClosingOrThankYou && !blocksPostCloseAck && isWithinPostCloseWindow;

      if (
        !activeAggregate &&
        rawClosingOrThankYou &&
        !isClosingOrThankYou &&
        interpretation.type === "CANCEL" &&
        (!interpretation.intent ||
          interpretation.intent === "general.inquiry" ||
          interpretation.intent === "unknown")
      ) {
        const {
          isClosing: _isClosing,
          isThankYou: _isThankYou,
          isCourtesy: _isCourtesy,
          serviceConfirmed: _serviceConfirmed,
          ...cleanEntities
        } = interpretation.entities ?? {};
        interpretation = {
          ...interpretation,
          type: "UNCLEAR",
          intent: "unknown",
          entities: cleanEntities,
        };
      }

      if (
        isClosingOrThankYou &&
        !activeAggregate &&
        !reportsOutage &&
        !visualReceipt &&
        !hasValidMediaInBatch &&
        !requiresUnsupportedMediaRouting
      ) {
        interpretation = {
          ...interpretation,
          type: "CANCEL",
          intent: "general.inquiry",
          entities: { ...interpretation.entities, isClosing: true, isThankYou: true, isCourtesy: true },
        };
      }

      // Si no hay un caso activo y el cliente expresa agradecimiento, cortesía o cierre:
      // 1) Si responde a una notificación automática de campaña (sin caso activo posterior),
      //    guardar silencio absoluto y no reabrir la conversación cerrada.
      // 2) Si ya se envió un acuse/despedida previa tras el cierre de un caso, guardar silencio absoluto.
      // 3) Caso contrario, componer una despedida 100% natural con composeReply (sin plantilla mecánica).
      // NUNCA aplicar cierre/cortesía cuando el cliente adjuntó un comprobante visual, media real o reporta falla.
      if (
        !activeAggregate &&
        isClosingOrThankYou &&
        !visualReceipt &&
        !hasValidMediaInBatch &&
        !reportsOutage &&
        !requiresUnsupportedMediaRouting
      ) {
        if (isPostCampaignAck) {
          log.info(
            { conversationId, customerText: text.slice(0, 60) },
            "Agradecimiento/cortesía tras notificación automática de campaña sin caso activo; guardando silencio",
          );
          if (isConvClosedOrResolved) {
            await this.deps.conversationRepo.resetUnreadCount(conversationId);
          }
          return;
        }

        if (hasAlreadySentPostCloseAck(priorChronological, lastCompletedCase)) {
          log.info(
            { conversationId, customerText: text.slice(0, 60) },
            "Agradecimiento/cortesía post-cierre ya respondido anteriormente; guardando silencio para evitar bucle",
          );
          if (isConvClosedOrResolved) {
            await this.deps.conversationRepo.resetUnreadCount(conversationId);
          }
          return;
        }
        log.info(
          { interpretation, lastWorkflowType: lastCompletedCase?.workflowType },
          "Cierre / agradecimiento / cortesía post-cierre interpretado: redactando despedida natural única",
        );

        const thankYouReply = await this.deps.composeReply.execute({
          caseId: lastCompletedCase?.id ?? "none",
          workflowType: "GENERAL_INQUIRY",
          stepOutcome: {
            action: "CLOSING_ACKNOWLEDGMENT",
            status: "COMPLETED",
            result: {
              serviceConfirmed: Boolean(interpretation.entities?.serviceConfirmed),
              customerSentSticker: messages.some((m) => m.type.toLowerCase() === "sticker"),
            },
          },
          customerText: text,
        });

        await this.deliverFixedReply({
          conversationId,
          correlationId,
          body: thankYouReply,
          log,
        });
        if (isConvClosedOrResolved) {
          await this.deps.conversationRepo.resetUnreadCount(conversationId);
        }
        return;
      }

      // Si ya hay historial previo en la conversación o un caso previo resuelto, propagar hasPriorHistory en entities
      if (previousCompletedCase || recentMessages.length > 0) {
        interpretation = {
          ...interpretation,
          entities: {
            ...interpretation.entities,
            hasPriorHistory: true,
          },
        };
      }

      // Auto-extracción de cédula SOLO cuando el intent activo o entrante es de soporte/facturación
      // (nunca inyectar nationalId en flujos de ventas, consultas generales, etc.)
      const identityRelatedIntents = ["support.internet", "support.slow_internet", "support.home_relocation", "billing.balance", "billing.record_payment"];
      const identityRelatedWorkflows = ["SUPPORT_INTERNET", "BILLING_BALANCE", "HOME_RELOCATION"];
      const isIdentityContext =
        identityRelatedIntents.includes(interpretation.intent) ||
        (activeAggregate && identityRelatedWorkflows.includes(activeAggregate.case.workflowType));

      if (isIdentityContext && !interpretation.entities?.nationalId) {
        // 1. Reutilizar desde identidad conocida del cliente
        if (this.deps.identity) {
          const stored = await this.deps.identity.tryGetCustomerIdentity(conversationId);
          if (stored?.nationalId) {
            interpretation.entities = {
              ...interpretation.entities,
              nationalId: normalizeNationalId(stored.nationalId),
            };
            log.info({ nationalId: stored.nationalId }, "cédula reutilizada automáticamente desde la identidad del cliente");
          }
        }
        // 2. Reutilizar desde casos resueltos o completados anteriormente en la misma conversación
        if (!interpretation.entities?.nationalId) {
          for (const pc of prevCases) {
            if (!TERMINAL_CASE_STATUSES.includes(pc.status)) continue;
            const raw = (pc.context as Record<string, unknown>)?.data ?? pc.context;
            const clientObj = (raw as Record<string, unknown>)?.client as { nationalId?: string } | undefined;
            if (clientObj?.nationalId) {
              const normalized = normalizeNationalId(clientObj.nationalId);
              interpretation.entities = {
                ...interpretation.entities,
                nationalId: normalized,
              };
              log.info({ nationalId: normalized, caseId: pc.id }, "cédula reutilizada automáticamente desde caso previo");
              break;
            }
          }
        }
        // 3. Fallback: extraer desde el texto del lote actual o historial de mensajes
        if (!interpretation.entities?.nationalId) {
          const directMatch = text.match(/\b\d{9,13}\b/);
          if (directMatch) {
            const normalized = normalizeNationalId(directMatch[0]);
            interpretation.entities = {
              ...interpretation.entities,
              nationalId: normalized,
            };
            log.info({ nationalId: normalized, raw: directMatch[0] }, "cédula extraída automáticamente del texto actual");
          } else {
            const history = await this.deps.messageRepo.listByConversation(conversationId, { limit: 15 });
            const customerMessages = history.filter((m) => m.author === "customer");
            for (const msg of customerMessages) {
              const body = msg.body.trim();
              const match = body.match(/\b\d{9,13}\b/);
              if (match) {
                const normalized = normalizeNationalId(match[0]);
                interpretation.entities = {
                  ...interpretation.entities,
                  nationalId: normalized,
                };
                log.info({ nationalId: normalized, raw: match[0] }, "cédula extraída automáticamente del historial de la conversación");
                break;
              }
            }
          }
        }
      }
      if (interpretation.entities?.nationalId) {
        interpretation.entities.nationalId = normalizeNationalId(interpretation.entities.nationalId);
      }

      // Guardrail anti-hostilidad y lenguaje inapropiado
      const guardrail = checkCustomerGuardrails(text);
      if (guardrail.isHostile) {
        log.warn(
          { reason: guardrail.reason, textPreview: text.slice(0, 80) },
          "Guardrail: hostilidad detectada en mensaje del cliente; forzando REQUEST_HUMAN",
        );
        interpretation = {
          type: "REQUEST_HUMAN",
          intent: interpretation.intent || "general.inquiry",
          entities: { ...interpretation.entities, isHostile: true, guardrailReason: guardrail.reason },
          confidence: 1.0,
        };
      }

      log.info(
        {
          textLength: text.length,
          interpretationType: interpretation.type,
          intent: interpretation.intent,
          confidence: interpretation.confidence,
          entities: interpretation.entities,
          activeWorkflowType: activeAggregate?.case.workflowType ?? null,
          requireAll: waitingStep?.requireAll ?? null,
        },
        "unidad de trabajo interpretada",
      );

      if (requiresUnsupportedMediaRouting) {
        await this.handleUnsupportedMediaEscalation({
          conversationId,
          correlationId,
          activeAggregate,
          interpretation,
          isConvClosedOrResolved,
          log,
        });
        return;
      }

      if (interpretation.entities?._aiError === true) {
        await this.reopenIfClosed(conversationId, isConvClosedOrResolved, log);
        const aiErrorReason =
          interpretation.entities._aiErrorType === "TIMEOUT" ? "TIMEOUT" : "AI_ERROR";
        const aiErrorDetail =
          typeof interpretation.entities._aiErrorMessage === "string"
            ? interpretation.entities._aiErrorMessage
            : "Error del proveedor de IA";
        log.error(
          {
            conversationId,
            activeCaseId: activeAggregate?.case.id ?? null,
            aiErrorReason,
            aiErrorDetail,
          },
          "Proveedor de IA no disponible; escalando inmediatamente con AI_ERROR sin enviar CLARIFY",
        );

        let replyBody = businessReplyForReason(aiErrorReason);
        if (activeAggregate) {
          if (this.deps.escalationService) {
            const { customerMessage } = await this.deps.escalationService.escalateExistingCase({
              caseId: activeAggregate.case.id,
              reason: aiErrorReason,
              priority: "high",
              correlationId,
            });
            replyBody = customerMessage;
          } else {
            await this.escalateToHuman(activeAggregate.case.id, log);
          }
        } else if (this.deps.escalationService) {
          const { customerMessage } = await this.deps.escalationService.sendToTriage({
            conversationId,
            reason: aiErrorReason,
            priority: "high",
            correlationId,
          });
          replyBody = customerMessage;
        }

        await this.deliverFixedReply({
          conversationId,
          correlationId,
          body: replyBody,
          log,
        });
        return;
      }

      const decision = await this.deps.arbitrationService.decide({ conversationId, interpretation });
      log.info({ decision: decision.action }, "arbitraje de caso decidido");

      if (decision.action === "CLARIFY") {
        if (!activeAggregate && isConvClosedOrResolved && isNonVerbalPostCloseMessage(text, messages)) {
          log.info(
            { conversationId, text: text.slice(0, 60) },
            "Mensaje no verbal en conversación cerrada sin caso activo; guardando silencio sin reabrir",
          );
          await this.deps.conversationRepo.resetUnreadCount(conversationId);
          return;
        }
        await this.reopenIfClosed(conversationId, isConvClosedOrResolved, log);
        // Circuit Breaker anti-aturdimiento / anti-bucle:
        // Si el último mensaje del bot hacia el cliente ya fue una aclaración (CLARIFY),
        // no insistir por segunda vez consecutiva: escalar a triage humano.
        const lastOutbound = [...chronologicalHistory]
          .reverse()
          .find(
            (m) => m.direction === "outbound" && (m.author === "ai" || m.author === "system"),
          );
        const isConsecutiveClarify =
          lastOutbound !== undefined &&
          (lastOutbound.caption?.includes('"action":"CLARIFY"') ||
            lastOutbound.body.includes("¿En qué te puedo ayudar") ||
            lastOutbound.body.includes("¿Tienes algún inconveniente"));

        if (isConsecutiveClarify) {
          log.warn(
            { conversationId, lastOutboundBody: lastOutbound?.body?.slice(0, 60) },
            "Circuit breaker activado: múltiples intentos de aclaración consecutivos; escalando a humano",
          );
          if (this.deps.escalationService) {
            const { customerMessage } = await this.deps.escalationService.sendToTriage({
              conversationId,
              reason: "MAX_CLARIFY_ATTEMPTS_EXCEEDED",
              correlationId,
            });
            await this.deliverFixedReply({
              conversationId,
              correlationId,
              body: customerMessage || "Veo que no logré comprender tu solicitud. Te voy a transferir con un asesor de nuestro equipo para que te ayude directamente.",
              log,
            });
            return;
          }

          await this.deliverFixedReply({
            conversationId,
            correlationId,
            body: "Veo que no logré comprender tu solicitud. Te voy a transferir con un asesor de nuestro equipo para que te ayude directamente.",
            log,
          });
          return;
        }

        if (activeAggregate && waitingStep?.pendingQuestion) {
          log.info(
            { conversationId, caseId: activeAggregate.case.id, currentState: activeAggregate.workflowInstance.currentState },
            "Mensaje no claro o no verbal recibido en caso activo: recordando pregunta pendiente en vez de saludo inicial",
          );
          await this.sendCustomerReply({
            conversationId,
            correlationId,
            caseId: activeAggregate.case.id,
            workflowType: activeAggregate.case.workflowType,
            outcome: {
              type: "WAITING_USER",
              nextState: activeAggregate.workflowInstance.currentState,
              context: activeAggregate.case.context,
            },
            context: activeAggregate.case.context,
            customerText: text,
            log,
          });
          return;
        }

        await this.sendCustomerReply({
          conversationId,
          correlationId,
          caseId: activeAggregate?.case.id ?? "none",
          workflowType: activeAggregate?.case.workflowType ?? "UNCLASSIFIED",
          decision: "CLARIFY",
          customerText: text,
          log,
        });
        return;
      }

      if (decision.action === "REQUEST_HUMAN") {
        await this.reopenIfClosed(conversationId, isConvClosedOrResolved, log);
        const escalationReason = decision.reason ?? "REQUEST_HUMAN";
        if (decision.caseId && this.deps.escalationService) {
          const { customerMessage } = await this.deps.escalationService.escalateExistingCase({
            caseId: decision.caseId,
            reason: escalationReason,
            correlationId,
          });
          await this.deliverFixedReply({
            conversationId,
            correlationId,
            body: customerMessage,
            log,
          });
          return;
        }
        if (decision.caseId) {
          await this.escalateToHuman(decision.caseId, log);
        } else if (this.deps.escalationService) {
          const { customerMessage } = await this.deps.escalationService.sendToTriage({
            conversationId,
            reason: escalationReason,
            correlationId,
            departmentId: decision.departmentId ?? null,
          });
          await this.deliverFixedReply({
            conversationId,
            correlationId,
            body: customerMessage,
            log,
          });
          return;
        }
        await this.sendCustomerReply({
          conversationId,
          correlationId,
          caseId: decision.caseId ?? "none",
          workflowType: activeAggregate?.case.workflowType ?? "UNCLASSIFIED",
          decision: "REQUEST_HUMAN",
          customerText: text,
          log,
        });
        return;
      }

      if (decision.action === "CANCEL_ACTIVE") {
        const activeToClose = await this.deps.caseRepo.findById(decision.caseId);
        if (activeToClose && !TERMINAL_CASE_STATUSES.includes(activeToClose.case.status)) {
          await this.deps.caseRepo.applyTransition({
            caseId: activeToClose.case.id,
            expectedCaseVersion: activeToClose.case.version,
            expectedWorkflowVersion: activeToClose.workflowInstance.version,
            status: "COMPLETED",
            context: {
              ...activeToClose.case.context,
              closeReason: "RESOLVED",
            },
            currentState: activeToClose.workflowInstance.currentState,
            expiresAt: null,
          });
          await this.deps.caseRepo.appendEvent(activeToClose.case.id, "CASE_COMPLETED", {
            closeReason: "RESOLVED",
            via: "customer_cancel_or_closing",
          });
          await this.deps.conversationRepo.setActiveCaseId(conversationId, null);
          await this.deps.conversationRepo.setStatus(conversationId, "resolved");
        }

        const farewellReply = await this.deps.composeReply.execute({
          caseId: decision.caseId,
          workflowType: "GENERAL_INQUIRY",
          stepOutcome: {
            action: "CLOSING_ACKNOWLEDGMENT",
            status: "COMPLETED",
            result: {
              serviceConfirmed: Boolean(interpretation.entities?.serviceConfirmed),
            },
          },
          customerText: text,
        });

        await this.deliverFixedReply({
          conversationId,
          correlationId,
          body: farewellReply,
          log,
        });
        return;
      }

      if (decision.action === "CONTINUE_ACTIVE") {
        await this.reopenIfClosed(conversationId, isConvClosedOrResolved, log);
        if (
          visualReceipt &&
          interpretation.intent === "billing.record_payment" &&
          activeAggregate?.case.workflowType === "BILLING_BALANCE"
        ) {
          await this.escalateVisualPaymentReceipt({
            targetCaseId: decision.caseId,
            conversationId,
            correlationId,
            interpretation,
            inheritedContext,
            text,
            log,
          });
          return;
        }
        const advanced = await this.deps.advanceCase.execute({
          caseId: decision.caseId,
          correlationId,
          text,
          entities: seedPurposeEntities(
            interpretation.intent,
            interpretation.entities,
            interpretation.type,
          ),
        });
        await this.notifyCrmAfterSalesStep({
          conversationId,
          correlationId,
          caseEntity: advanced.case,
          outcome: advanced.outcome,
          customerText: text,
          log,
        });
        await this.sendCustomerReply({
          conversationId,
          correlationId,
          caseId: advanced.case.id,
          workflowType: advanced.case.workflowType,
          outcome: advanced.outcome,
          context: advanced.case.context,
          customerText: text,
          log,
        });
        return;
      }

      // ACTIVATE
      await this.reopenIfClosed(conversationId, isConvClosedOrResolved, log);

      if (contextCatalogRouting && contextCatalogRouting.handlingMode === "human_direct") {
        const targetWorkflowType = (contextCatalogRouting.workflowType || "GENERAL_INQUIRY") as Parameters<
          typeof emptyContextFor
        >[0];
        let routedCaseId = activeAggregate?.case.id ?? null;
        if (routedCaseId && activeAggregate) {
          if (
            activeAggregate.case.departmentId !== contextCatalogRouting.departmentId ||
            activeAggregate.case.expiresAt !== null
          ) {
            await this.deps.caseRepo.applyTransition({
              caseId: routedCaseId,
              expectedCaseVersion: activeAggregate.case.version,
              expectedWorkflowVersion: activeAggregate.workflowInstance.version,
              status: activeAggregate.case.status,
              context: activeAggregate.case.context,
              currentState: activeAggregate.workflowInstance.currentState,
              departmentId: contextCatalogRouting.departmentId,
              expiresAt: null,
            });
          }
        } else {
          const created = await this.deps.caseRepo.create({
            conversationId,
            workflowType: targetWorkflowType,
            departmentId: contextCatalogRouting.departmentId,
            context: emptyContextFor(targetWorkflowType),
            initialState: "INIT",
            expiresAt: null,
          });
          routedCaseId = created.case.id;
        }

        if (this.deps.escalationService) {
          await this.deps.escalationService.escalateExistingCase({
            caseId: routedCaseId,
            reason: "Derivación automática según consulta del cliente",
            correlationId,
          });
        }
        await this.deps.caseRepo.setAutomationEnabled(routedCaseId, false, {
          reason: "CONTEXT_CATALOG_HUMAN_DIRECT",
        });
        await this.deps.conversationRepo.setActiveCaseId(conversationId, routedCaseId);

        const deptName =
          this.deps.departmentResolver?.getDepartmentName(contextCatalogRouting.departmentId) ??
          "especializado";
        await this.deliverFixedReply({
          conversationId,
          correlationId,
          body: `Hemos recibido tu mensaje y lo derivamos al área de ${deptName} para brindarte atención personalizada.`,
          log,
        });
        return;
      }

      if (decision.pauseCaseId) {
        await this.pauseCase(decision.pauseCaseId, log);
      }

      // Si el workflow no esta registrado (UNSUPPORTED / Etapa 8 pendiente):
      // pool de triage sin departamento (02_STATE_MACHINE.md §10).
      if (!decision.resumeCaseId && !this.deps.engine.getDefinition(decision.workflowType)) {
        log.warn({ workflowType: decision.workflowType }, "workflow_type sin definicion; triage");
        if (this.deps.escalationService) {
          const { customerMessage } = await this.deps.escalationService.sendToTriage({
            conversationId,
            reason: `UNSUPPORTED:${decision.workflowType}`,
            correlationId,
          });
          await this.deliverFixedReply({
            conversationId,
            correlationId,
            body: customerMessage,
            log,
          });
          return;
        }
        await this.sendCustomerReply({
          conversationId,
          correlationId,
          caseId: "none",
          workflowType: decision.workflowType,
          decision: "CLARIFY",
          log,
        });
        return;
      }

      const targetCaseId =
        decision.resumeCaseId ??
        (await this.createCase(conversationId, decision.workflowType, interpretation.intent, log)).id;
      if (decision.resumeCaseId) {
        log.info({ caseId: targetCaseId }, "caso pausado reanudado sin reiniciar el workflow");
        await this.deps.caseRepo.appendEvent(targetCaseId, "CASE_RESUMED", {});
      }

      await this.deps.conversationRepo.setActiveCaseId(conversationId, targetCaseId);

      this.deps.broadcaster?.publish({
        type: "AUTOMATION_ENABLED",
        caseId: targetCaseId,
        conversationId,
      });

      // Si la intención interpretada por la IA fue registrar un comprobante o reporte de pago (billing.record_payment):
      // - Todo comprobante visual (foto/documento) se deriva SIEMPRE a Facturación/Cartera para validación manual,
      //   incluso si trae cédula, monto y referencia completos.
      // - Solo si es reporte estructurado sin adjunto visual con los 3 datos completos puede auto-registrarse.
      if (interpretation.intent === "billing.record_payment") {
        const canAutoRecord =
          !visualReceipt &&
          Boolean(
            interpretation.entities?.nationalId &&
            interpretation.entities?.amount !== undefined &&
            interpretation.entities?.reference
          );

        if (!canAutoRecord) {
          if (activeAggregate && activeAggregate.case.workflowType === "SUPPORT_INTERNET") {
            await this.deps.caseRepo.applyTransition({
              caseId: activeAggregate.case.id,
              expectedCaseVersion: activeAggregate.case.version,
              expectedWorkflowVersion: activeAggregate.workflowInstance.version,
              status: "COMPLETED",
              context: activeAggregate.case.context,
              currentState: "CLOSED_PENDING_PAYMENT",
              expiresAt: null,
            });
          }

          if (visualReceipt) {
            await this.escalateVisualPaymentReceipt({
              targetCaseId,
              conversationId,
              correlationId,
              interpretation,
              inheritedContext,
              text,
              log,
            });
            return;
          } else {
            const billingDeptId = await this.deps.departmentResolver.resolveDepartmentId(
              "BILLING_BALANCE",
              interpretation.intent,
            );
            const billingDeptSlug = billingDeptId
              ? this.deps.departmentResolver.getDepartmentSlug(billingDeptId)
              : null;
            log.info(
              { departmentId: billingDeptId, departmentSlug: billingDeptSlug },
              `Pago reportado sin comprobante visual: solicitando foto en departamento de cartera/pagos (ID: ${billingDeptId ?? "desconocido"})`,
            );

            const fresh = await this.deps.caseRepo.findById(targetCaseId);
            if (fresh) {
              const rawBalance = inheritedContext.balance as Record<string, unknown> | undefined;
              const inheritedClient = (inheritedContext as { client?: { nationalId: string; fullName: string } }).client;
              const entityNationalId =
                typeof interpretation.entities?.nationalId === "string" &&
                interpretation.entities.nationalId.trim() !== ""
                  ? normalizeNationalId(interpretation.entities.nationalId)
                  : undefined;
              const mergedContext: BillingBalanceContext = {
                purpose: "record_payment",
                client: entityNationalId
                  ? { nationalId: entityNationalId, fullName: inheritedClient?.fullName ?? "" }
                  : inheritedClient,
                balance: {
                  hasDebt: true,
                  amount:
                    typeof rawBalance?.amount === "number"
                      ? rawBalance.amount
                      : typeof rawBalance?.debt === "number"
                        ? rawBalance.debt
                        : undefined,
                },
                payment: {
                  amount:
                    typeof interpretation.entities?.amount === "number"
                      ? interpretation.entities.amount
                      : undefined,
                  reference:
                    typeof interpretation.entities?.reference === "string"
                      ? interpretation.entities.reference
                      : undefined,
                  date:
                    typeof interpretation.entities?.date === "string"
                      ? interpretation.entities.date
                      : undefined,
                  status: "PENDING",
                },
              };

              await this.deps.caseRepo.applyTransition({
                caseId: targetCaseId,
                expectedCaseVersion: fresh.case.version,
                expectedWorkflowVersion: fresh.workflowInstance.version,
                status: "WAITING_USER",
                context: {
                  workflowType: "BILLING_BALANCE",
                  data: mergedContext,
                },
                currentState: "WAITING_USER_RECEIPT",
                expiresAt: null,
                departmentId: billingDeptId,
              });
            }

            // Circuit breaker: si el bot ya había solicitado foto/comprobante de pago en el turno anterior,
            // no insistir por segunda vez consecutiva con la misma plantilla: derivar a cartera para atención personalizada
            const lastOutbound = [...chronologicalHistory]
              .reverse()
              .find((m) => m.direction === "outbound" && (m.author === "ai" || m.author === "system"));
            const alreadyRequestedReceipt =
              lastOutbound !== undefined &&
              lastOutbound.body.includes("comprobante de transferencia o depósito");

            if (alreadyRequestedReceipt) {
              log.warn(
                { conversationId, customerText: text.slice(0, 60) },
                "Circuit breaker: cliente respondió tras solicitud de comprobante sin adjuntarlo; escalando a asesor de cartera",
              );
              await this.deps.caseRepo.setAutomationEnabled(targetCaseId, false, {
                reason: "PAYMENT_RECEIPT_ASSISTANCE_REQUIRED",
              });
              let customerMessage =
                "Entendido. Te comunico con un asesor de nuestro equipo de cartera para ayudarte a validar y registrar tu pago directamente.";
              if (this.deps.escalationService) {
                const res = await this.deps.escalationService.escalateExistingCase({
                  caseId: targetCaseId,
                  reason: "Cliente requiere asistencia para validar comprobante/pago",
                  correlationId,
                });
                if (res.customerMessage) customerMessage = res.customerMessage;
              }
              await this.deliverFixedReply({
                conversationId,
                correlationId,
                body: customerMessage,
                log,
              });
              return;
            }

            // NO hay comprobante visual adjunto: no mentir diciendo que se recibió el comprobante
            await this.deps.caseRepo.appendEvent(targetCaseId, "WAITING_USER", {
              nextState: "WAITING_USER_RECEIPT",
              missingFields: ["amount", "reference"],
              waitingAttempts: 0,
            });
            const fallbackReply =
              "Entiendo, con gusto lo verificamos. ¿Me podrías compartir por favor la foto o captura del comprobante de transferencia o depósito para validarlo en el sistema?";
            let replyMessage = fallbackReply;
            try {
              const composed = await this.deps.composeReply.execute({
                caseId: targetCaseId,
                workflowType: "RECORD_PAYMENT",
                stepOutcome: {
                  action: "WAITING_USER_RECEIPT",
                  status: "WAITING_USER",
                },
                templateHint: fallbackReply,
                missingFields: ["amount", "reference"],
                customerText: text,
              });
              if (composed?.trim()) {
                replyMessage = composed.trim();
              }
            } catch {
              // fallback a plantilla cordial
            }
            await this.deliverFixedReply({
              conversationId,
              correlationId,
              body: replyMessage,
              log,
            });
            return;
          }
        }
      }

      // Si el caso está configurado en modo human_direct, se escala de inmediato sin avance de IA
      if (!decision.resumeCaseId && this.deps.routingService) {
        const routing = await this.deps.routingService.resolveByIntent(interpretation.intent);
        if (routing?.handlingMode === "human_direct" && this.deps.escalationService) {
          log.info(
            { caseId: targetCaseId, intent: interpretation.intent, routingId: routing.id },
            "caso configurado como human_direct; escalando directamente a agentes humanos del departamento",
          );
          const { customerMessage } = await this.deps.escalationService.escalateExistingCase({
            caseId: targetCaseId,
            reason: `Atención personalizada requerida: ${routing.label}`,
            correlationId,
          });
          await this.deliverFixedReply({
            conversationId,
            correlationId,
            body: customerMessage,
            log,
          });
          return;
        }
      }

      // Circuit Breaker anti-bucle: si la IA ya respondió recientemente una consulta de saldo automática
      // y el cliente vuelve a escribir insistiendo o quejándose, no volver a ejecutar CHECK_BALANCE ni auto-cerrar.
      const recentlyAutoRepliedBalance =
        !decision.resumeCaseId &&
        interpretation.intent === "CHECK_BALANCE" &&
        priorChronological.some(
          (m) =>
            m.author === "ai" &&
            Date.now() - m.createdAt.getTime() < 30 * 60 * 1000 &&
            (m.body?.toLowerCase().includes("ningún saldo pendiente") ||
              m.body?.toLowerCase().includes("saldo pendiente")),
        );
      if (recentlyAutoRepliedBalance && this.deps.escalationService) {
        log.info(
          { caseId: targetCaseId, conversationId, intent: interpretation.intent },
          "circuit breaker anti-bucle: CHECK_BALANCE repetido en <30min; escalando a humano",
        );
        const { customerMessage } = await this.deps.escalationService.escalateExistingCase({
          caseId: targetCaseId,
          reason: "Cliente insiste tras consulta de saldo automática",
          correlationId,
        });
        await this.deps.caseRepo.setAutomationEnabled(targetCaseId, false, {
          reason: "CHECK_BALANCE_LOOP_BREAKER",
        });
        await this.deliverFixedReply({
          conversationId,
          correlationId,
          body: customerMessage,
          log,
        });
        return;
      }

      const seededEntities = seedPurposeEntities(
        interpretation.intent,
        interpretation.entities,
        interpretation.type,
      );
      const advanced = await this.deps.advanceCase.execute({
        caseId: targetCaseId,
        correlationId,
        text,
        entities: seededEntities,
      });
      await this.notifyCrmAfterSalesStep({
        conversationId,
        correlationId,
        caseEntity: advanced.case,
        outcome: advanced.outcome,
        customerText: text,
        log,
      });
      await this.sendCustomerReply({
        conversationId,
        correlationId,
        caseId: advanced.case.id,
        workflowType: advanced.case.workflowType,
        outcome: advanced.outcome,
        context: advanced.case.context,
        customerText: text,
        log,
      });
    } catch (error) {
      log.error({ err: error instanceof Error ? error.message : String(error) }, "Error fatal procesando lote de mensajes");
      try {
        const activeAggregate = await this.deps.caseRepo.findActiveByConversation(conversationId);
        let fallbackMessage = "Disculpa, tuvimos un inconveniente técnico al procesar tu mensaje. Un especialista se comunicará con vos en breve para ayudarte.";

        if (activeAggregate) {
          if (this.deps.escalationService) {
            const { customerMessage } = await this.deps.escalationService.escalateExistingCase({
              caseId: activeAggregate.case.id,
              reason: "EXTERNAL_SERVICE_ERROR",
              correlationId,
            });
            fallbackMessage = customerMessage;
          } else {
            await this.escalateToHuman(activeAggregate.case.id, log);
          }
        } else {
          if (this.deps.escalationService) {
            const { customerMessage } = await this.deps.escalationService.sendToTriage({
              conversationId,
              reason: "EXTERNAL_SERVICE_ERROR",
              correlationId,
            });
            fallbackMessage = customerMessage;
          }
        }

        await this.deliverFixedReply({
          conversationId,
          correlationId,
          body: fallbackMessage,
          log,
        });
      } catch (fallbackError) {
        log.error(
          { err: fallbackError instanceof Error ? fallbackError.message : String(fallbackError) },
          "Error crítico en el fallback de recuperación",
        );
      }
    }
  }

  private async prepareText(
    messages: Message[],
    log: Logger,
  ): Promise<{
    text: string;
    receiptEntities: Record<string, unknown>;
    primaryMessageId: string;
  }> {
    const parts: string[] = [];
    const receiptEntities: Record<string, unknown> = {};
    const primaryMessageId = messages[0]?.id ?? "unknown";
    const batchHasValidMedia = messages.some(
      (m) =>
        !isUnsupportedMessageRecord(m) &&
        ["image", "document", "video", "audio", "voice"].includes(m.type.toLowerCase()) &&
        Boolean(m.mediaId),
    );

    for (const message of messages) {
      if (message.replyTo) {
        const quotedAuthor = message.replyTo.author === "customer" ? "cliente" : "asistente/asesor";
        const quotedText =
          message.replyTo.body ||
          message.replyTo.caption ||
          message.replyTo.filename ||
          (message.replyTo.type === "image" ? "foto/comprobante" : message.replyTo.type);
        parts.push(`[En respuesta a mensaje de ${quotedAuthor}: "${quotedText}"]`);
      }
      if (message.isForwarded) {
        parts.push(`[Mensaje reenviado]`);
      }

      const type = message.type.toLowerCase();
      if (isUnsupportedMessageRecord(message)) {
        if (!batchHasValidMedia) {
          parts.push("[El cliente envió un archivo o imagen en WhatsApp no visible aquí]");
        }
        continue;
      }
      if (type === "audio" || type === "voice") {
        try {
          const mediaUrl = message.mediaId ?? "";
          const { transcript } = await this.deps.transcribeAudio.execute(
            mediaUrl,
            message.mimeType ?? "audio/ogg",
          );
          if (transcript.trim()) {
            parts.push(transcript.trim());
          } else {
            parts.push("[Audio de voz enviado por el cliente]");
          }
        } catch (error) {
          log.warn(
            { messageId: message.id, err: error instanceof Error ? error.message : String(error) },
            "fallo transcribeAudio; se conserva referencia de audio en el lote",
          );
          parts.push("[Audio de voz enviado por el cliente (no se pudo transcribir)]");
        }
        continue;
      }

      if (type === "sticker" || message.body?.trim().toLowerCase() === "[sticker]") {
        parts.push("[Sticker enviado por el cliente]");
        if (message.caption?.trim()) parts.push(message.caption.trim());
        continue;
      }

      if (type === "image") {
        try {
          const mediaUrl = message.mediaId ?? "";
          const receipt = await this.deps.extractReceiptData.execute(
            mediaUrl,
            message.mimeType ?? "image/jpeg",
          );
          if (receipt.isReceipt === true || receipt.amount !== undefined || receipt.reference !== undefined) {
            Object.assign(receiptEntities, receipt);
          } else if (receipt.isReceipt === false) {
            receiptEntities.isReceipt = false;
          }
          if (receipt.description) {
            parts.push(`[Adjunto imagen: ${receipt.description}]`);
          } else if (receipt.isReceipt === true) {
            parts.push(`[Adjunto: foto de comprobante de pago/transferencia bancaria]`);
          } else if (receipt.isReceipt === false) {
            parts.push(`[Adjunto: imagen de equipo/dispositivo de red]`);
          } else {
            parts.push(`[Adjunto: imagen/foto enviada por el cliente]`);
          }
          if (message.caption) parts.push(message.caption);
          else if (message.body && message.body !== "[image]") parts.push(message.body);
        } catch (error) {
          log.warn(
            { messageId: message.id, err: error instanceof Error ? error.message : String(error) },
            "fallo extractReceiptData; se usa caption/body si hay",
          );
          parts.push(`[Adjunto: imagen/foto enviada por el cliente]`);
          if (message.caption) parts.push(message.caption);
          else if (message.body && message.body !== "[image]") parts.push(message.body);
        }
        continue;
      }

      if (type === "video") {
        try {
          const mediaUrl = message.mediaId ?? "";
          const analysis = await this.deps.extractReceiptData.execute(
            mediaUrl,
            message.mimeType ?? "video/mp4",
          );
          if (analysis.isReceipt === true || analysis.amount !== undefined || analysis.reference !== undefined) {
            Object.assign(receiptEntities, analysis);
          } else if (analysis.isReceipt === false) {
            receiptEntities.isReceipt = false;
          }
          if (analysis.description) {
            parts.push(`[Adjunto video: ${analysis.description}]`);
          } else if (analysis.isReceipt === true) {
            parts.push(`[Adjunto: video de comprobante de pago/transferencia bancaria]`);
          } else if (analysis.isReceipt === false) {
            parts.push(`[Adjunto: video de equipo o pantalla (no es comprobante)]`);
          } else {
            parts.push(`[Adjunto: video enviado por el cliente]`);
          }
          if (message.caption) parts.push(message.caption);
          else if (message.body && message.body !== "[video]") parts.push(message.body);
        } catch (error) {
          log.warn(
            { messageId: message.id, err: error instanceof Error ? error.message : String(error) },
            "fallo analisis visual de video; se usa caption/body si hay",
          );
          parts.push(`[Adjunto: video enviado por el cliente]`);
          if (message.caption) parts.push(message.caption);
          else if (message.body && message.body !== "[video]") parts.push(message.body);
        }
        continue;
      }

      if (type === "document") {
        const mime = message.mimeType?.toLowerCase() ?? "";
        const isPdfOrImageDoc = mime.includes("pdf") || mime.includes("image");
        if (isPdfOrImageDoc && message.mediaId) {
          try {
            const analysis = await this.deps.extractReceiptData.execute(
              message.mediaId,
              message.mimeType ?? "application/pdf",
            );
            if (analysis.isReceipt === true || analysis.amount !== undefined || analysis.reference !== undefined) {
              Object.assign(receiptEntities, analysis);
            } else if (analysis.isReceipt === false) {
              receiptEntities.isReceipt = false;
            }
            if (analysis.description) {
              const nameHint = message.filename ? ` (${message.filename})` : "";
              parts.push(`[Adjunto documento${nameHint}: ${analysis.description}]`);
            } else if (analysis.isReceipt === true) {
              parts.push(`[Adjunto: documento de comprobante de pago/transferencia]`);
            } else if (message.filename) {
              parts.push(`[Adjunto documento: ${message.filename}]`);
            } else {
              parts.push(`[Adjunto: documento digital]`);
            }
            if (message.caption) parts.push(message.caption);
            continue;
          } catch (error) {
            log.warn(
              { messageId: message.id, err: error instanceof Error ? error.message : String(error) },
              "fallo analisis de documento; se usa filename/caption",
            );
          }
        }

        if (message.caption) parts.push(message.caption);
        else if (message.filename) parts.push(`[Adjunto documento: ${message.filename}]`);
        else parts.push(`[Adjunto: documento digital]`);
        continue;
      }

      if (type === "location" || (message.filename && /([-+]?\d{1,2}\.\d+)\s*,\s*([-+]?\d{1,3}\.\d+)/.test(message.filename))) {
        const coords = message.filename || (message.body?.match(/([-+]?\d{1,2}\.\d+)\s*,\s*([-+]?\d{1,3}\.\d+)/)?.[0]);
        if (coords) {
          parts.push(`Ubicación GPS: ${coords}`);
        }
        if (message.body && !message.body.startsWith("Ubicación GPS:") && message.body !== "📍 Location") {
          parts.push(message.body);
        }
        continue;
      }

      if (message.body.trim()) parts.push(message.body.trim());
    }

    return { text: parts.join("\n"), receiptEntities, primaryMessageId };
  }

  private async handleUnsupportedMediaEscalation(input: {
    conversationId: string;
    correlationId: string;
    activeAggregate: Awaited<ReturnType<CaseRepositoryPort["findActiveByConversation"]>>;
    interpretation: Interpretation;
    isConvClosedOrResolved: boolean;
    log: Logger;
  }): Promise<void> {
    const {
      conversationId,
      correlationId,
      activeAggregate,
      interpretation,
      isConvClosedOrResolved,
      log,
    } = input;
    const normalizedIntent = (interpretation.intent ?? "").trim().toLowerCase();
    const isSpecificIntent =
      interpretation.type !== "UNCLEAR" &&
      Boolean(normalizedIntent) &&
      normalizedIntent !== "unknown" &&
      normalizedIntent !== "general.inquiry";

    if (isConvClosedOrResolved && !activeAggregate && !isSpecificIntent) {
      log.info(
        {
          conversationId,
          inferredIntent: interpretation.intent,
        },
        "Mensaje unsupported sin texto útil en conversación resuelta/cerrada: se solicita contexto sin heredar área de casos cerrados",
      );
      await this.deliverFixedReply({
        conversationId,
        correlationId,
        body: "¡Hola! Recibimos un mensaje que no pudimos visualizar correctamente. ¿Nos ayudas escribiéndonos brevemente en qué te podemos ayudar?",
        log,
      });
      return;
    }

    await this.reopenIfClosed(conversationId, isConvClosedOrResolved, log);

    const escalationReason =
      "MEDIA_UNAVAILABLE:Cliente envió imagen o archivo en WhatsApp no visible en bandeja (revisar en WhatsApp Web o teléfono)";

    let targetDepartmentId: string | null = null;
    let resolvedWorkflow: string | undefined;

    if (isSpecificIntent) {
      const dynamicRouting = this.deps.routingService
        ? await this.deps.routingService.resolveByIntent(interpretation.intent)
        : null;
      const mappedWorkflow =
        dynamicRouting?.workflowType || mapIntentToWorkflowType(interpretation.intent);
      resolvedWorkflow = mappedWorkflow ?? "GENERAL_INQUIRY";
      targetDepartmentId =
        dynamicRouting?.departmentId ??
        (mappedWorkflow
          ? await this.deps.departmentResolver.resolveDepartmentId(
              mappedWorkflow,
              interpretation.intent,
            )
          : null);
    } else if (this.deps.departmentResolver) {
      const recentForMedia = await this.deps.messageRepo.listByConversation(conversationId, {
        limit: 10,
      });
      const contextRouting = await this.deps.departmentResolver.resolveBestRoutingForContext({
        messageText: interpretation.intent || "",
        recentContextText: recentForMedia.map((m) => `${m.body ?? ""} ${m.filename ?? ""}`).join(" "),
        preferredDepartmentId: activeAggregate?.case.departmentId ?? null,
        preferredWorkflowType: activeAggregate?.case.workflowType ?? null,
      });
      if (contextRouting) {
        resolvedWorkflow = contextRouting.workflowType || "GENERAL_INQUIRY";
        targetDepartmentId = contextRouting.departmentId;
      }
    }

    let customerMessage = businessReplyForReason("MEDIA_UNAVAILABLE");

    if (activeAggregate) {
      if (this.deps.escalationService) {
        const res = await this.deps.escalationService.escalateExistingCase({
          caseId: activeAggregate.case.id,
          reason: escalationReason,
          priority: "high",
          correlationId,
        });
        customerMessage = res.customerMessage;
      } else {
        await this.escalateToHuman(activeAggregate.case.id, log);
      }
    } else if (this.deps.escalationService) {
      const res = await this.deps.escalationService.sendToTriage({
        conversationId,
        reason: escalationReason,
        correlationId,
        departmentId: targetDepartmentId,
        workflowType: targetDepartmentId ? resolvedWorkflow : undefined,
        priority: "high",
      });
      customerMessage = res.customerMessage;
    }

    log.info(
      {
        conversationId,
        inferredIntent: interpretation.intent,
        targetDepartmentId: targetDepartmentId ?? "general_fallback",
        hadActiveCase: Boolean(activeAggregate),
      },
      "Adjunto no disponible por canal catalogado por contexto y derivado sin pedir reenvío al cliente",
    );

    await this.deliverFixedReply({
      conversationId,
      correlationId,
      body: customerMessage,
      log,
    });
  }

  private async escalateVisualPaymentReceipt(input: {
    targetCaseId: string;
    conversationId: string;
    correlationId: string;
    interpretation: Interpretation;
    inheritedContext: Record<string, unknown>;
    text: string;
    log: Logger;
  }): Promise<void> {
    const {
      targetCaseId,
      conversationId,
      correlationId,
      interpretation,
      inheritedContext,
      text,
      log,
    } = input;

    const billingDeptId = await this.deps.departmentResolver.resolveDepartmentId(
      "BILLING_BALANCE",
      interpretation.intent,
    );
    const billingDeptSlug = billingDeptId
      ? this.deps.departmentResolver.getDepartmentSlug(billingDeptId)
      : null;
    log.info(
      { caseId: targetCaseId, departmentId: billingDeptId, departmentSlug: billingDeptSlug },
      `Comprobante visual recibido: derivando a Facturación/Cartera para validación humana (ID: ${billingDeptId ?? "desconocido"})`,
    );

    const fresh = await this.deps.caseRepo.findById(targetCaseId);
    if (fresh) {
      const existingData =
        fresh.case.context.workflowType === "BILLING_BALANCE" ? fresh.case.context.data : {};
      const rawBalance = inheritedContext.balance as Record<string, unknown> | undefined;
      const inheritedClient =
        existingData.client ??
        (inheritedContext as { client?: { nationalId: string; fullName: string } }).client;
      const entityNationalId =
        typeof interpretation.entities?.nationalId === "string" &&
        interpretation.entities.nationalId.trim() !== ""
          ? normalizeNationalId(interpretation.entities.nationalId)
          : undefined;
      const resolvedClient = entityNationalId
        ? { nationalId: entityNationalId, fullName: inheritedClient?.fullName ?? "" }
        : inheritedClient;

      const mergedContext: BillingBalanceContext = {
        ...existingData,
        purpose: "record_payment",
        client: resolvedClient,
        balance: existingData.balance ?? {
          hasDebt: true,
          amount:
            typeof rawBalance?.amount === "number"
              ? rawBalance.amount
              : typeof rawBalance?.debt === "number"
                ? rawBalance.debt
                : undefined,
        },
        payment: {
          ...existingData.payment,
          amount:
            typeof interpretation.entities?.amount === "number"
              ? interpretation.entities.amount
              : existingData.payment?.amount,
          reference:
            typeof interpretation.entities?.reference === "string"
              ? interpretation.entities.reference
              : existingData.payment?.reference,
          date:
            typeof interpretation.entities?.date === "string"
              ? interpretation.entities.date
              : existingData.payment?.date,
          status: "PENDING",
        },
      };

      await this.deps.caseRepo.applyTransition({
        caseId: targetCaseId,
        expectedCaseVersion: fresh.case.version,
        expectedWorkflowVersion: fresh.workflowInstance.version,
        status: fresh.case.status,
        context: {
          workflowType: "BILLING_BALANCE",
          data: mergedContext,
        },
        currentState: fresh.workflowInstance.currentState,
        expiresAt: null,
        departmentId: billingDeptId,
      });
    }

    if (this.deps.escalationService) {
      await this.deps.escalationService.escalateExistingCase({
        caseId: targetCaseId,
        reason: "Comprobante de pago adjunto (documento/imagen)",
        correlationId,
      });
    }

    await this.deps.caseRepo.setAutomationEnabled(targetCaseId, false, {
      reason: "PAYMENT_RECEIPT_ESCALATED",
    });
    await this.deps.conversationRepo.setActiveCaseId(conversationId, targetCaseId);

    const amountFromEntities =
      typeof interpretation.entities?.amount === "number"
        ? interpretation.entities.amount
        : undefined;
    const amountFromTextMatch = text.match(/\$\s*(\d+[\.,]\d{2})|\b(\d+[\.,]\d{2})\b/);
    const textAmountRaw = amountFromTextMatch
      ? (amountFromTextMatch[1] ?? amountFromTextMatch[2])?.replace(",", ".")
      : undefined;
    const textAmount =
      textAmountRaw && Number.isFinite(Number(textAmountRaw)) ? Number(textAmountRaw) : undefined;
    const rawAmount =
      amountFromEntities ??
      textAmount ??
      (inheritedContext.balance as { amount?: number; debt?: number } | undefined)?.amount;
    const amountFormatted =
      typeof rawAmount === "number" && Number.isFinite(rawAmount)
        ? "$" + rawAmount.toFixed(2).replace(".", ",")
        : null;

    const amountStr = amountFormatted ? "de " + amountFormatted + " " : "";
    const replyMessage = (
      "¡Recibido, gracias! 🙌 Estamos verificando tu comprobante de pago " +
      amountStr +
      "y te confirmamos por aquí mismo en cuanto quede listo. ¡Gracias por tu confianza!"
    ).replace("  ", " ");

    await this.deliverFixedReply({
      conversationId,
      correlationId,
      body: replyMessage,
      log,
    });
  }

  private async reopenIfClosed(
    conversationId: string,
    isConvClosedOrResolved: boolean,
    log: Logger,
  ): Promise<void> {
    if (!isConvClosedOrResolved) return;
    log.info({ conversationId }, "reabriendo conversacion resuelta/cerrada tras evaluacion NLU de nueva consulta");
    await this.deps.conversationRepo.setStatus(conversationId, "open");
  }

  private async deliverFixedReply(input: {
    conversationId: string;
    correlationId: string;
    body: string;
    log: Logger;
  }): Promise<void> {
    const conversation = await this.deps.conversationRepo.findById(input.conversationId);
    if (!conversation) {
      input.log.warn("conversacion no encontrada al enviar reply fijo");
      return;
    }
    let externalId: string | null = null;
    let sendFailed = false;
    let errorMessage: string | null = null;
    try {
      const sent = await this.deps.whatsappSender.sendText(conversation.waPhone, input.body);
      externalId = sent.externalId;
    } catch (error) {
      sendFailed = true;
      errorMessage = error instanceof Error ? error.message : String(error);
      input.log.error(
        { err: errorMessage },
        "fallo al enviar reply fijo por WhatsApp",
      );
    }
    const outbound = await this.deps.messageRepo.insertOutbound({
      conversationId: input.conversationId,
      author: "ai",
      body: input.body,
      externalId,
      status: sendFailed ? "failed" : "sent",
      errorMessage: sendFailed ? errorMessage : undefined,
    });
    if (sendFailed) {
      this.deps.broadcaster?.publish({
        type: "MESSAGE_STATUS_UPDATED",
        conversationId: input.conversationId,
        messageId: outbound.id,
        status: "failed",
        errorMessage,
      });
    } else {
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: input.conversationId,
        messageId: outbound.id,
        author: "ai",
      });
    }
  }

  private async sendCustomerReply(input: {
    conversationId: string;
    correlationId: string;
    caseId: string;
    workflowType: string;
    outcome?: Parameters<typeof resolveReplyTemplate>[0]["outcome"];
    context?: CaseContext;
    decision?: "CLARIFY" | "REQUEST_HUMAN";
    customerText?: string;
    log: Logger;
  }): Promise<void> {
    const definition = this.deps.engine.getDefinition(input.workflowType);
    const resolved = resolveReplyTemplate({
      definition,
      outcome: input.outcome,
      decision: input.decision,
      context: input.context,
      customerText: input.customerText,
    });

    const body = await this.deps.composeReply.execute({
      caseId: input.caseId,
      workflowType: input.workflowType,
      stepOutcome: {
        action: resolved.action,
        status: resolved.status as "COMPLETED" | "FAILED" | "WAITING_USER" | "ESCALATED" | "ACTIVE" | "CLARIFY" | "REQUEST_HUMAN",
        result: resolved.resultVars,
      },
      templateHint: resolved.templateHint,
      missingFields: resolved.missingFields,
      customerText: input.customerText,
    });

    const conversation = await this.deps.conversationRepo.findById(input.conversationId);
    if (!conversation) {
      input.log.warn("conversacion no encontrada al enviar reply de IA");
      return;
    }

    let externalId: string | null = null;
    let sendFailed = false;
    let errorMessage: string | null = null;
    let messageType = "text";
    let messageCaption: string | null =
      input.decision === "CLARIFY" ? JSON.stringify({ action: "CLARIFY" }) : null;
    const contextData = input.context && "data" in input.context ? (input.context.data as Record<string, unknown>) : {};
    const pendingContracts = Array.isArray(contextData.pendingContracts)
      ? (contextData.pendingContracts as Array<{ id: string; label?: string; address?: string; sector?: string; contractCode?: string }>)
      : [];

    try {
      if (
        input.outcome?.type === "WAITING_USER" &&
        input.outcome.nextState === "WAITING_USER_DISAMBIGUATE" &&
        pendingContracts.length > 1
      ) {
        try {
          if (this.deps.whatsappSender.sendInteractiveList && pendingContracts.length > 2) {
            const rows = pendingContracts.slice(0, 10).map((c, idx) => {
              const num = idx + 1;
              const sectorPart = c.sector ? ` (${c.sector})` : "";
              const cleanLabel = (c.label || c.address || `Contrato #${c.contractCode || c.id}`).trim();
              const title = `${num}. ${cleanLabel}${sectorPart}`.slice(0, 24);
              const desc = (c.address || (c.sector ? `Sector ${c.sector}` : `ID: ${c.id}`)).trim().slice(0, 72);
              return {
                id: `option_${num}`,
                title,
                description: desc !== title && desc.length > 0 ? desc : undefined,
              };
            });
            const sent = await this.deps.whatsappSender.sendInteractiveList(
              conversation.waPhone,
              body,
              "Ver opciones",
              [{ title: "Servicios disponibles", rows }],
            );
            externalId = sent.externalId;
            messageType = "interactive";
            messageCaption = JSON.stringify({
              type: "list",
              buttonText: "Ver opciones",
              sections: [{ title: "Servicios disponibles", rows }],
            });
          } else if (this.deps.whatsappSender.sendInteractiveButtons && pendingContracts.length === 2) {
            const seenTitles = new Set<string>();
            const buttons = pendingContracts.map((c, idx) => {
              const num = idx + 1;
              const sector = c.sector ? c.sector.trim().toLowerCase() : "";
              const addrMatch = c.address?.match(/(?:OE|N|S|E)?\d+[-\d]*/i)?.[0];
              const contractId = c.contractCode || c.id;

              let title = "";
              if (addrMatch && sector) {
                const candidate = `${num}. ${addrMatch} (${sector})`;
                if (candidate.length <= 20) title = candidate;
              }
              if (!title && addrMatch) {
                const candidate = `${num}. ${addrMatch} (#${contractId})`;
                if (candidate.length <= 20) title = candidate;
              }
              if (!title && sector) {
                const candidate = `${num}. #${contractId} (${sector})`;
                if (candidate.length <= 20) title = candidate;
              }
              if (!title) {
                const candidate = `${num}. Contrato #${contractId}`;
                title = candidate.length <= 20 ? candidate : `Opción ${num}`;
              }

              if (seenTitles.has(title)) {
                title = `${num}. #${contractId}`.slice(0, 20);
              }
              if (seenTitles.has(title)) {
                title = `Opción ${num}`.slice(0, 20);
              }
              seenTitles.add(title);
              return {
                id: `option_${num}`,
                title,
              };
            });
            const sent = await this.deps.whatsappSender.sendInteractiveButtons(
              conversation.waPhone,
              body,
              buttons,
            );
            externalId = sent.externalId;
            messageType = "interactive";
            messageCaption = JSON.stringify({
              type: "buttons",
              buttons,
            });
          } else {
            const sent = await this.deps.whatsappSender.sendText(conversation.waPhone, body);
            externalId = sent.externalId;
          }
        } catch (interactiveError) {
          input.log.warn(
            { err: interactiveError instanceof Error ? interactiveError.message : String(interactiveError) },
            "Fallo al enviar mensaje interactivo (botones/lista), ejecutando fallback inmediato a texto plano",
          );
          messageType = "text";
          messageCaption = null;
          const sent = await this.deps.whatsappSender.sendText(conversation.waPhone, body);
          externalId = sent.externalId;
        }
      } else {
        const sent = await this.deps.whatsappSender.sendText(conversation.waPhone, body);
        externalId = sent.externalId;
      }
    } catch (error) {
      sendFailed = true;
      errorMessage = error instanceof Error ? error.message : String(error);
      input.log.error(
        { err: errorMessage },
        "fallo al enviar reply de IA por WhatsApp; se persiste igual",
      );
    }

    const outbound = await this.deps.messageRepo.insertOutbound({
      conversationId: input.conversationId,
      author: "ai",
      body,
      type: messageType,
      caption: messageCaption,
      externalId,
      status: sendFailed ? "failed" : "sent",
      errorMessage: sendFailed ? errorMessage : undefined,
    });
    if (sendFailed) {
      this.deps.broadcaster?.publish({
        type: "MESSAGE_STATUS_UPDATED",
        conversationId: input.conversationId,
        messageId: outbound.id,
        status: "failed",
        errorMessage,
      });
    } else {
      this.deps.broadcaster?.publish({
        type: "MESSAGE_SENT",
        conversationId: input.conversationId,
        messageId: outbound.id,
        author: "ai",
      });
      if (
        (input.workflowType === "SALES" || input.workflowType === "SALES_PACKAGES") &&
        this.deps.crmBridge?.isEnabled()
      ) {
        void this.deps.crmBridge
          .notifySalesEvent(
            {
              eventId: outbound.externalId || `sales-out-${outbound.id}`,
              eventType: "sales.message.sent",
              occurredAt: new Date().toISOString(),
              conversationId: input.conversationId,
              caseId: input.caseId,
              waPhone: conversation.waPhone,
              fullName: conversation.waProfileName ?? undefined,
              lastMessageBody: body,
            },
            { correlationId: input.correlationId },
          )
          .catch((err) => {
            input.log.warn({ err }, "no se pudo notificar sales.message.sent al CRM");
          });
      }
    }
    input.log.info({ bodyPreview: body.slice(0, 80) }, "respuesta de IA enviada al cliente");
  }

  private async notifyCrmAfterSalesStep(input: {
    conversationId: string;
    correlationId: string;
    caseEntity: Case;
    outcome: Parameters<typeof resolveReplyTemplate>[0]["outcome"];
    customerText?: string;
    log: Logger;
  }): Promise<void> {
    const { crmBridge, conversationRepo, customerRepo } = this.deps;
    if (!crmBridge?.isEnabled()) return;
    if (
      input.caseEntity.workflowType !== "SALES" &&
      input.caseEntity.workflowType !== "SALES_PACKAGES"
    ) {
      return;
    }

    const salesData: Partial<SalesContext> =
      input.caseEntity.context && "data" in input.caseEntity.context
        ? (input.caseEntity.context.data as Partial<SalesContext>)
        : {};

    const isEscalated = input.outcome?.type === "ESCALATED";
    const outcomeNextState =
      input.outcome && "nextState" in input.outcome
        ? (input.outcome as { nextState?: string }).nextState
        : undefined;
    const isNoCoverage =
      input.outcome?.type === "COMPLETED" &&
      (outcomeNextState === "NO_COVERAGE" || salesData.coverage?.hasCoverage === false);

    if (!isEscalated && !isNoCoverage) return;

    const conversation = await conversationRepo.findById(input.conversationId);
    if (!conversation) return;

    const customer =
      conversation.customerId && customerRepo
        ? await customerRepo.findById(conversation.customerId).catch(() => null)
        : null;

    await crmBridge
      .notifySalesEvent(
        {
          eventId: `isp-${input.caseEntity.id}-${isEscalated ? "escalated" : "no-cov"}-${randomUUID().slice(0, 8)}`,
          eventType: isEscalated ? "sales.lead.escalated" : "sales.lead.no_coverage",
          occurredAt: new Date().toISOString(),
          conversationId: input.conversationId,
          caseId: input.caseEntity.id,
          customerId: conversation.customerId ?? undefined,
          waPhone: conversation.waPhone,
          fullName: customer?.fullName || conversation.waProfileName || undefined,
          nationalId: customer?.nationalId ?? undefined,
          requestedSpeed: salesData.requestedSpeed,
          address: salesData.address ?? salesData.mapLocation,
          coordinates: salesData.coordinates,
          coverage: salesData.coverage
            ? {
                hasCoverage: salesData.coverage.hasCoverage,
                zoneName: salesData.coverage.zoneName,
                city: salesData.coverage.city,
                reason: salesData.coverage.reason,
              }
            : { hasCoverage: !isNoCoverage },
          lastMessageBody: input.customerText,
        },
        { correlationId: input.correlationId },
      )
      .catch((err) => {
        input.log.warn({ err }, "fallo notificación de evento SALES al CRM");
      });
  }

  private async escalateToHuman(caseId: string, log: Logger): Promise<void> {
    const aggregate = await this.deps.caseRepo.findById(caseId);
    if (!aggregate) return;
    await this.deps.caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: "HUMAN_ACTIVE",
      context: aggregate.case.context,
      currentState: aggregate.workflowInstance.currentState,
      expiresAt: null,
    });
    await this.deps.caseRepo.setAutomationEnabled(aggregate.case.id, false, {
      reason: "REQUEST_HUMAN",
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_ESCALATED", { reason: "REQUEST_HUMAN" });
    log.info({ caseId }, "caso pasado a HUMAN_ACTIVE por REQUEST_HUMAN");
  }

  private async pauseCase(caseId: string, log: Logger): Promise<void> {
    const aggregate = await this.deps.caseRepo.findById(caseId);
    if (!aggregate) {
      return;
    }
    await this.deps.caseRepo.applyTransition({
      caseId: aggregate.case.id,
      expectedCaseVersion: aggregate.case.version,
      expectedWorkflowVersion: aggregate.workflowInstance.version,
      status: "PAUSED",
      context: aggregate.case.context,
      currentState: aggregate.workflowInstance.currentState,
      expiresAt: aggregate.case.expiresAt,
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_PAUSED", {});
    log.info({ caseId: aggregate.case.id, workflowType: aggregate.case.workflowType }, "caso pausado por cambio de tema");
  }

  private async createCase(
    conversationId: string,
    workflowType: string,
    intent: string,
    log: Logger,
  ): Promise<Case> {
    const definition = this.deps.engine.getDefinition(workflowType);
    if (!definition) {
      throw new DomainError("UNSUPPORTED", `No hay WorkflowDefinition registrada para '${workflowType}'`);
    }

    const departmentId = await this.deps.departmentResolver.resolveDepartmentId(workflowType, intent);
    const expiresAt = new Date(Date.now() + definition.expirationHours * 60 * 60 * 1000);
    const context = seedInitialContext(workflowType, intent);

    const aggregate = await this.deps.caseRepo.create({
      conversationId,
      workflowType,
      departmentId,
      context,
      initialState: definition.initialState,
      expiresAt,
    });
    await this.deps.caseRepo.appendEvent(aggregate.case.id, "CASE_CREATED", { workflowType });
    log.info({ caseId: aggregate.case.id, workflowType, departmentId }, "caso nuevo creado");
    return aggregate.case;
  }
}

function hasCompleteReceipt(entities: Record<string, unknown>): boolean {
  return (
    entities.amount !== undefined &&
    entities.reference !== undefined &&
    entities.date !== undefined
  );
}

function seedPurposeEntities(
  intent: string,
  entities: Record<string, unknown>,
  interpretationType?: string,
): Record<string, unknown> {
  const baseEntities: Record<string, unknown> = { ...entities };
  if (baseEntities.confirm === undefined) {
    if (interpretationType === "CONFIRM") baseEntities.confirm = true;
    else if (interpretationType === "DENY") baseEntities.confirm = false;
  }
  if (intent === "billing.record_payment") {
    return { ...baseEntities, billingPurpose: "record_payment" };
  }
  if (intent === "billing.balance") {
    return { ...baseEntities, billingPurpose: "balance" };
  }
  if (intent === "billing.payment_methods") {
    return { ...baseEntities, billingPurpose: "payment_methods" };
  }
  if (intent === "sales.new_contract") {
    return { ...baseEntities, salesPurpose: "sales" };
  }
  if (intent === "sales.plans") {
    return { ...baseEntities, salesPurpose: "plans" };
  }
  if (intent === "sales.upgrade") {
    return { ...baseEntities, wantsUpgrade: true, salesPurpose: "upgrade" };
  }
  return baseEntities;
}

function seedInitialContext(workflowType: string, intent: string): CaseContext {
  const base = emptyContextFor(workflowType as CaseContext["workflowType"]);
  if (base.workflowType === "BILLING_BALANCE") {
    return {
      ...base,
      data: {
        ...base.data,
        purpose:
          intent === "billing.record_payment"
            ? "record_payment"
            : intent === "billing.payment_methods"
              ? "payment_methods"
              : "balance",
      },
    };
  }
  if (base.workflowType === "SALES" || base.workflowType === "SALES_PACKAGES") {
    let purpose: "sales" | "plans" | "upgrade" = "sales";
    if (intent === "sales.upgrade") purpose = "upgrade";
    else if (intent === "sales.plans") purpose = "plans";
    return {
      ...base,
      data: {
        ...base.data,
        purpose,
      },
    };
  }
  return base;
}

function isClosingSystemMessage(body: string): boolean {
  const lower = body.toLowerCase();
  return body.includes("🔒") || lower.includes("caso completado") || lower.includes("caso cerrado");
}

function looksLikeClosingAckBody(body: string): boolean {
  const lower = body.toLowerCase();
  return (
    lower.includes("con mucho gusto") ||
    lower.includes("excelente día") ||
    lower.includes("excelente dia") ||
    lower.includes("a las órdenes") ||
    lower.includes("a las ordenes") ||
    lower.includes("a tus órdenes") ||
    lower.includes("a tu disposición") ||
    lower.includes("a tu disposicion") ||
    lower.includes("a la orden") ||
    lower.includes("un gusto") ||
    lower.includes("para servirte") ||
    lower.includes("quedamos pendientes") ||
    lower.includes("quedó registrado correctamente")
  );
}

function isNonVerbalPostCloseMessage(text: string, messages: Message[]): boolean {
  if (messages.some(isUnsupportedMessageRecord)) {
    return false;
  }
  if (messages.length > 0 && messages.every((m) => m.type.toLowerCase() === "sticker")) {
    return true;
  }
  const stripped = text
    .replace(/\[Sticker enviado por el cliente\]/gi, "")
    .replace(/\[sticker\]/gi, "")
    .trim();
  return !/[\p{L}\p{N}]/u.test(stripped);
}

function hasAlreadySentPostCloseAck(
  priorChronological: Message[],
  lastCompletedCase: { updatedAt: Date } | null,
): boolean {
  let lastCloseMarkerIdx = -1;
  for (let i = priorChronological.length - 1; i >= 0; i -= 1) {
    const msg = priorChronological[i]!;
    if (msg.author === "system" && isClosingSystemMessage(msg.body)) {
      lastCloseMarkerIdx = i;
      break;
    }
  }

  if (lastCloseMarkerIdx >= 0) {
    const afterClose = priorChronological.slice(lastCloseMarkerIdx + 1);
    if (afterClose.some((m) => m.direction === "outbound" && m.author === "ai")) {
      return true;
    }
  }

  if (lastCompletedCase) {
    const closedAtMs = lastCompletedCase.updatedAt.getTime();
    const aiAckAfterCaseClose = priorChronological.some(
      (m) =>
        m.direction === "outbound" &&
        m.author === "ai" &&
        m.createdAt.getTime() >= closedAtMs - 5000,
    );
    if (aiAckAfterCaseClose) {
      return true;
    }
  }

  const lastOutbound = [...priorChronological]
    .reverse()
    .find((m) => m.direction === "outbound" && m.author !== "system");
  if (lastOutbound && lastOutbound.author === "ai") {
    return looksLikeClosingAckBody(lastOutbound.body) || lastCompletedCase !== null;
  }
  return false;
}
