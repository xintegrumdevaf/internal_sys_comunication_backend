import type { Conversation, ConversationStatus } from "../../domain/conversation.entity";
import type { MessageAuthor } from "../../domain/message.entity";

export type ListConversationsFilter = {
  status?: ConversationStatus;
  /** Hints opcionales para pre-filtrar candidatos en SQL antes de aplicar resolveConversationCases. */
  departmentId?: string;
  userId?: string;
  from?: Date;
  to?: Date;
  limit?: number;
  offset?: number;
};

export type ConversationSearchMatch = {
  conversation: Conversation;
  matchedMessage: {
    id: string;
    body: string;
    author: MessageAuthor;
    createdAt: Date;
  } | null;
};

export interface ConversationRepositoryPort {
  findById(id: string): Promise<Conversation | null>;
  findByWaPhone(waPhone: string): Promise<Conversation | null>;
  /** Atomico solo si el llamador ya sostiene el lock de docs/spec 00 §3 (ver withConversationLock). */
  findOrCreateByWaPhone(waPhone: string): Promise<Conversation>;
  touchLastActivity(id: string): Promise<void>;
  setLastActivityAt(id: string, date: Date): Promise<void>;
  incrementUnreadCount(id: string): Promise<void>;
  resetUnreadCount(id: string): Promise<void>;
  list(filter: ListConversationsFilter): Promise<Conversation[]>;
  countByStatus?(filter?: { departmentId?: string; userId?: string; from?: Date; to?: Date }): Promise<{
    open: number;
    pending: number;
    resolved: number;
    closed: number;
  }>;
  search(query: string, options?: { limit?: number }): Promise<ConversationSearchMatch[]>;
  /**
   * docs/spec/01_DATA_MODEL.md §3: `active_case_id` solo puede apuntar a un
   * `case` en ACTIVE/WAITING_USER — invariante validada por quien orquesta
   * la transicion (`CaseArbitrationService`/`AdvanceCaseUseCase`), no aqui.
   */
  setActiveCaseId(id: string, caseId: string | null): Promise<void>;
  /**
   * docs/spec/02_STATE_MACHINE.md §14: fija el Customer ya validado en esta
   * conversación para no volver a pedir cédula en casos posteriores.
   */
  setCustomerId(id: string, customerId: string | null): Promise<void>;
  /**
   * Nombre de perfil de WhatsApp (`contacts[].profile.name` del webhook de
   * Meta) — se actualiza en cada mensaje entrante que lo traiga, nunca se
   * borra con un valor vacío (la persona puede cambiarlo, pero un mensaje
   * sin `contacts` no debe pisar el último nombre conocido).
   */
  setWaProfileName(id: string, name: string): Promise<void>;
  setStatus(id: string, status: ConversationStatus): Promise<void>;
  /**
   * Lista conversaciones en estado `open` sin caso vivo (`active_case_id IS NULL`
   * y sin casos no terminales) cuya última actividad cayó dentro de la ventana
   * `[maxAgeCutoff, cutoff]`, para rescatar chats huérfanos tras `CLARIFY`.
   */
  listStaleOpenWithoutCase?(input: {
    cutoff: Date;
    maxAgeCutoff: Date;
    limit?: number;
  }): Promise<Conversation[]>;
}
