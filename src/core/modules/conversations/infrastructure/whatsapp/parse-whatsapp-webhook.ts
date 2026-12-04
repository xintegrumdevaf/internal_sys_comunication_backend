/**
 * Anti-Corruption Layer (docs/skills/design-patterns-backend.md): traduce el
 * payload crudo de WhatsApp Cloud API a la forma que espera
 * ReceiveInboundMessageUseCase. El dominio nunca conoce la forma exacta
 * del payload de Meta directamente.
 */

import {
  UNSUPPORTED_INTERNAL_BODY,
  extractUnsupportedDetail,
} from "../../domain/unsupported-message";

type WhatsAppMediaObject = {
  id: string;
  mime_type: string;
  caption?: string;
};

type WhatsAppDocumentObject = WhatsAppMediaObject & { filename?: string };

type WhatsAppEditObject = {
  original_message_id: string;
  message?: {
    type?: string;
    text?: { body: string };
    context?: { id?: string };
  };
};

type WhatsAppInteractiveReply = {
  type?: string;
  button_reply?: { id: string; title: string };
  list_reply?: { id: string; title: string; description?: string };
};

type WhatsAppLocationObject = {
  latitude: number;
  longitude: number;
  name?: string;
  address?: string;
  url?: string;
};

type WhatsAppInboundMessage = {
  from: string;
  id: string;
  type: string;
  timestamp?: string;
  text?: { body: string };
  image?: WhatsAppMediaObject;
  audio?: WhatsAppMediaObject;
  video?: WhatsAppMediaObject;
  sticker?: WhatsAppMediaObject;
  document?: WhatsAppDocumentObject;
  interactive?: WhatsAppInteractiveReply;
  location?: WhatsAppLocationObject;
  edit?: WhatsAppEditObject;
  errors?: Array<{ code?: number | string; title?: string; message?: string; error_data?: { details?: string } }>;
  context?: {
    id?: string;
    from?: string;
    forwarded?: boolean;
    frequently_forwarded?: boolean;
  };
};

type WhatsAppContact = {
  wa_id?: string;
  profile?: { name?: string };
};

type WhatsAppWebhookPayload = {
  entry?: Array<{
    changes?: Array<{
      field?: string;
      value?: {
        messages?: WhatsAppInboundMessage[];
        contacts?: WhatsAppContact[];
        event?: string;
        message_template_id?: string | number;
        message_template_name?: string;
        message_template_language?: string;
        reason?: string;
      };
    }>;
  }>;
};

export type NormalizedTemplateStatusUpdate = {
  metaTemplateId?: string;
  name?: string;
  language?: string;
  status: import("../../../message-templates/domain/message-template.entity").MessageTemplateStatus;
  rejectedReason: string | null;
};

export type NormalizedInboundMessage = {
  waPhone: string;
  externalId: string;
  body: string;
  type: string;
  mediaId: string | null;
  mimeType: string | null;
  caption: string | null;
  filename: string | null;
  /**
   * Nombre de perfil/agenda de WhatsApp (`contacts[].profile.name`) — viene
   * gratis en cada webhook entrante, sin llamada extra a la API de Meta.
   * `null` si el payload no trae `contacts` para este `wa_id` (no debería
   * pasar en producción, pero el parser nunca asume que siempre está).
   */
  waProfileName: string | null;
  replyToExternalId?: string | null;
  isForwarded?: boolean;
  direction?: "inbound" | "outbound";
  author?: import("../../domain/message.entity").MessageAuthor;
  createdAt?: Date;
};

export type NormalizedInboundEdit = {
  waPhone: string;
  originalExternalId: string;
  newExternalId: string;
  newBody: string;
  timestamp?: string;
};

export function parseWhatsAppWebhookPayload(payload: unknown): NormalizedInboundMessage[] {
  const typed = payload as WhatsAppWebhookPayload;
  const normalized: NormalizedInboundMessage[] = [];

  for (const entry of typed.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const profileNameByWaId = new Map<string, string>();
      for (const contact of change.value?.contacts ?? []) {
        if (contact.wa_id && contact.profile?.name) {
          profileNameByWaId.set(contact.wa_id, contact.profile.name);
        }
      }

      for (const raw of change.value?.messages ?? []) {
        if (raw.type === "edit") continue;
        normalized.push(normalizeMessage(raw, profileNameByWaId.get(raw.from) ?? null));
      }
    }
  }

  return normalized;
}

function normalizeMessage(raw: WhatsAppInboundMessage, waProfileName: string | null): NormalizedInboundMessage {
  const createdAt = raw.timestamp ? new Date(Number(raw.timestamp) * 1000) : undefined;
  const replyToExternalId = raw.context?.id ?? null;
  const isForwarded = Boolean(raw.context?.forwarded || raw.context?.frequently_forwarded);
  const base = {
    waPhone: raw.from,
    externalId: raw.id,
    type: raw.type,
    waProfileName,
    createdAt,
    replyToExternalId,
    isForwarded,
  };

  switch (raw.type) {
    case "text":
      return { ...base, body: raw.text?.body ?? "", mediaId: null, mimeType: null, caption: null, filename: null };
    case "image":
      return mediaMessage(base, raw.image);
    case "audio":
      return mediaMessage(base, raw.audio);
    case "video":
      return mediaMessage(base, raw.video);
    case "document":
      return {
        ...base,
        body: raw.document?.caption ?? "",
        mediaId: raw.document?.id ?? null,
        mimeType: raw.document?.mime_type ?? null,
        caption: raw.document?.caption ?? null,
        filename: raw.document?.filename ?? null,
      };
    case "interactive": {
      const btn = raw.interactive?.button_reply;
      const list = raw.interactive?.list_reply;
      const replyTitle = btn?.title || list?.title || "";
      const replyId = btn?.id || list?.id || "";
      const replyBody = replyTitle || replyId || raw.text?.body || "";
      return {
        ...base,
        body: replyBody,
        mediaId: null,
        mimeType: null,
        caption: null,
        filename: null,
      };
    }
    case "contacts":
    case "contact": {
      const rawContacts = (raw as { contacts?: Array<{ name?: { formatted_name?: string; first_name?: string }; phones?: Array<{ phone?: string; wa_id?: string }> }> }).contacts;
      const first = Array.isArray(rawContacts) ? rawContacts[0] : undefined;
      const contactName =
        first?.name?.formatted_name?.trim() ||
        first?.name?.first_name?.trim() ||
        "Contacto compartido";
      const phones = (first?.phones ?? [])
        .map((p) => (p.phone || p.wa_id || "").trim())
        .filter(Boolean);
      const body = phones.length > 0 ? `👤 ${contactName}\n📱 ${phones[0]}` : `👤 ${contactName}`;
      return {
        ...base,
        type: "contact",
        body,
        mediaId: null,
        mimeType: null,
        caption: phones[0] ?? null,
        filename: null,
      };
    }
    case "location": {
      const loc = raw.location;
      const lat = loc?.latitude;
      const lng = loc?.longitude;
      const parts: string[] = [];
      if (lat !== undefined && lng !== undefined) {
        parts.push(`Ubicación GPS: ${lat}, ${lng}`);
      }
      if (loc?.name) parts.push(loc.name);
      if (loc?.address) parts.push(loc.address);
      if (loc?.url) parts.push(loc.url);
      const locationBody =
        parts.join(" - ") ||
        (lat !== undefined && lng !== undefined ? `${lat}, ${lng}` : "Ubicación compartida");
      return {
        ...base,
        type: "location",
        body: locationBody,
        mediaId: null,
        mimeType: null,
        caption: null,
        filename: null,
      };
    }
    case "sticker":
      return {
        ...base,
        type: "sticker",
        body: "[sticker]",
        mediaId: raw.sticker?.id ?? null,
        mimeType: raw.sticker?.mime_type ?? "image/webp",
        caption: null,
        filename: "sticker.webp",
      };
    case "unsupported": {
      const info = extractUnsupportedDetail({
        type: "unsupported",
        errors: raw.errors,
      });
      return {
        ...base,
        type: "unsupported",
        body: UNSUPPORTED_INTERNAL_BODY,
        mediaId: null,
        mimeType: null,
        caption: info.label,
        filename: null,
      };
    }
    default:
      return { ...base, body: "", mediaId: null, mimeType: null, caption: null, filename: null };
  }
}

function mediaMessage(
  base: { waPhone: string; externalId: string; type: string; waProfileName: string | null },
  media: WhatsAppMediaObject | undefined,
): NormalizedInboundMessage {
  return {
    ...base,
    body: media?.caption ?? "",
    mediaId: media?.id ?? null,
    mimeType: media?.mime_type ?? null,
    caption: media?.caption ?? null,
    filename: null,
  };
}

export function parseWhatsAppTemplateStatusUpdates(payload: unknown): NormalizedTemplateStatusUpdate[] {
  const typed = payload as WhatsAppWebhookPayload;
  const updates: NormalizedTemplateStatusUpdate[] = [];

  for (const entry of typed.entry ?? []) {
    for (const change of entry.changes ?? []) {
      const field = change.field;
      const value = change.value;
      if (!value) continue;

      if (field === "message_template_status_update" || value.event || value.message_template_id) {
        const rawEvent = (value.event || "").toUpperCase();
        let status: import("../../../message-templates/domain/message-template.entity").MessageTemplateStatus = "PENDING";
        if (rawEvent === "APPROVED") status = "APPROVED";
        else if (rawEvent === "REJECTED") status = "REJECTED";
        else if (rawEvent === "PAUSED") status = "PAUSED";
        else if (rawEvent === "DISABLED") status = "DISABLED";

        const metaTemplateId = value.message_template_id ? String(value.message_template_id) : undefined;
        const name = value.message_template_name ? String(value.message_template_name) : undefined;

        if (metaTemplateId || name) {
          updates.push({
            metaTemplateId,
            name,
            language: value.message_template_language,
            status,
            rejectedReason: value.reason || null,
          });
        }
      }
    }
  }

  return updates;
}

export function parseWhatsAppWebhookEdits(payload: unknown): NormalizedInboundEdit[] {
  const typed = payload as WhatsAppWebhookPayload;
  const edits: NormalizedInboundEdit[] = [];

  for (const entry of typed.entry ?? []) {
    for (const change of entry.changes ?? []) {
      for (const raw of change.value?.messages ?? []) {
        if (raw.type === "edit" && raw.edit?.original_message_id) {
          const newBody = raw.edit.message?.text?.body ?? raw.text?.body ?? "";
          edits.push({
            waPhone: raw.from,
            originalExternalId: raw.edit.original_message_id,
            newExternalId: raw.id,
            newBody,
            timestamp: raw.timestamp,
          });
        }
      }
    }
  }

  return edits;
}
