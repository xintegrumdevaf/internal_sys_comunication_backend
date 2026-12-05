import { randomUUID } from "node:crypto";
import type { Conversation, ConversationStatus } from "../../src/core/modules/conversations/domain/conversation.entity";
import type {
  ConversationRepositoryPort,
  ConversationSearchMatch,
  ListConversationsFilter,
} from "../../src/core/modules/conversations/application/ports/conversation.repository.port";
import type { Message, MessageStatus } from "../../src/core/modules/conversations/domain/message.entity";
import type {
  InsertHistoricalMessageInput,
  InsertInboundMessageInput,
  InsertOutboundMessageInput,
  MessageRepositoryPort,
} from "../../src/core/modules/conversations/application/ports/message.repository.port";
import type { WhatsAppSenderPort } from "../../src/core/modules/conversations/application/ports/whatsapp-sender.port";
import type {
  CreateDepartmentInput,
  UpdateDepartmentInput,
  CreateDepartmentCaseRoutingInput,
  UpdateDepartmentCaseRoutingInput,
  DepartmentRepositoryPort,
} from "../../src/core/modules/departments/application/ports/department.repository.port";
import type { Department } from "../../src/core/modules/departments/domain/department.entity";
import type { DepartmentCaseRouting } from "../../src/core/modules/departments/domain/department-case-routing.entity";
import type { QuickReply, QuickReplyFilter } from "../../src/core/modules/quick-replies/domain/quick-reply.entity";
import type { QuickReplyRepositoryPort } from "../../src/core/modules/quick-replies/application/ports/quick-reply.repository.port";

/**
 * Fakes en memoria (docs/skills/testing-strategy.md).
 */
export class ConversationRepositoryFake implements ConversationRepositoryPort {
  readonly conversations = new Map<string, Conversation>();

  seed(conversation: Conversation): Conversation {
    this.conversations.set(conversation.id, conversation);
    return conversation;
  }

  createOpen(overrides: Partial<Conversation> = {}): Conversation {
    const now = new Date();
    const conversation: Conversation = {
      id: randomUUID(),
      waPhone: `+59399${randomUUID().slice(0, 7)}`,
      customerId: null,
      activeCaseId: null,
      status: "open",
      lastActivityAt: now,
      createdAt: now,
      updatedAt: now,
      waProfileName: null,
      unreadCount: 0,
      ...overrides,
    };
    return this.seed(conversation);
  }

  async findById(id: string): Promise<Conversation | null> {
    return this.conversations.get(id) ?? null;
  }

  async findByWaPhone(waPhone: string): Promise<Conversation | null> {
    return [...this.conversations.values()].find((c) => c.waPhone === waPhone) ?? null;
  }

  async findOrCreateByWaPhone(waPhone: string): Promise<Conversation> {
    const existing = await this.findByWaPhone(waPhone);
    return existing ?? this.createOpen({ waPhone });
  }

  async touchLastActivity(id: string): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, lastActivityAt: new Date() });
    }
  }

  async setLastActivityAt(id: string, date: Date): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, lastActivityAt: date });
    }
  }

  async incrementUnreadCount(id: string): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, unreadCount: conversation.unreadCount + 1 });
    }
  }

  async resetUnreadCount(id: string): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, unreadCount: 0 });
    }
  }

  async list(filter: ListConversationsFilter): Promise<Conversation[]> {
    let items = [...this.conversations.values()];
    if (filter.status) {
      items = items.filter((c) => c.status === filter.status);
      items.sort((a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime());
    } else {
      items.sort((a, b) => {
        const aActive = a.status === "open" || a.status === "pending" ? 0 : 1;
        const bActive = b.status === "open" || b.status === "pending" ? 0 : 1;
        if (aActive !== bActive) return aActive - bActive;
        return b.lastActivityAt.getTime() - a.lastActivityAt.getTime();
      });
    }
    const start = typeof filter.offset === "number" && filter.offset > 0 ? filter.offset : 0;
    if (typeof filter.limit === "number" && filter.limit > 0) {
      return items.slice(start, start + filter.limit);
    }
    return start > 0 ? items.slice(start) : items;
  }

  async setActiveCaseId(id: string, caseId: string | null): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, activeCaseId: caseId });
    }
  }

  async setCustomerId(id: string, customerId: string | null): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, customerId });
    }
  }

  async setWaProfileName(id: string, name: string): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, waProfileName: name });
    }
  }

  async setStatus(id: string, status: ConversationStatus): Promise<void> {
    const conversation = this.conversations.get(id);
    if (conversation) {
      this.conversations.set(id, { ...conversation, status });
    }
  }

  async listStaleOpenWithoutCase(input: {
    cutoff: Date;
    maxAgeCutoff: Date;
    limit?: number;
  }): Promise<Conversation[]> {
    const results = [...this.conversations.values()]
      .filter(
        (c) =>
          c.status === "open" &&
          c.activeCaseId === null &&
          c.lastActivityAt.getTime() <= input.cutoff.getTime() &&
          c.lastActivityAt.getTime() >= input.maxAgeCutoff.getTime(),
      )
      .sort((a, b) => a.lastActivityAt.getTime() - b.lastActivityAt.getTime());
    return results.slice(0, input.limit ?? 30);
  }

  async search(query: string, options?: { limit?: number }): Promise<ConversationSearchMatch[]> {
    const q = query.toLowerCase();
    const matches: ConversationSearchMatch[] = [];
    for (const c of this.conversations.values()) {
      if (
        c.waPhone.toLowerCase().includes(q) ||
        (c.waProfileName ?? "").toLowerCase().includes(q) ||
        (c.customerName ?? "").toLowerCase().includes(q)
      ) {
        matches.push({ conversation: c, matchedMessage: null });
      }
    }
    return matches.slice(0, options?.limit ?? 25);
  }
}

export class MessageRepositoryFake implements MessageRepositoryPort {
  readonly messages: Message[] = [];

  seedText(conversationId: string, body: string, overrides: Partial<Message> = {}): Message {
    const message: Message = {
      id: randomUUID(),
      conversationId,
      caseId: null,
      direction: "inbound",
      author: "customer",
      agentId: null,
      agentName: null,
      externalId: randomUUID(),
      body,
      type: "text",
      mediaId: null,
      mimeType: null,
      caption: null,
      filename: null,
      status: overrides.status ?? "delivered",
      errorMessage: overrides.errorMessage ?? null,
      createdAt: new Date(),
      ...overrides,
    };
    this.messages.push(message);
    return message;
  }

  async insertInbound(input: InsertInboundMessageInput): Promise<{ message: Message; isDuplicate: boolean; isEdited?: boolean }> {
    const existing = this.messages.find(
      (m) => m.conversationId === input.conversationId && m.externalId === input.externalId,
    );
    if (existing) {
      if (existing.body !== input.body || existing.caption !== (input.caption ?? null)) {
        existing.body = input.body;
        existing.caption = input.caption ?? null;
        return { message: existing, isDuplicate: false, isEdited: true };
      }
      return { message: existing, isDuplicate: true, isEdited: false };
    }
    const quoted =
      input.replyToMessageId || input.replyToExternalId
        ? this.messages.find(
            (m) =>
              m.conversationId === input.conversationId &&
              (m.id === input.replyToMessageId ||
                (Boolean(input.replyToExternalId) && m.externalId === input.replyToExternalId)),
          )
        : null;

    const message = this.seedText(input.conversationId, input.body, {
      externalId: input.externalId,
      type: input.type,
      mediaId: input.mediaId ?? null,
      mimeType: input.mimeType ?? null,
      caption: input.caption ?? null,
      filename: input.filename ?? null,
      replyToExternalId: input.replyToExternalId ?? null,
      replyToMessageId: quoted?.id ?? input.replyToMessageId ?? null,
      isForwarded: Boolean(input.isForwarded),
      replyTo: quoted
        ? {
            id: quoted.id,
            externalId: quoted.externalId ?? null,
            author: quoted.author,
            body: quoted.body,
            type: quoted.type,
            mediaId: quoted.mediaId ?? null,
            caption: quoted.caption ?? null,
            filename: quoted.filename ?? null,
            agentName: quoted.agentName ?? null,
          }
        : null,
      status: input.status ?? "delivered",
      errorMessage: input.errorMessage ?? null,
      createdAt: input.createdAt ?? new Date(),
    });
    return { message, isDuplicate: false, isEdited: false };
  }

  async insertOutbound(input: InsertOutboundMessageInput): Promise<Message> {
    const quoted =
      input.replyToMessageId || input.replyToExternalId
        ? this.messages.find(
            (m) =>
              m.conversationId === input.conversationId &&
              (m.id === input.replyToMessageId ||
                (Boolean(input.replyToExternalId) && m.externalId === input.replyToExternalId)),
          )
        : null;

    const message: Message = {
      id: randomUUID(),
      conversationId: input.conversationId,
      caseId: input.caseId ?? null,
      direction: "outbound",
      author: input.author,
      agentId: input.agentId ?? null,
      agentName: null,
      externalId: input.externalId ?? null,
      body: input.body,
      type: input.type ?? "text",
      mediaId: input.mediaId ?? null,
      mimeType: input.mimeType ?? null,
      caption: input.caption ?? null,
      filename: input.filename ?? null,
      replyToExternalId: input.replyToExternalId ?? null,
      replyToMessageId: quoted?.id ?? input.replyToMessageId ?? null,
      replyTo: quoted
        ? {
            id: quoted.id,
            externalId: quoted.externalId ?? null,
            author: quoted.author,
            body: quoted.body,
            type: quoted.type,
            mediaId: quoted.mediaId ?? null,
            caption: quoted.caption ?? null,
            filename: quoted.filename ?? null,
            agentName: quoted.agentName ?? null,
          }
        : null,
      isForwarded: false,
      status: input.status ?? "sent",
      errorMessage: input.errorMessage ?? null,
      createdAt: new Date(),
    };
    this.messages.push(message);
    return message;
  }

  async insertHistorical(input: InsertHistoricalMessageInput): Promise<{ message: Message; isDuplicate: boolean }> {
    const existing = this.messages.find(
      (m) => m.conversationId === input.conversationId && m.externalId === input.externalId,
    );
    if (existing) return { message: existing, isDuplicate: true };
    const message: Message = {
      id: randomUUID(),
      conversationId: input.conversationId,
      caseId: null,
      direction: input.direction,
      author: input.author,
      agentId: null,
      agentName: null,
      externalId: input.externalId,
      body: input.body,
      type: input.type ?? "text",
      mediaId: input.mediaId ?? null,
      mimeType: input.mimeType ?? null,
      caption: input.caption ?? null,
      filename: input.filename ?? null,
      status: input.status ?? (input.direction === "inbound" ? "delivered" : "sent"),
      errorMessage: input.errorMessage ?? null,
      createdAt: input.createdAt,
    };
    this.messages.push(message);
    return { message, isDuplicate: false };
  }

  async updateStatusByExternalId(
    externalId: string,
    status: MessageStatus,
    errorMessage?: string | null,
  ): Promise<Message | null> {
    const msg = this.messages.find((m) => m.externalId === externalId);
    if (!msg) return null;
    msg.status = status;
    msg.errorMessage = errorMessage ?? null;
    return msg;
  }

  async listByCaseAuthors(
    caseId: string,
    authors: Array<"customer" | "agent">,
  ): Promise<Message[]> {
    const set = new Set(authors);
    return this.messages
      .filter((m) => m.caseId === caseId && set.has(m.author as "customer" | "agent"))
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  }

  async listDistinctAgentIdsByCase(caseId: string): Promise<string[]> {
    const agents = new Set<string>();
    for (const m of this.messages) {
      if (m.caseId === caseId && m.author === "agent" && m.agentId) {
        agents.add(m.agentId);
      }
    }
    return [...agents];
  }

  async listByConversation(
    conversationId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<Message[]> {
    let list = this.messages
      .filter((m) => m.conversationId === conversationId)
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    if (options.cursor) {
      const cursorTs = new Date(options.cursor).getTime();
      list = list.filter((m) => m.createdAt.getTime() < cursorTs);
    }
    if (options.limit && options.limit > 0) {
      list = list.slice(-options.limit);
    }
    return list;
  }

  async findByIds(ids: string[]): Promise<Message[]> {
    const set = new Set(ids);
    return this.messages.filter((m) => set.has(m.id));
  }

  async findLastByConversationIds(conversationIds: string[]): Promise<Map<string, Message>> {
    const set = new Set(conversationIds);
    const map = new Map<string, Message>();
    for (const message of this.messages) {
      if (!set.has(message.conversationId)) continue;
      const prev = map.get(message.conversationId);
      if (!prev || message.createdAt > prev.createdAt) {
        map.set(message.conversationId, message);
      }
    }
    return map;
  }

  async findSlaTimestampsByConversationIds(
    conversationIds: string[],
  ): Promise<Map<string, { lastCustomerMessageAt: Date | null; lastAgentMessageAt: Date | null }>> {
    const set = new Set(conversationIds);
    const map = new Map<
      string,
      { lastCustomerMessageAt: Date | null; lastAgentMessageAt: Date | null }
    >();
    for (const message of this.messages) {
      if (!set.has(message.conversationId)) continue;
      const entry = map.get(message.conversationId) ?? {
        lastCustomerMessageAt: null,
        lastAgentMessageAt: null,
      };
      if (message.author === "customer" || message.direction === "inbound") {
        if (!entry.lastCustomerMessageAt || message.createdAt > entry.lastCustomerMessageAt) {
          entry.lastCustomerMessageAt = message.createdAt;
        }
      }
      if (message.author === "agent") {
        if (!entry.lastAgentMessageAt || message.createdAt > entry.lastAgentMessageAt) {
          entry.lastAgentMessageAt = message.createdAt;
        }
      }
      map.set(message.conversationId, entry);
    }
    return map;
  }

  async updateMessageBodyByExternalId(
    externalId: string,
    newBody: string,
  ): Promise<{ updated: boolean; message: Message | null }> {
    const msg = this.messages.find((m) => m.externalId === externalId);
    if (!msg) return { updated: false, message: null };
    const prev = msg.body;
    msg.body = newBody;
    msg.editedAt = new Date();
    msg.editHistory = [
      ...(msg.editHistory || []),
      { previousBody: prev, editedAt: new Date().toISOString() },
    ];
    return { updated: true, message: msg };
  }

  async findByExternalId(externalId: string): Promise<Message | null> {
    return this.messages.find((m) => m.externalId === externalId) || null;
  }

  async findRecentOutbound(
    conversationId: string,
    options: { externalId?: string | null; body?: string; maxAgeSeconds?: number },
  ): Promise<Message | null> {
    const maxAge = options.maxAgeSeconds ?? 60;
    const since = new Date(Date.now() - maxAge * 1000);
    const outbounds = this.messages.filter(
      (m) => m.conversationId === conversationId && m.direction === "outbound",
    );
    if (options.externalId) {
      const found = outbounds.find((m) => m.externalId === options.externalId);
      if (found) return found;
    }
    if (options.body) {
      const cleanBody = options.body.trim();
      const found = outbounds
        .filter((m) => m.createdAt >= since)
        .reverse()
        .find(
          (m) =>
            m.body.trim() === cleanBody ||
            m.body.trim().startsWith(cleanBody.slice(0, 40)) ||
            cleanBody.startsWith(rTrim(m.body.trim(), 40)),
        );
      if (found) return found;
    }
    return null;
  }

  async updateExternalId(messageId: string, externalId: string): Promise<void> {
    const msg = this.messages.find((m) => m.id === messageId);
    if (msg && (!msg.externalId || msg.externalId === "")) {
      msg.externalId = externalId;
    }
  }
}

function rTrim(s: string, len: number): string {
  return s.slice(0, len);
}

export class WhatsAppSenderFake implements WhatsAppSenderPort {
  readonly sent: Array<{ waPhone: string; body: string }> = [];
  readonly sentTemplates: Array<{
    waPhone: string;
    templateName: string;
    languageCode?: string;
    parameters?: string[];
  }> = [];
  readonly sentButtons: Array<{
    waPhone: string;
    bodyText: string;
    buttons: import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").WhatsAppInteractiveButton[];
  }> = [];
  readonly sentLists: Array<{
    waPhone: string;
    bodyText: string;
    buttonText: string;
    sections: import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").WhatsAppInteractiveListSection[];
  }> = [];
  readonly sentMedia: import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").SendWhatsAppMediaInput[] = [];

  async sendMedia(
    input: import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").SendWhatsAppMediaInput,
  ): Promise<import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").SendWhatsAppMediaOutput> {
    this.sentMedia.push(input);
    return { externalId: `wamid.media.${randomUUID()}`, remoteMediaId: "remote-media-id" };
  }

  async sendText(waPhone: string, body: string): Promise<{ externalId: string }> {
    this.sent.push({ waPhone, body });
    return { externalId: `wamid.${randomUUID()}` };
  }

  async sendTemplate(
    waPhone: string,
    templateName: string,
    languageCode?: string,
    parameters?: string[],
  ): Promise<{ externalId: string }> {
    this.sentTemplates.push({ waPhone, templateName, languageCode, parameters });
    return { externalId: `wamid.template.${randomUUID()}` };
  }

  async sendInteractiveButtons(
    waPhone: string,
    bodyText: string,
    buttons: import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").WhatsAppInteractiveButton[],
  ): Promise<{ externalId: string }> {
    this.sentButtons.push({ waPhone, bodyText, buttons });
    return { externalId: `wamid.buttons.${randomUUID()}` };
  }

  async sendInteractiveList(
    waPhone: string,
    bodyText: string,
    buttonText: string,
    sections: import("../../src/core/modules/conversations/application/ports/whatsapp-sender.port").WhatsAppInteractiveListSection[],
  ): Promise<{ externalId: string }> {
    this.sentLists.push({ waPhone, bodyText, buttonText, sections });
    return { externalId: `wamid.list.${randomUUID()}` };
  }
}

export class DepartmentRepositoryFake implements DepartmentRepositoryPort {
  readonly departments = new Map<string, Department>();
  readonly routings = new Map<string, DepartmentCaseRouting>();

  seed(department: Partial<Department> & { slug: string; name: string }): Department {
    const now = new Date();
    const full: Department = {
      id: department.id ?? randomUUID(),
      slug: department.slug,
      name: department.name,
      description: department.description ?? null,
      visibility: department.visibility ?? "shared",
      maxConcurrentCases: department.maxConcurrentCases ?? 6,
      fallbackDepartmentId: department.fallbackDepartmentId ?? null,
      aiWaitingRescueMinutes: department.aiWaitingRescueMinutes ?? null,
      active: department.active ?? true,
      createdAt: department.createdAt ?? now,
    };
    this.departments.set(full.id, full);
    return full;
  }

  async list(): Promise<Department[]> {
    return [...this.departments.values()];
  }

  async findBySlug(slug: string): Promise<Department | null> {
    return [...this.departments.values()].find((d) => d.slug === slug) ?? null;
  }

  async findById(id: string): Promise<Department | null> {
    return this.departments.get(id) ?? null;
  }

  async create(input: CreateDepartmentInput): Promise<Department> {
    return this.seed(input);
  }

  async update(id: string, input: UpdateDepartmentInput): Promise<Department> {
    const department = this.departments.get(id);
    if (!department) throw new Error("Not found");
    const updated = { ...department, ...input } as Department;
    this.departments.set(id, updated);
    return updated;
  }

  async deactivate(id: string): Promise<Department> {
    const department = this.departments.get(id);
    if (!department) throw new Error("Not found");
    const updated = { ...department, active: false };
    this.departments.set(id, updated);
    return updated;
  }

  async hasActiveAgents(_id: string): Promise<boolean> {
    return false;
  }

  async hasOpenCases(_id: string): Promise<boolean> {
    return false;
  }

  async countActiveCasesByDepartment(): Promise<Record<string, number>> {
    return {};
  }

  async listRoutings(departmentId?: string): Promise<DepartmentCaseRouting[]> {
    const all = [...this.routings.values()];
    if (departmentId) return all.filter((r) => r.departmentId === departmentId);
    return all;
  }

  async createRouting(input: CreateDepartmentCaseRoutingInput): Promise<DepartmentCaseRouting> {
    const now = new Date();
    const existing = [...this.routings.values()].find((r) => r.intentKey === input.intentKey);
    const routing: DepartmentCaseRouting = {
      id: existing ? existing.id : randomUUID(),
      departmentId: input.departmentId,
      intentKey: input.intentKey,
      label: input.label,
      description: input.description,
      handlingMode: input.handlingMode ?? "ai_assisted",
      workflowType: input.workflowType ?? "GENERAL_INQUIRY",
      active: input.active ?? true,
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };
    this.routings.set(routing.id, routing);
    return routing;
  }

  async updateRouting(id: string, input: UpdateDepartmentCaseRoutingInput): Promise<DepartmentCaseRouting> {
    const routing = this.routings.get(id);
    if (!routing) throw new Error("Routing not found");
    const updated: DepartmentCaseRouting = {
      ...routing,
      ...input,
      updatedAt: new Date(),
    };
    this.routings.set(id, updated);
    return updated;
  }

  async deleteRouting(id: string): Promise<void> {
    this.routings.delete(id);
  }

  async findRoutingByIntent(intentKey: string): Promise<DepartmentCaseRouting | null> {
    return (
      [...this.routings.values()].find((r) => r.intentKey === intentKey && r.active) ?? null
    );
  }
}

export class QuickReplyRepositoryFake implements QuickReplyRepositoryPort {
  readonly replies = new Map<string, QuickReply>();

  seed(reply: QuickReply): QuickReply {
    this.replies.set(reply.id, reply);
    return reply;
  }

  async findById(id: string): Promise<QuickReply | null> {
    return this.replies.get(id) ?? null;
  }

  async findByShortcut(shortcut: string, departmentId: string | null): Promise<QuickReply | null> {
    const normalized = shortcut.trim().replace(/^\/+/, "").toLowerCase();
    for (const r of this.replies.values()) {
      const rNorm = r.shortcut.trim().replace(/^\/+/, "").toLowerCase();
      if (rNorm === normalized && r.departmentId === departmentId) {
        return r;
      }
    }
    return null;
  }

  async list(filter?: QuickReplyFilter): Promise<QuickReply[]> {
    let result = [...this.replies.values()];

    if (filter?.departmentIds !== undefined) {
      const deptSet = new Set(filter.departmentIds);
      result = result.filter((r) => deptSet.has(r.departmentId));
    }

    if (filter?.activeOnly) {
      result = result.filter((r) => r.active);
    }

    if (filter?.category) {
      result = result.filter((r) => r.category === filter.category);
    }

    if (filter?.search) {
      const s = filter.search.toLowerCase();
      result = result.filter(
        (r) =>
          r.shortcut.toLowerCase().includes(s) ||
          r.title.toLowerCase().includes(s) ||
          r.body.toLowerCase().includes(s),
      );
    }

    return result.sort((a, b) => a.shortcut.localeCompare(b.shortcut));
  }

  async save(reply: QuickReply): Promise<void> {
    this.replies.set(reply.id, reply);
  }

  async delete(id: string): Promise<void> {
    this.replies.delete(id);
  }
}
