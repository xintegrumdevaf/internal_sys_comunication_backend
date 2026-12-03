import type { Pool } from "pg";
import type { Message, MessageAuthor, MessageStatus } from "../../domain/message.entity";
import type {
  InsertHistoricalMessageInput,
  InsertInboundMessageInput,
  InsertOutboundMessageInput,
  MessageRepositoryPort,
} from "../../application/ports/message.repository.port";

type MessageRow = {
  id: string;
  conversation_id: string;
  case_id: string | null;
  direction: "inbound" | "outbound";
  author: MessageAuthor;
  agent_id: string | null;
  agent_name?: string | null;
  external_id: string | null;
  body: string;
  type: string;
  media_id: string | null;
  mime_type: string | null;
  caption: string | null;
  filename: string | null;
  status: MessageStatus;
  error_message: string | null;
  reply_to_external_id?: string | null;
  reply_to_message_id?: string | null;
  is_forwarded?: boolean | null;
  quoted_id?: string | null;
  quoted_external_id?: string | null;
  quoted_author?: MessageAuthor | null;
  quoted_body?: string | null;
  quoted_type?: string | null;
  quoted_media_id?: string | null;
  quoted_caption?: string | null;
  quoted_filename?: string | null;
  quoted_agent_name?: string | null;
  edited_at?: Date | null;
  edit_history?: import("../../domain/message.entity").MessageEditHistoryEntry[] | string;
  created_at: Date;
};

function mapRow(row: MessageRow): Message {
  let editHistory: import("../../domain/message.entity").MessageEditHistoryEntry[] = [];
  if (Array.isArray(row.edit_history)) {
    editHistory = row.edit_history;
  } else if (typeof row.edit_history === "string") {
    try {
      editHistory = JSON.parse(row.edit_history);
    } catch {
      editHistory = [];
    }
  }

  return {
    id: row.id,
    conversationId: row.conversation_id,
    caseId: row.case_id,
    direction: row.direction,
    author: row.author,
    agentId: row.agent_id,
    agentName: row.agent_name ?? null,
    externalId: row.external_id,
    body: row.body,
    type: row.type,
    mediaId: row.media_id,
    mimeType: row.mime_type,
    caption: row.caption,
    filename: row.filename,
    status: row.status ?? "sent",
    errorMessage: row.error_message ?? null,
    replyToExternalId: row.reply_to_external_id ?? null,
    replyToMessageId: row.reply_to_message_id ?? null,
    isForwarded: Boolean(row.is_forwarded),
    replyTo: row.quoted_id
      ? {
          id: row.quoted_id,
          externalId: row.quoted_external_id ?? null,
          author: row.quoted_author ?? "customer",
          body: row.quoted_body ?? "",
          type: row.quoted_type ?? "text",
          mediaId: row.quoted_media_id ?? null,
          caption: row.quoted_caption ?? null,
          filename: row.quoted_filename ?? null,
          agentName: row.quoted_agent_name ?? null,
        }
      : null,
    editedAt: row.edited_at ?? null,
    editHistory,
    createdAt: row.created_at,
  };
}

export class MessageRepositoryPg implements MessageRepositoryPort {
  constructor(private readonly pool: Pool) {}

  async insertInbound(
    input: InsertInboundMessageInput,
  ): Promise<{ message: Message; isDuplicate: boolean; isEdited?: boolean }> {
    const direction = input.direction ?? "inbound";
    const author = input.author ?? (direction === "outbound" ? "agent" : "customer");

    const inserted = await this.pool.query<MessageRow & { was_updated?: boolean }>(
      `WITH ins AS (
         INSERT INTO message (
           conversation_id, direction, author, external_id, body, type, media_id, mime_type, caption, filename, status, error_message, created_at,
           reply_to_external_id, reply_to_message_id, is_forwarded
         )
         VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, COALESCE($13, NOW()),
           $14,
           COALESCE($15, (SELECT id FROM message WHERE conversation_id = $1 AND external_id = $14 LIMIT 1)),
           $16
         )
         ON CONFLICT (conversation_id, external_id) DO UPDATE SET
           body = EXCLUDED.body,
           caption = COALESCE(EXCLUDED.caption, message.caption),
           reply_to_external_id = COALESCE(EXCLUDED.reply_to_external_id, message.reply_to_external_id),
           reply_to_message_id = COALESCE(EXCLUDED.reply_to_message_id, message.reply_to_message_id),
           is_forwarded = COALESCE(EXCLUDED.is_forwarded, message.is_forwarded)
         WHERE message.body IS DISTINCT FROM EXCLUDED.body OR message.caption IS DISTINCT FROM EXCLUDED.caption
         RETURNING *, (xmax != 0) AS was_updated
       )
       SELECT
         ins.*,
         a.name AS agent_name,
         q.id AS quoted_id,
         q.external_id AS quoted_external_id,
         q.author AS quoted_author,
         q.body AS quoted_body,
         q.type AS quoted_type,
         q.media_id AS quoted_media_id,
         q.caption AS quoted_caption,
         q.filename AS quoted_filename,
         qa.name AS quoted_agent_name
       FROM ins
       LEFT JOIN agent a ON a.id = ins.agent_id
       LEFT JOIN message q ON (q.id = ins.reply_to_message_id OR (ins.reply_to_message_id IS NULL AND ins.reply_to_external_id IS NOT NULL AND q.conversation_id = ins.conversation_id AND q.external_id = ins.reply_to_external_id))
       LEFT JOIN agent qa ON qa.id = q.agent_id`,
      [
        input.conversationId,
        direction,
        author,
        input.externalId,
        input.body,
        input.type,
        input.mediaId ?? null,
        input.mimeType ?? null,
        input.caption ?? null,
        input.filename ?? null,
        input.status ?? (direction === "outbound" ? "sent" : "delivered"),
        input.errorMessage ?? null,
        input.createdAt ?? null,
        input.replyToExternalId ?? null,
        input.replyToMessageId ?? null,
        Boolean(input.isForwarded),
      ],
    );

    if (inserted.rows[0]) {
      const isEdited = Boolean(inserted.rows[0].was_updated);
      return { message: mapRow(inserted.rows[0]), isDuplicate: false, isEdited };
    }

    // UNIQUE(conversation_id, external_id) — el mensaje ya existia con exactamente el mismo contenido (reintento o duplicado sin edicion).
    const existing = await this.pool.query<MessageRow>(
      `SELECT
         m.*,
         a.name AS agent_name,
         q.id AS quoted_id,
         q.external_id AS quoted_external_id,
         q.author AS quoted_author,
         q.body AS quoted_body,
         q.type AS quoted_type,
         q.media_id AS quoted_media_id,
         q.caption AS quoted_caption,
         q.filename AS quoted_filename,
         qa.name AS quoted_agent_name
       FROM message m
       LEFT JOIN agent a ON a.id = m.agent_id
       LEFT JOIN message q ON (q.id = m.reply_to_message_id OR (m.reply_to_message_id IS NULL AND m.reply_to_external_id IS NOT NULL AND q.conversation_id = m.conversation_id AND q.external_id = m.reply_to_external_id))
       LEFT JOIN agent qa ON qa.id = q.agent_id
       WHERE m.conversation_id = $1 AND m.external_id = $2`,
      [input.conversationId, input.externalId],
    );
    return { message: mapRow(existing.rows[0]!), isDuplicate: true, isEdited: false };
  }

  async insertOutbound(input: InsertOutboundMessageInput): Promise<Message> {
    const { rows } = await this.pool.query<MessageRow>(
      `WITH ins AS (
         INSERT INTO message (
           conversation_id, direction, author, external_id, body,
           type, media_id, mime_type, caption, filename,
           agent_id, case_id, status, error_message,
           reply_to_external_id, reply_to_message_id, is_forwarded
         )
         VALUES (
           $1, 'outbound', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
           $14,
           COALESCE($15, (SELECT id FROM message WHERE conversation_id = $1 AND external_id = $14 LIMIT 1)),
           false
         )
         RETURNING *
       )
       SELECT
         ins.*,
         a.name AS agent_name,
         q.id AS quoted_id,
         q.external_id AS quoted_external_id,
         q.author AS quoted_author,
         q.body AS quoted_body,
         q.type AS quoted_type,
         q.media_id AS quoted_media_id,
         q.caption AS quoted_caption,
         q.filename AS quoted_filename,
         qa.name AS quoted_agent_name
       FROM ins
       LEFT JOIN agent a ON a.id = ins.agent_id
       LEFT JOIN message q ON (q.id = ins.reply_to_message_id OR (ins.reply_to_message_id IS NULL AND ins.reply_to_external_id IS NOT NULL AND q.conversation_id = ins.conversation_id AND q.external_id = ins.reply_to_external_id))
       LEFT JOIN agent qa ON qa.id = q.agent_id`,
      [
        input.conversationId,
        input.author,
        input.externalId ?? null,
        input.body,
        input.type ?? "text",
        input.mediaId ?? null,
        input.mimeType ?? null,
        input.caption ?? null,
        input.filename ?? null,
        input.agentId ?? null,
        input.caseId ?? null,
        input.status ?? "sent",
        input.errorMessage ?? null,
        input.replyToExternalId ?? null,
        input.replyToMessageId ?? null,
      ],
    );
    return mapRow(rows[0]!);
  }

  async insertHistorical(
    input: InsertHistoricalMessageInput,
  ): Promise<{ message: Message; isDuplicate: boolean }> {
    const inserted = await this.pool.query<MessageRow>(
      `INSERT INTO message (
        conversation_id, direction, author, external_id, body, type,
        media_id, mime_type, caption, filename, status, error_message, created_at
      )
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
      ON CONFLICT (conversation_id, external_id) DO UPDATE SET
        status = EXCLUDED.status,
        error_message = COALESCE(EXCLUDED.error_message, message.error_message),
        type = CASE
          WHEN message.media_id IS NULL AND EXCLUDED.media_id IS NOT NULL THEN EXCLUDED.type
          ELSE message.type
        END,
        media_id = COALESCE(message.media_id, EXCLUDED.media_id),
        mime_type = COALESCE(message.mime_type, EXCLUDED.mime_type),
        filename = COALESCE(message.filename, EXCLUDED.filename),
        caption = COALESCE(message.caption, EXCLUDED.caption)
      WHERE EXCLUDED.status != 'sent'
         OR message.status = 'sent'
         OR (message.media_id IS NULL AND EXCLUDED.media_id IS NOT NULL)
      RETURNING *`,
      [
        input.conversationId,
        input.direction,
        input.author,
        input.externalId,
        input.body,
        input.type ?? "text",
        input.mediaId ?? null,
        input.mimeType ?? null,
        input.caption ?? null,
        input.filename ?? null,
        input.status ?? "sent",
        input.errorMessage ?? null,
        input.createdAt,
      ],
    );

    if (inserted.rows[0]) {
      return { message: mapRow(inserted.rows[0]), isDuplicate: false };
    }

    const existing = await this.pool.query<MessageRow>(
      `SELECT * FROM message WHERE conversation_id = $1 AND external_id = $2`,
      [input.conversationId, input.externalId],
    );
    return { message: mapRow(existing.rows[0]!), isDuplicate: true };
  }

  async updateStatusByExternalId(
    externalId: string,
    status: MessageStatus,
    errorMessage?: string | null,
  ): Promise<Message | null> {
    const { rows } = await this.pool.query<MessageRow>(
      `UPDATE message
       SET status = $2, error_message = $3
       WHERE external_id = $1
       RETURNING *`,
      [externalId, status, errorMessage ?? null],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }


  async listByConversation(
    conversationId: string,
    options: { limit?: number; cursor?: string } = {},
  ): Promise<Message[]> {
    const params: unknown[] = [conversationId];
    const clauses = [`m.conversation_id = $1`];
    if (options.cursor) {
      params.push(new Date(options.cursor));
      clauses.push(`m.created_at < $${params.length}`);
    }
    const selectQuoted = `
      m.*,
      a.name AS agent_name,
      q.id AS quoted_id,
      q.external_id AS quoted_external_id,
      q.author AS quoted_author,
      q.body AS quoted_body,
      q.type AS quoted_type,
      q.media_id AS quoted_media_id,
      q.caption AS quoted_caption,
      q.filename AS quoted_filename,
      qa.name AS quoted_agent_name
    `;
    const joinsQuoted = `
      LEFT JOIN agent a ON a.id = m.agent_id
      LEFT JOIN message q ON (q.id = m.reply_to_message_id OR (m.reply_to_message_id IS NULL AND m.reply_to_external_id IS NOT NULL AND q.conversation_id = m.conversation_id AND q.external_id = m.reply_to_external_id))
      LEFT JOIN agent qa ON qa.id = q.agent_id
    `;

    let sql = `SELECT ${selectQuoted}
               FROM message m
               ${joinsQuoted}
               WHERE ${clauses.join(" AND ")}
               ORDER BY m.created_at ASC`;
    if (options.limit && options.limit > 0) {
      // Pedimos los últimos N: orden DESC + limit + reverse.
      sql = `SELECT * FROM (
               SELECT ${selectQuoted}
               FROM message m
               ${joinsQuoted}
               WHERE ${clauses.join(" AND ")}
               ORDER BY m.created_at DESC LIMIT $${params.length + 1}
             ) sub ORDER BY sub.created_at ASC`;
      params.push(options.limit);
    }
    const { rows } = await this.pool.query<MessageRow>(sql, params);
    return rows.map(mapRow);
  }

  async findByIds(ids: string[]): Promise<Message[]> {
    if (ids.length === 0) {
      return [];
    }
    const { rows } = await this.pool.query<MessageRow>(
      `SELECT
         m.*,
         a.name AS agent_name,
         q.id AS quoted_id,
         q.external_id AS quoted_external_id,
         q.author AS quoted_author,
         q.body AS quoted_body,
         q.type AS quoted_type,
         q.media_id AS quoted_media_id,
         q.caption AS quoted_caption,
         q.filename AS quoted_filename,
         qa.name AS quoted_agent_name
       FROM message m
       LEFT JOIN agent a ON a.id = m.agent_id
       LEFT JOIN message q ON (q.id = m.reply_to_message_id OR (m.reply_to_message_id IS NULL AND m.reply_to_external_id IS NOT NULL AND q.conversation_id = m.conversation_id AND q.external_id = m.reply_to_external_id))
       LEFT JOIN agent qa ON qa.id = q.agent_id
       WHERE m.id = ANY($1::uuid[])
       ORDER BY m.created_at ASC`,
      [ids],
    );
    return rows.map(mapRow);
  }

  async findLastByConversationIds(conversationIds: string[]): Promise<Map<string, Message>> {
    const result = new Map<string, Message>();
    if (conversationIds.length === 0) return result;
    const { rows } = await this.pool.query<MessageRow>(
      `SELECT DISTINCT ON (m.conversation_id) m.*, a.name AS agent_name
       FROM message m
       LEFT JOIN agent a ON a.id = m.agent_id
       WHERE m.conversation_id = ANY($1::uuid[])
       ORDER BY m.conversation_id, m.created_at DESC`,
      [conversationIds],
    );
    for (const row of rows) {
      result.set(row.conversation_id, mapRow(row));
    }
    return result;
  }

  async findSlaTimestampsByConversationIds(
    conversationIds: string[],
  ): Promise<Map<string, { lastCustomerMessageAt: Date | null; lastAgentMessageAt: Date | null }>> {
    const result = new Map<
      string,
      { lastCustomerMessageAt: Date | null; lastAgentMessageAt: Date | null }
    >();
    if (conversationIds.length === 0) return result;
    const { rows } = await this.pool.query<{
      conversation_id: string;
      last_customer_message_at: Date | null;
      last_agent_message_at: Date | null;
    }>(
      `SELECT
         conversation_id,
         MAX(created_at) FILTER (WHERE author = 'customer' OR direction = 'inbound') AS last_customer_message_at,
         MAX(created_at) FILTER (WHERE author = 'agent') AS last_agent_message_at
       FROM message
       WHERE conversation_id = ANY($1::uuid[])
       GROUP BY conversation_id`,
      [conversationIds],
    );
    for (const row of rows) {
      result.set(row.conversation_id, {
        lastCustomerMessageAt: row.last_customer_message_at ?? null,
        lastAgentMessageAt: row.last_agent_message_at ?? null,
      });
    }
    return result;
  }

  async listByCaseAuthors(
    caseId: string,
    authors: Array<"customer" | "agent">,
  ): Promise<Message[]> {
    if (authors.length === 0) return [];
    const { rows } = await this.pool.query<MessageRow>(
      `SELECT * FROM message
       WHERE case_id = $1 AND author = ANY($2::text[])
       ORDER BY created_at ASC`,
      [caseId, authors],
    );
    return rows.map(mapRow);
  }

  async listDistinctAgentIdsByCase(caseId: string): Promise<string[]> {
    const { rows } = await this.pool.query<{ agent_id: string }>(
      `SELECT DISTINCT agent_id FROM message
       WHERE case_id = $1 AND author = 'agent' AND agent_id IS NOT NULL`,
      [caseId],
    );
    return rows.map((r) => r.agent_id);
  }

  async updateMessageBodyByExternalId(
    externalId: string,
    newBody: string,
  ): Promise<{ updated: boolean; message: Message | null }> {
    const existing = await this.pool.query<MessageRow>(
      `SELECT * FROM message WHERE external_id = $1 LIMIT 1`,
      [externalId],
    );
    const current = existing.rows[0];
    if (!current) {
      return { updated: false, message: null };
    }
    const previousBody = current.body;

    const result = await this.pool.query<MessageRow>(
      `UPDATE message
       SET body = $1,
           edited_at = now(),
           edit_history = edit_history || jsonb_build_array(
             jsonb_build_object('previousBody', $2::text, 'editedAt', now())
           )
       WHERE id = $3
       RETURNING *`,
      [newBody, previousBody, current.id],
    );

    const updatedRow = result.rows[0];
    if (!updatedRow) {
      return { updated: false, message: null };
    }

    return { updated: true, message: mapRow(updatedRow) };
  }

  async findByExternalId(externalId: string): Promise<Message | null> {
    const { rows } = await this.pool.query<MessageRow>(
      `SELECT * FROM message WHERE external_id = $1 LIMIT 1`,
      [externalId],
    );
    const row = rows[0];
    if (!row) return null;
    return mapRow(row);
  }

  async findRecentOutbound(
    conversationId: string,
    options: { externalId?: string | null; body?: string; maxAgeSeconds?: number },
  ): Promise<Message | null> {
    const maxAge = options.maxAgeSeconds ?? 60;
    const since = new Date(Date.now() - maxAge * 1000);

    if (options.externalId) {
      const { rows } = await this.pool.query<MessageRow>(
        `SELECT * FROM message
         WHERE conversation_id = $1 AND direction = 'outbound' AND external_id = $2
         LIMIT 1`,
        [conversationId, options.externalId],
      );
      if (rows[0]) return mapRow(rows[0]);
    }

    if (options.body && options.body.trim()) {
      const cleanBody = options.body.trim();
      const { rows } = await this.pool.query<MessageRow>(
        `SELECT * FROM message
         WHERE conversation_id = $1 AND direction = 'outbound' AND created_at >= $2
         ORDER BY created_at DESC
         LIMIT 10`,
        [conversationId, since],
      );
      const match = rows.find(
        (r) =>
          r.body.trim() === cleanBody ||
          r.body.trim().startsWith(cleanBody.slice(0, 40)) ||
          cleanBody.startsWith(r.body.trim().slice(0, 40)),
      );
      if (match) return mapRow(match);
    }

    return null;
  }

  async updateExternalId(messageId: string, externalId: string): Promise<void> {
    await this.pool.query(
      `UPDATE message SET external_id = $1 WHERE id = $2 AND (external_id IS NULL OR external_id = '')`,
      [externalId, messageId],
    );
  }
}
