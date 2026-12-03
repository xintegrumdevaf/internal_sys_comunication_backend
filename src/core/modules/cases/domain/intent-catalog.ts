/**
 * Catálogo canónico de intents (docs/spec/06_AI_PROMPTS.md §2).
 * Una sola fuente de verdad para prompt + arbitraje.
 */
export const INTENT_CATALOG = [
  {
    intent: "support.internet",
    workflowType: "SUPPORT_INTERNET",
    description: "no tiene servicio de internet, caído, intermitente, o soporte técnico/configuración de router y cambio de clave wifi",
  },
  {
    intent: "support.slow_internet",
    workflowType: "SUPPORT_INTERNET",
    description: "internet lento (a futuro, workflow propio)",
  },
  {
    intent: "support.home_relocation",
    workflowType: "HOME_RELOCATION",
    description: "solicitud de traslado o cambio de domicilio del servicio de internet",
  },
  {
    intent: "billing.balance",
    workflowType: "BILLING_BALANCE",
    description: "quiere saber cuánto debe / su saldo",
  },
  {
    intent: "billing.payment_methods",
    workflowType: "BILLING_BALANCE",
    description: "consulta sobre números de cuenta, formas de pago o dónde/cómo pagar o transferir",
  },
  {
    intent: "billing.record_payment",
    workflowType: "BILLING_BALANCE",
    description: "envía o menciona un comprobante de pago",
  },
  {
    intent: "sales.new_contract",
    workflowType: "SALES",
    description: "quiere contratar o instalar el servicio nuevo de internet",
  },
  {
    intent: "sales.plans",
    workflowType: "SALES",
    description: "pregunta por planes, precios, velocidades, paquetes o promociones",
  },
  {
    intent: "sales.upgrade",
    workflowType: "SALES",
    description: "quiere cambiar/mejorar su plan o aumentar velocidad",
  },
  {
    intent: "sales.packages",
    workflowType: "GENERAL_INQUIRY",
    description: "(compatibilidad previa) planes y contratación",
  },
  {
    intent: "support.service_cancellation",
    workflowType: null,
    description: "solicitud de cancelación, baja definitiva o retiro del servicio",
  },
  {
    intent: "support.equipment_return",
    workflowType: null,
    description: "devolución o entrega de equipos/módem",
  },
  {
    intent: "billing.dispute",
    workflowType: null,
    description: "reclamo o disputa por cobros indebidos o facturas erróneas",
  },
  {
    intent: "billing.payment_agreement",
    workflowType: null,
    description: "solicitud de prórroga, acuerdo de pago, espera o promesa de pago para una fecha posterior",
  },
  {
    intent: "billing.plan_change",
    workflowType: null,
    description: "solicitud de cancelar o quitar servicios adicionales (ej. televisión/TV), bajar de plan, o consultar modificaciones en el valor mensual/promociones del contrato",
  },
  {
    intent: "general.complaint",
    workflowType: null,
    description: "queja formal por mala atención o inconformidad grave",
  },
  {
    intent: "general.inquiry",
    workflowType: "GENERAL_INQUIRY",
    description: "pregunta general de la empresa (oficinas, horarios, cobertura, sectores)",
  },
  {
    intent: "unknown",
    workflowType: null,
    description: "no se puede determinar",
  },
] as const;

export type CatalogIntent = (typeof INTENT_CATALOG)[number]["intent"];

export function mapIntentToWorkflowType(intent: string): string | null {
  const exact = INTENT_CATALOG.find((row) => row.intent === intent);
  if (exact) return exact.workflowType;
  // Prefijo (compat): support.* → SUPPORT_INTERNET
  const prefix = intent.split(".")[0] ?? "";
  const byPrefix = INTENT_CATALOG.find((row) => row.intent.startsWith(`${prefix}.`));
  return byPrefix?.workflowType ?? null;
}

export function intentListForPrompt(): string {
  return INTENT_CATALOG.map((row) => row.intent).join(" | ");
}
