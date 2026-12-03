import { notFound } from "../../../../../shared/errors/domain-errors";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { Message } from "../../domain/message.entity";
import type { ConversationRepositoryPort } from "../ports/conversation.repository.port";
import type { MessageRepositoryPort, ListMessagesOptions } from "../ports/message.repository.port";

const CLOSE_MESSAGE_PATTERN =
  /caso completado por|caso resuelto autom|conversación cerrada por/i;

export class ListMessagesUseCase {
  constructor(
    private readonly conversationRepo: ConversationRepositoryPort,
    private readonly messageRepo: MessageRepositoryPort,
    private readonly caseRepo?: CaseRepositoryPort,
    private readonly agentRepo?: AgentRepositoryPort,
  ) {}

  async execute(conversationId: string, options: ListMessagesOptions = {}): Promise<Message[]> {
    const conversation = await this.conversationRepo.findById(conversationId);
    if (!conversation) {
      throw notFound(`Conversacion ${conversationId} no encontrada`);
    }
    const messages = await this.messageRepo.listByConversation(conversationId, options);

    if (!this.caseRepo || typeof this.caseRepo.listByConversation !== "function") {
      return messages;
    }

    const cases = await this.caseRepo.listByConversation(conversationId);
    const completedCases = cases.filter((c) => c.status === "COMPLETED");
    if (completedCases.length === 0) {
      return messages;
    }

    const cursorMs = options.cursor ? new Date(options.cursor).getTime() : null;
    const validCursorMs = cursorMs !== null && !Number.isNaN(cursorMs) ? cursorMs : null;
    const hasMoreOlder = Boolean(options.limit && options.limit > 0 && messages.length >= options.limit);
    const minWindowMs = hasMoreOlder && messages.length > 0 ? messages[0]!.createdAt.getTime() : null;

    const agentNameCache = new Map<string, string | null>();
    const syntheticCloseMarkers: Message[] = [];

    for (const completed of completedCases) {
      const rawCtx = completed.context as unknown as Record<string, unknown> | undefined;
      const closedAtRaw = typeof rawCtx?.closedAt === "string" ? rawCtx.closedAt : null;
      const parsedClosedAt = closedAtRaw ? new Date(closedAtRaw) : null;
      const closedAt =
        parsedClosedAt && !Number.isNaN(parsedClosedAt.getTime())
          ? parsedClosedAt
          : completed.updatedAt;
      const closedAtMs = closedAt.getTime();

      if (validCursorMs !== null && closedAtMs >= validCursorMs) {
        continue;
      }
      if (minWindowMs !== null && closedAtMs < minWindowMs) {
        continue;
      }

      const alreadyHasCloseMessage = messages.some((m) => {
        if (m.author !== "system" || !CLOSE_MESSAGE_PATTERN.test(m.body)) {
          return false;
        }
        if (m.caseId && m.caseId === completed.id) {
          return true;
        }
        return Math.abs(m.createdAt.getTime() - closedAtMs) <= 5 * 60 * 1000;
      });
      if (alreadyHasCloseMessage) {
        continue;
      }

      const closedByAgentId =
        typeof rawCtx?.closedByAgentId === "string"
          ? rawCtx.closedByAgentId
          : completed.assignedAgentId;
      let actorName =
        typeof rawCtx?.closedByAgentName === "string" && rawCtx.closedByAgentName.trim()
          ? rawCtx.closedByAgentName.trim()
          : null;

      if (!actorName && closedByAgentId && this.agentRepo) {
        if (!agentNameCache.has(closedByAgentId)) {
          const agent = await this.agentRepo.findById(closedByAgentId);
          agentNameCache.set(closedByAgentId, agent?.name ?? null);
        }
        actorName = agentNameCache.get(closedByAgentId) ?? null;
      }

      const reasonLabel =
        rawCtx?.closeReason === "CLIENT_NO_RESPONSE" ? "Cliente no respondió" : "Resuelto";
      const resolutionNote =
        typeof rawCtx?.resolutionNote === "string" && rawCtx.resolutionNote.trim()
          ? ` • Nota: ${rawCtx.resolutionNote.trim()}`
          : "";

      const body = actorName
        ? `🔒 Caso completado por ${actorName} • Motivo: ${reasonLabel}${resolutionNote}`
        : "✅ Caso resuelto automáticamente por el asistente IA.";

      syntheticCloseMarkers.push({
        id: `case-closed-${completed.id}`,
        conversationId,
        caseId: completed.id,
        direction: "outbound",
        author: "system",
        agentId: closedByAgentId ?? null,
        agentName: actorName,
        externalId: null,
        body,
        type: "text",
        mediaId: null,
        mimeType: null,
        caption: null,
        filename: null,
        status: "sent",
        errorMessage: null,
        createdAt: closedAt,
      });
    }

    if (syntheticCloseMarkers.length === 0) {
      return messages;
    }

    return [...messages, ...syntheticCloseMarkers].sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
    );
  }
}
