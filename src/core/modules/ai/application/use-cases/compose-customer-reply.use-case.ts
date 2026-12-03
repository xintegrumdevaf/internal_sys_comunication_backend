import type { AIProviderPort, ComposeReplyInput } from "../ports/ai-provider.port";

/**
 * Compone el texto final para el cliente. Si hay `templateHint`, es la fuente
 * de verdad del contenido; el provider solo puede naturalizar (02_STATE_MACHINE §12).
 * Nunca se envía JSON crudo de un paso de n8n.
 */
export class ComposeCustomerReplyUseCase {
  constructor(private readonly provider: AIProviderPort) {}

  async execute(input: ComposeReplyInput): Promise<string> {
    if (input.templateHint && input.templateHint.trim().length > 0) {
      const rendered = cleanResidualPlaceholders(renderTemplate(input.templateHint, input.stepOutcome.result ?? {}));
      if (input.stepOutcome.action === "WAITING_USER_DISAMBIGUATE") {
        return rendered;
      }
      try {
        const naturalized = await this.provider.composeReply({
          ...input,
          templateHint: rendered,
        });
        const text = naturalized.trim();
        if (
          text.length > 0 &&
          !looksLikeRawJson(text) &&
          !hasUnresolvedPlaceholders(text) &&
          includesRequiredFacts(text, input.stepOutcome.result)
        ) {
          return cleanResidualPlaceholders(text);
        }
      } catch {
        // Fallback determinista: la plantilla ya es mensaje de negocio.
      }
      return rendered;
    }

    const fallbackMessage =
      input.stepOutcome?.action === "CLOSING_ACKNOWLEDGMENT"
        ? "¡Con mucho gusto! Quedamos a tu disposición si necesitas algo más."
        : "Estamos procesando tu solicitud. En breve te damos más información.";

    try {
      const composed = (await this.provider.composeReply(input)).trim();
      if (looksLikeRawJson(composed)) {
        return fallbackMessage;
      }
      const cleaned = cleanResidualPlaceholders(composed);
      if (
        input.stepOutcome?.action === "CLOSING_ACKNOWLEDGMENT" &&
        hasForbiddenClosingConfirmation(cleaned)
      ) {
        return fallbackMessage;
      }
      return cleaned.length > 0 ? cleaned : fallbackMessage;
    } catch {
      return fallbackMessage;
    }
  }
}

function renderTemplate(template: string, vars: Record<string, unknown>): string {
  return template
    .replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key: string) => {
      const value = vars[key];
      if (value === undefined || value === null) return "";
      if (typeof value === "object") return "";
      return String(value);
    })
    .replace(/\$\{\s*([\w.]+)\s*\}/g, (_match, key: string) => {
      const value = vars[key];
      if (value === undefined || value === null) return "";
      if (typeof value === "object") return "";
      return String(value);
    });
}

function hasUnresolvedPlaceholders(text: string): boolean {
  return (
    /\$\{[\w.]+\}/.test(text) ||
    /\{\{[\w.]+\}\}/.test(text) ||
    /\[\s*(?:clientName|clientFirstName|nombre|cliente|name)\s*\]/i.test(text)
  );
}

function cleanResidualPlaceholders(text: string): string {
  return text
    .replace(/\$\{\s*[\w.]+\s*\}/g, "")
    .replace(/\{\{\s*[\w.]+\s*\}\}/g, "")
    .replace(/\[\s*(?:clientName|clientFirstName|nombre|cliente|name)\s*\]/gi, "")
    .replace(/<\s*(?:clientName|clientFirstName|nombre|cliente|name)\s*>/gi, "")
    .replace(/\bHola\s*,\s*/gi, "Hola, ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function looksLikeRawJson(text: string): boolean {
  const trimmed = text.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

/**
 * Guardrail determinista: en una despedida (CLOSING_ACKNOWLEDGMENT) la IA nunca debe
 * confirmar registros de pago, saldos al día ni reparaciones/reconexiones, para evitar
 * repetir información de casos cerrados previos o confundir al cliente.
 */
function hasForbiddenClosingConfirmation(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
  return (
    /\b(tu\s+pago|pago\s+ha\s+sido|pago\s+fue|pago\s+qued[oa]|registrado\s+correctamente|comprobante\s+(?:fue|ha\s+sido)\s+registrado|ponerte\s+al\s+dia|saldo\s+(?:esta\s+)?al\s+dia|sin\s+(?:deuda|saldo\s+pendiente)|servicio\s+(?:ya\s+)?(?:esta|quedo)\s+(?:activo|restablecido|funcionando))\b/i.test(
      normalized,
    )
  );
}

function formatAmount(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) return value.toFixed(2);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n.toFixed(2);
  }
  return null;
}

/**
 * Si el resultado trae un monto (debt/amount), el mensaje naturalizado debe
 * incluirlo; si el LLM lo omitió, se descarta y se usa la plantilla renderizada.
 */
function includesRequiredFacts(text: string, result: Record<string, unknown> | undefined): boolean {
  if (!result) return true;
  const debt = formatAmount(result.debt) ?? formatAmount(result.amount);
  if (!debt) return true;
  const normalizedText = text.replace(/,/g, ".");
  return normalizedText.includes(debt) || normalizedText.includes(String(result.debt ?? result.amount));
}
