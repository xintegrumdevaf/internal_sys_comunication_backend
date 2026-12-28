import type { Conversation, ConversationStatus } from "../../domain/conversation.entity";
import type { MessageAuthor } from "../../domain/message.entity";
import type { ConversationRepositoryPort, ListConversationsFilter } from "../ports/conversation.repository.port";
import type { MessageRepositoryPort } from "../ports/message.repository.port";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";

import type { Case } from "../../../cases/domain/case.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import { resolveConversationCases } from "../services/resolve-conversation-cases";

export type LastAttendedByDto = {
  agentId: string | null;
  agentName: string | null;
};

export type ConversationDto = Conversation & {
  lastMessagePreview: {
    id?: string;
    body: string;
    type?: string;
    caption?: string | null;
    filename?: string | null;
    author: MessageAuthor;
    direction: "inbound" | "outbound";
    createdAt: Date;
  } | null;
  lastCustomerMessageAt?: Date | null;
  lastAgentMessageAt?: Date | null;
  activeCase?: {
    id: string;
    status: string;
    workflowType: string;
    departmentId: string | null;
    departmentName?: string | null;
    departmentSlug?: string | null;
    assignedAgentId: string | null;
    assignedAgentName?: string | null;
    automationEnabled: boolean;
    disabledReason?: string | null;
    scheduledAt?: string | null;
    scheduleTag?: string | null;
  } | null;
  /**
   * Solo en conversaciones resueltas o cerradas, cuando ya no hay caso activo.
   * Identifica a la última persona asignada a ese caso. No reabre ni reasigna nada.
   */
  lastAttendedBy?: LastAttendedByDto | null;
};

export type ListConversationsQuery = ListConversationsFilter & {
  departmentId?: string;
  userId?: string;
};

/**
 * Lista conversaciones con `lastMessagePreview` (03_API_CONTRACT.md §C.4)
 * y filtros opcionales departmentId/userId. Con un caso vivo se filtra solo
 * por ese caso. En resueltas y cerradas, sin caso vivo, se usa el último caso
 * para saber quién lo atendió.
 */
export class ListConversationsUseCase {
  constructor(
    private readonly conversationRepo: ConversationRepositoryPort,
    private readonly messageRepo: MessageRepositoryPort,
    private readonly caseRepo?: CaseRepositoryPort,
    private readonly agentRepo?: AgentRepositoryPort,
    private readonly departmentRepo?: DepartmentRepositoryPort,
  ) {}

  private async loadCasesMap(conversationIds: string[]): Promise<Map<string, Case[]>> {
    if (!this.caseRepo || conversationIds.length === 0) {
      return new Map();
    }
    if (this.caseRepo.listByConversationIds) {
      return this.caseRepo.listByConversationIds(conversationIds);
    }
    const entries = await Promise.all(
      conversationIds.map(async (id) => [id, await this.caseRepo!.listByConversation(id)] as const),
    );
    return new Map(entries);
  }

  private async loadAutomationMap(caseIds: string[]) {
    if (!this.caseRepo || caseIds.length === 0) {
      return new Map();
    }
    if (this.caseRepo.getAutomationStatesByCaseIds) {
      return this.caseRepo.getAutomationStatesByCaseIds(caseIds);
    }
    const entries = await Promise.all(
      caseIds.map(async (id) => [id, await this.caseRepo!.getAutomationState(id)] as const),
    );
    return new Map(entries.flatMap(([id, state]) => (state ? [[id, state] as const] : [])));
  }

  async execute(filter: ListConversationsQuery): Promise<ConversationDto[]> {
    const hasCaseLevelFilter = Boolean(filter.departmentId || filter.userId);

    // Nunca aplicar LIMIT/OFFSET en SQL antes de filtrar por departmentId/userId,
    // porque truncaría los resultados globales antes de evaluar el caso activo y
    // haría desaparecer conversaciones asignadas o de un área específica.
    const rawConversations = await this.conversationRepo.list({
      status: filter.status,
      departmentId: filter.departmentId,
      userId: filter.userId,
      from: filter.from,
      to: filter.to,
      limit: hasCaseLevelFilter ? undefined : filter.limit,
      offset: hasCaseLevelFilter ? undefined : filter.offset,
    });
    if (rawConversations.length === 0) return [];

    // Cargar casos por conversación en lote (evita N+1 por cada chat)
    const casesByConversation = await this.loadCasesMap(rawConversations.map((c) => c.id));

    type ResolvedItem = {
      conv: Conversation;
      activeAggregate: Case | null;
      recordCase: Case | null;
    };

    const resolvedItems: ResolvedItem[] = [];

    for (const conv of rawConversations) {
      const cases = casesByConversation.get(conv.id) ?? [];
      const { activeCase: activeAggregate, recordCase, filterCase } = resolveConversationCases(
        conv,
        cases,
      );

      if (filter.departmentId) {
        if (!filterCase || filterCase.departmentId !== filter.departmentId) {
          continue;
        }
      }

      if (filter.userId) {
        const recordCtx = recordCase?.context as Record<string, unknown> | undefined;
        const effectiveFilterAgentId =
          recordCase && !activeAggregate
            ? ((recordCtx?.closedByAgentId as string | undefined) || recordCase.assignedAgentId)
            : (filterCase?.assignedAgentId ?? null);

        if (filter.userId === "unassigned") {
          if (filterCase && effectiveFilterAgentId !== null) {
            continue;
          }
        } else if (!filterCase || effectiveFilterAgentId !== filter.userId) {
          continue;
        }
      }

      resolvedItems.push({ conv, activeAggregate, recordCase });
    }

    if (resolvedItems.length === 0) return [];

    if (!filter.status) {
      resolvedItems.sort((a, b) => {
        const aActive = a.conv.status === "open" || a.conv.status === "pending" ? 0 : 1;
        const bActive = b.conv.status === "open" || b.conv.status === "pending" ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return b.conv.lastActivityAt.getTime() - a.conv.lastActivityAt.getTime();
      });
    }

    const pageStart = hasCaseLevelFilter && typeof filter.offset === "number" && filter.offset > 0
      ? filter.offset
      : 0;
    const pageItems =
      hasCaseLevelFilter && typeof filter.limit === "number" && filter.limit > 0
        ? resolvedItems.slice(pageStart, pageStart + filter.limit)
        : pageStart > 0
          ? resolvedItems.slice(pageStart)
          : resolvedItems;

    if (pageItems.length === 0) return [];

    const activeCaseIds = pageItems
      .map((item) => item.activeAggregate?.id)
      .filter((id): id is string => Boolean(id));

    const convIds = pageItems.map((item) => item.conv.id);
    const [lastMap, slaTimestampsMap, automationMap, agentsList, departmentsList] =
      await Promise.all([
        this.messageRepo.findLastByConversationIds(convIds),
        this.messageRepo.findSlaTimestampsByConversationIds
          ? this.messageRepo.findSlaTimestampsByConversationIds(convIds)
          : Promise.resolve(new Map()),
        this.loadAutomationMap(activeCaseIds),
        this.agentRepo ? this.agentRepo.list() : Promise.resolve([]),
        this.departmentRepo ? this.departmentRepo.list() : Promise.resolve([]),
      ]);

    const agentById = new Map(agentsList.map((a) => [a.id, a]));
    const deptById = new Map(departmentsList.map((d) => [d.id, d]));
    const dtos: ConversationDto[] = [];

    for (const { conv, activeAggregate, recordCase } of pageItems) {
      const last = lastMap.get(conv.id) ?? null;
      let activeCaseDto: ConversationDto["activeCase"] = null;
      let lastAttendedBy: ConversationDto["lastAttendedBy"] = null;

      if (recordCase) {
        const caseCtx = recordCase.context as Record<string, unknown> | undefined;
        const effectiveAgentId = (caseCtx?.closedByAgentId as string | undefined) || recordCase.assignedAgentId;
        let agentName: string | null = effectiveAgentId ? (agentById.get(effectiveAgentId)?.name ?? null) : null;
        if (!agentName && caseCtx?.closedByAgentName) {
          agentName = String(caseCtx.closedByAgentName);
        }
        lastAttendedBy = {
          agentId: effectiveAgentId,
          agentName,
        };
      }

      if (activeAggregate) {
        const autoState = automationMap.get(activeAggregate.id) ?? null;
        const assignedAgentName = activeAggregate.assignedAgentId
          ? (agentById.get(activeAggregate.assignedAgentId)?.name ?? null)
          : null;
        const dept = activeAggregate.departmentId
          ? deptById.get(activeAggregate.departmentId)
          : undefined;

        const scheduling = activeAggregate.context?.schedulingMetadata;
        activeCaseDto = {
          id: activeAggregate.id,
          status: activeAggregate.status,
          workflowType: activeAggregate.workflowType,
          departmentId: activeAggregate.departmentId,
          departmentName: dept?.name ?? null,
          departmentSlug: dept?.slug ?? null,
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
      });
    }

    return dtos;
  }
}

export type { ConversationStatus };
