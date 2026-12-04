/**
 * Eventos de tiempo real (docs/spec/03_API_CONTRACT.md §C.3).
 * Solo notifican IDs; el frontend pide el contenido por REST.
 */
export type RealtimeEvent =
  | {
      type: "MESSAGE_RECEIVED";
      conversationId: string;
      messageId: string;
      bodyPreview?: string;
      authorName?: string;
      departmentId?: string | null;
      assignedAgentId?: string | null;
      isHumanActive?: boolean;
    }
  | {
      type: "MESSAGE_SENT";
      conversationId: string;
      messageId: string;
      author: "ai" | "agent" | "system";
    }
  | {
      type: "MESSAGE_UPDATED";
      conversationId: string;
      messageId: string;
      body?: string;
    }
  | {
      type: "MESSAGE_STATUS_UPDATED";
      conversationId: string;
      messageId: string;
      status: "sent" | "delivered" | "read" | "failed";
      errorMessage?: string | null;
    }
  | {
      type: "MESSAGE_EDITED";
      conversationId: string;
      messageId: string;
      newBody: string;
      editedAt: string;
    }
  | {
      type: "CASE_ESCALATED";
      caseId: string;
      conversationId: string;
      departmentId: string | null;
      at: string;
      customerName?: string | null;
      customerPhone?: string | null;
      reason?: string | null;
    }
  | {
      type: "CASE_CLAIMED";
      caseId: string;
      agentUserId: string;
    }
  | {
      type: "HUMAN_ASSIGNED";
      caseId: string;
      agentUserId: string;
      previousAgentUserId?: string | null;
      conversationId?: string;
      customerName?: string | null;
      customerPhone?: string | null;
    }
  | {
      type: "HUMAN_UNASSIGNED";
      caseId: string;
      conversationId?: string;
    }
  | {
      type: "AUTOMATION_ENABLED";
      caseId: string;
      conversationId?: string;
    }
  | {
      type: "AUTOMATION_DISABLED";
      caseId: string;
      conversationId?: string;
    }
  | {
      type: "CASE_SCHEDULED_REMINDER";
      caseId: string;
      conversationId: string;
      assignedAgentId: string | null;
      departmentId: string | null;
      scheduledAt: string;
      scheduleTag?: string;
    }
  | {
      type: "UNASSIGNED_SLA_BREACH";
      caseId: string;
      conversationId: string;
      departmentId: string | null;
      departmentName?: string | null;
      waitMinutes: number;
      customerName: string;
      customerPhone?: string;
    }
  | {
      type: "MESSAGE_TEMPLATE_UPDATED";
      templateId: string;
      metaTemplateId: string | null;
      status: string;
      rejectedReason?: string | null;
    }
  | {
      type: "MESSAGE_TEMPLATES_SYNCED";
      syncedCount: number;
      createdCount: number;
      updatedCount: number;
    }
  | {
      type: "INTERNAL_MESSAGE_SENT";
      threadId: string;
      messageId: string;
      senderAgentId: string;
      recipientAgentIds: string[];
      messageType: string;
      preview: string;
      createdAt: string;
    }
  | {
      type: "INTERNAL_THREAD_READ";
      threadId: string;
      agentId: string;
      readAt: string;
      participantAgentIds?: string[];
    };

export type RealtimeSubscriber = {
  userId: string;
  /** Departamento IDs del agente (membership + primary); vacío = solo admin o sin filtro. */
  departmentIds: Set<string>;
  role: "agent" | "manager" | "admin";
  send: (event: RealtimeEvent) => void;
};

/**
 * Broadcaster in-process (SSE). Un solo proceso Node: suficiente para Etapa 7.
 */
export class RealtimeBroadcaster {
  private readonly subscribers = new Map<string, Set<RealtimeSubscriber>>();

  subscribe(sub: RealtimeSubscriber): () => void {
    const set = this.subscribers.get(sub.userId) ?? new Set();
    set.add(sub);
    this.subscribers.set(sub.userId, set);
    return () => {
      const current = this.subscribers.get(sub.userId);
      if (!current) return;
      current.delete(sub);
      if (current.size === 0) this.subscribers.delete(sub.userId);
    };
  }

  /**
   * Indica si el usuario/agente tiene al menos una conexión SSE activa.
   */
  isUserConnected(userId: string): boolean {
    const current = this.subscribers.get(userId);
    return Boolean(current && current.size > 0);
  }

  publish(event: RealtimeEvent): void {
    for (const set of this.subscribers.values()) {
      for (const sub of set) {
        if (this.shouldDeliver(sub, event)) {
          try {
            sub.send(event);
          } catch {
            // Cliente desconectado: el unsubscribe del router limpia.
          }
        }
      }
    }
  }

  private shouldDeliver(sub: RealtimeSubscriber, event: RealtimeEvent): boolean {
    if (event.type === "INTERNAL_MESSAGE_SENT") {
      return event.recipientAgentIds.includes(sub.userId) || event.senderAgentId === sub.userId;
    }

    if (event.type === "INTERNAL_THREAD_READ") {
      return event.participantAgentIds ? event.participantAgentIds.includes(sub.userId) : true;
    }

    if (sub.role === "admin") return true;

    if (event.type === "CASE_ESCALATED") {
      if (event.departmentId === null) {
        return sub.role === "manager";
      }
      // shared: cualquier agente; restricted se afina vía membership cuando exista listMemberships.
      return sub.departmentIds.has(event.departmentId) || sub.role === "manager";
    }

    if (event.type === "UNASSIGNED_SLA_BREACH") {
      if (event.departmentId === null) {
        return sub.role === "manager";
      }
      return sub.departmentIds.has(event.departmentId) || sub.role === "manager";
    }

    if (event.type === "CASE_SCHEDULED_REMINDER") {
      if (sub.role === "manager") return true;
      if (event.assignedAgentId) {
        return event.assignedAgentId === sub.userId;
      }
      if (event.departmentId) {
        return sub.departmentIds.has(event.departmentId);
      }
      return false;
    }

    if (event.type === "MESSAGE_RECEIVED") {
      if (sub.role === "manager") return true;
      // Para agentes humanos: solo si está asignado a él o pertenece a su departamento
      if (event.assignedAgentId) {
        return event.assignedAgentId === sub.userId;
      }
      if (event.departmentId) {
        return sub.departmentIds.has(event.departmentId);
      }
      // Casos en triage inicial o sin departamento: solo visibles para supervisión
      return false;
    }

    // Eventos salientes, ediciones y claim: visibilidad shared por defecto.
    return true;
  }
}
