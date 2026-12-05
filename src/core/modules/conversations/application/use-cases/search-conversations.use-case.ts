import type { MessageAuthor } from "../../domain/message.entity";
import type { ConversationRepositoryPort } from "../ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../ports/message.repository.port";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { ConversationDto } from "./list-conversations.use-case";
import { resolveConversationCases } from "../services/resolve-conversation-cases";

export type ConversationSearchResultDto = ConversationDto & {
  matchedMessage?: {
    id: string;
    body: string;
    author: MessageAuthor;
    createdAt: Date;
  } | null;
};

export type SearchConversationsQuery = {
  query: string;
  limit?: number;
  departmentId?: string;
  userId?: string;
};

/**
 * Búsqueda optimizada y profunda de conversaciones y mensajes en PostgreSQL.
 * Busca por:
 * - Teléfono o cédula del cliente
 * - Nombres y apellidos del titular (customer.full_name)
 * - Nombre de perfil de WhatsApp (wa_profile_name)
 * - Contenido de mensajes históricos usando índice trigram GIN (body ILIKE %q%)
 */
export class SearchConversationsUseCase {
  constructor(
    private readonly conversationRepo: ConversationRepositoryPort,
    private readonly messageRepo: MessageRepositoryPort,
    private readonly caseRepo?: CaseRepositoryPort,
    private readonly agentRepo?: AgentRepositoryPort,
    private readonly departmentRepo?: DepartmentRepositoryPort,
  ) {}

  async execute(input: SearchConversationsQuery): Promise<ConversationSearchResultDto[]> {
    const cleanQ = input.query.trim();
    if (!cleanQ) return [];

    const requestedLimit = input.limit ?? 25;
    const hasCaseFilter = Boolean(input.departmentId || input.userId);
    const fetchLimit = hasCaseFilter ? Math.min(requestedLimit * 4, 100) : requestedLimit;
    const matches = await this.conversationRepo.search(cleanQ, { limit: fetchLimit });
    if (matches.length === 0) return [];

    const convIds = matches.map((m) => m.conversation.id);
    const [lastMap, slaTimestampsMap] = await Promise.all([
      this.messageRepo.findLastByConversationIds(convIds),
      this.messageRepo.findSlaTimestampsByConversationIds
        ? this.messageRepo.findSlaTimestampsByConversationIds(convIds)
        : Promise.resolve(new Map()),
    ]);

    const dtos: ConversationSearchResultDto[] = [];

    for (const { conversation: conv, matchedMessage } of matches) {
      if (dtos.length >= requestedLimit) break;
      const cases = this.caseRepo ? await this.caseRepo.listByConversation(conv.id) : [];
      const { activeCase: activeAggregate, recordCase, filterCase } = resolveConversationCases(
        conv,
        cases,
      );

      if (input.departmentId) {
        if (!filterCase || filterCase.departmentId !== input.departmentId) {
          continue;
        }
      }

      if (input.userId) {
        const recordCtx = recordCase?.context as Record<string, unknown> | undefined;
        const effectiveFilterAgentId =
          recordCase && !activeAggregate
            ? ((recordCtx?.closedByAgentId as string | undefined) || recordCase.assignedAgentId)
            : (filterCase?.assignedAgentId ?? null);

        if (input.userId === "unassigned") {
          if (filterCase && effectiveFilterAgentId !== null) {
            continue;
          }
        } else if (!filterCase || effectiveFilterAgentId !== input.userId) {
          continue;
        }
      }

      let activeCaseDto: ConversationDto["activeCase"] = null;
      let lastAttendedBy: ConversationDto["lastAttendedBy"] = null;

      if (recordCase) {
        let agentName: string | null = null;
        const caseCtx = recordCase.context as Record<string, unknown> | undefined;
        const effectiveAgentId =
          (caseCtx?.closedByAgentId as string | undefined) || recordCase.assignedAgentId;
        if (effectiveAgentId && this.agentRepo) {
          const ag = await this.agentRepo.findById(effectiveAgentId);
          if (ag) agentName = ag.name;
        }
        if (!agentName && caseCtx?.closedByAgentName) {
          agentName = String(caseCtx.closedByAgentName);
        }
        lastAttendedBy = {
          agentId: effectiveAgentId,
          agentName,
        };
      }

      if (activeAggregate && this.caseRepo) {
        const autoState = await this.caseRepo.getAutomationState(activeAggregate.id);
        let assignedAgentName: string | null = null;
        let departmentName: string | null = null;
        let departmentSlug: string | null = null;

        if (activeAggregate.assignedAgentId && this.agentRepo) {
          const ag = await this.agentRepo.findById(activeAggregate.assignedAgentId);
          if (ag) assignedAgentName = ag.name;
        }
        if (activeAggregate.departmentId && this.departmentRepo) {
          const dept = await this.departmentRepo.findById(activeAggregate.departmentId);
          if (dept) {
            departmentName = dept.name;
            departmentSlug = dept.slug;
          }
        }

        const scheduling = activeAggregate.context?.schedulingMetadata;
        activeCaseDto = {
          id: activeAggregate.id,
          status: activeAggregate.status,
          workflowType: activeAggregate.workflowType,
          departmentId: activeAggregate.departmentId,
          departmentName,
          departmentSlug,
          assignedAgentId: activeAggregate.assignedAgentId,
          assignedAgentName,
          automationEnabled: autoState
            ? autoState.enabled
            : activeAggregate.status !== "HUMAN_ACTIVE" && activeAggregate.status !== "ESCALATED",
          disabledReason: autoState?.disabledReason ?? null,
          scheduledAt: scheduling?.scheduledAt ?? null,
          scheduleTag: scheduling?.scheduleTag ?? null,
        };
      }

      const last = lastMap.get(conv.id) ?? null;
      const slaTs = slaTimestampsMap.get(conv.id);

      dtos.push({
        ...conv,
        lastMessagePreview: last
          ? {
              id: last.id,
              body: last.body,
              type: last.type,
              caption: last.caption,
              filename: last.filename,
              author: last.author,
              direction: last.direction,
              createdAt: last.createdAt,
            }
          : null,
        lastCustomerMessageAt: slaTs?.lastCustomerMessageAt ?? null,
        lastAgentMessageAt: slaTs?.lastAgentMessageAt ?? null,
        activeCase: activeCaseDto,
        lastAttendedBy,
        matchedMessage,
      });
    }

    return dtos;
  }
}

