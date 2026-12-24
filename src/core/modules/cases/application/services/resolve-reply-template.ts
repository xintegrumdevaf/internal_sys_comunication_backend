import type { CaseContext } from "../../domain/contexts/case-context";
import type { WorkflowDefinition, WorkflowStepOutcome } from "../engine/workflow-definition";

const CLARIFY_TEMPLATE =
  "No logré comprender del todo tu solicitud. ¿Podrías indicarme si necesitas ayuda con soporte técnico de internet, pagos y facturación, o prefieres comunicarte con un asesor?";

const REQUEST_HUMAN_TEMPLATE =
  "¡Recibido! Con mucho gusto, ya te comunico con un asesor de nuestro equipo para ayudarte directamente.";

/**
 * Formatea montos para plantillas/compose (ej. 45.5 → "45.50").
 */
export function formatDebtAmount(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value.toFixed(2);
  }
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n.toFixed(2);
  }
  return null;
}

/**
 * Resuelve la plantilla de negocio (02_STATE_MACHINE.md §12) a partir del
 * outcome del motor o de una decision de arbitraje (CLARIFY / REQUEST_HUMAN).
 */
export function resolveReplyTemplate(input: {
  definition?: WorkflowDefinition | null;
  outcome?: WorkflowStepOutcome;
  decision?: "CLARIFY" | "REQUEST_HUMAN";
  context?: CaseContext;
  customerText?: string;
}): { templateHint: string; resultVars: Record<string, unknown>; action: string; status: string; missingFields?: string[] } {
  if (input.decision === "CLARIFY") {
    return {
      templateHint: CLARIFY_TEMPLATE,
      resultVars: {},
      action: "CLARIFY",
      status: "CLARIFY",
    };
  }
  if (input.decision === "REQUEST_HUMAN") {
    return {
      templateHint: REQUEST_HUMAN_TEMPLATE,
      resultVars: {},
      action: "REQUEST_HUMAN",
      status: "REQUEST_HUMAN",
    };
  }

  const outcome = input.outcome;
  const templates = input.definition?.replyTemplates ?? {};
  const contextData =
    input.context && "data" in input.context
      ? (input.context.data as Record<string, unknown>)
      : {};

  if (!outcome) {
    return {
      templateHint: templates.ACTIVE ?? "Estamos procesando tu solicitud.",
      resultVars: flattenContext(contextData),
      action: "UNKNOWN",
      status: "ACTIVE",
    };
  }

  if (outcome.type === "WAITING_USER") {
    const diagnostic = (contextData.diagnostic ?? {}) as Record<string, unknown>;
    const question =
      typeof diagnostic.lastQuestion === "string" ? diagnostic.lastQuestion : "";
    const waitingDecl = input.definition?.waitingSteps?.[outcome.nextState];
    const missingFields = input.context?._engine?.missingFields;
    let templateHint =
      waitingDecl?.pendingQuestion ??
      templates[outcome.nextState] ??
      templates.WAITING_USER_CLIENT ??
      CLARIFY_TEMPLATE;
    if (templateHint.trim() === "{{question}}" && !question.trim()) {
      templateHint = CLARIFY_TEMPLATE;
    }
    if (
      templateHint.trim() === "{{answer}}" &&
      !(typeof contextData.answer === "string" && contextData.answer.trim())
    ) {
      templateHint = CLARIFY_TEMPLATE;
    }
    const friendlyMissingFields = missingFields
      ?.map((f): string | null => {
        if (f === "nationalId") return "el número de cédula del titular del servicio";
        if (f === "selectedOption") return "que nos indiques el número de la opción";
        if (f === "contractCode") return "el código o número de contrato";
        if (f === "address") return "la dirección del servicio";
        if (f === "newAddress") return "la dirección del nuevo domicilio";
        if (f === "references") return "dos referencias del nuevo domicilio";
        if (f === "mapLocation" || f === "location" || f === "coordinates") {
          return "la ubicación en el mapa o link de Google Maps";
        }
        if (f === "fullName") return "el nombre completo del titular";
        if (f === "amount") return "el monto del pago";
        if (f === "reference") return "el número de referencia del comprobante";
        if (f === "requestedSpeed") return "la velocidad o plan de internet que te interesa";
        if (f === "confirm") return "tu confirmación";
        if (f === "receipt") return "la foto o captura del comprobante";
        if (f === "answer") return "una respuesta clara";
        if (f === "action") return null;
        return "los datos solicitados";
      })
      .filter((v): v is string => Boolean(v));

    if (
      contextData.purpose === "payment_methods" &&
      (!contextData.receiptAttempts || contextData.receiptAttempts === 0)
    ) {
      if (typeof contextData.paymentMethodsInfo === "string" && contextData.paymentMethodsInfo.trim().length > 0) {
        templateHint = `${contextData.paymentMethodsInfo.trim()}\n\nUna vez realizado tu pago, envíanos la foto o comprobante por aquí mismo para registrarlo.`;
      }
    } else if (
      outcome.nextState === "WAITING_USER_DISAMBIGUATE" &&
      Array.isArray(contextData.pendingContracts) &&
      contextData.pendingContracts.length > 0
    ) {
      const contracts = contextData.pendingContracts as Array<{
        id: string;
        contractCode?: string;
        name: string;
        address?: string;
        label?: string;
        sector?: string;
      }>;
      const listFormatted = contracts
        .map((c, idx) => {
          const num = idx + 1;
          const contractPart = c.contractCode || c.id ? `Contrato #${c.contractCode || c.id}` : "";
          const sectorPart = c.sector ? ` (Sector ${c.sector})` : "";
          const mainLabel = c.label || c.address || `${contractPart}${sectorPart}`;
          const extraAddress = c.address && mainLabel !== c.address ? `\n   📍 Dirección: ${c.address}` : "";
          return `${num}️⃣ ${mainLabel}${extraAddress}`.trim();
        })
        .join("\n");
      const actionInstruction =
        contracts.length === 2
          ? "Por favor presiona el botón del contrato que presenta el inconveniente a continuación (o responde con el número 1, 2... o selecciónalo indicando el sector o dirección):"
          : "Por favor presiona 'Ver opciones' y selecciona el contrato de la lista a continuación (o responde con el número 1, 2... o selecciónalo indicando el sector o dirección):";
      templateHint = `Encontré ${contracts.length} contratos activos asociados a tu cédula:\n\n${listFormatted}\n\n${actionInstruction}`;
    } else if (contextData.clientNotFound && contextData.lastSearchedNationalId) {
      templateHint = `No encontré información ni ningún contrato registrado con la cédula ${contextData.lastSearchedNationalId}. Por favor verifica el número e indícanos nuevamente el número de cédula del titular del servicio.`;
    } else if (
      outcome.nextState === "WAITING_USER_LOCATION" &&
      typeof contextData.address === "string" &&
      contextData.address.trim().length > 0
    ) {
      const addr = contextData.address.trim();
      const coverage = contextData.coverage as { hasCoverage?: boolean; reason?: string } | undefined;
      if (coverage && !coverage.hasCoverage) {
        templateHint = `Revisamos la dirección que nos indicaste en "${addr}", pero actualmente no identificamos cobertura directa en ese sector en nuestros mapas de red de fibra óptica. Para verificar con total precisión si tu domicilio está en el límite de alguna zona con servicio, ¿podrías compartirnos tu ubicación GPS por WhatsApp o confirmarnos si deseas consultar otra dirección?`;
      } else {
        templateHint = `Recibimos tu dirección en "${addr}". Para verificar la factibilidad y cobertura exacta de fibra óptica en tu zona, por favor compártenos tu ubicación de WhatsApp 📎 o indícanos alguna referencia cercana.`;
      }
    } else if (friendlyMissingFields && friendlyMissingFields.length > 0) {
      templateHint = `Aún necesitamos ${friendlyMissingFields.join(" y ")}. ${templateHint}`;
    }
    return {
      templateHint,
      resultVars: {
        ...flattenContext(contextData),
        question,
        notFoundNationalId: contextData.lastSearchedNationalId ?? "",
      },
      action: outcome.nextState,
      status: "WAITING_USER",
      missingFields,
    };
  }

  if (outcome.type === "COMPLETED") {
    return resolveCompleted(templates, contextData);
  }

  if (outcome.type === "ESCALATED") {
    let hint = templates.ESCALATED ?? REQUEST_HUMAN_TEMPLATE;
    if (outcome.reason === "UNANSWERED_PAYMENT_METHODS") {
      hint =
        "Con mucho gusto, te comunico con un asesor de nuestro equipo de Facturación para que te proporcione los canales y números de cuenta bancaria autorizados vigentes.";
    } else if (outcome.reason === "BILLING_DEBT_ESCALATED") {
      const balance = (contextData.balance ?? {}) as Record<string, unknown>;
      const debtFormatted = formatDebtAmount(balance.amount) ?? formatDebtAmount(balance.debt);
      hint = debtFormatted
        ? (templates.RESPOND_DEBT_WITH_OPTIONS ??
          "Revisé tu cuenta y encontré un saldo pendiente de ${{debt}}. Te comunico con un asesor de nuestro equipo de Facturación para ayudarte con la gestión de tu pago.")
        : "Revisé tu cuenta y encontré un saldo pendiente. Te comunico con un asesor de nuestro equipo de Facturación para ayudarte con la gestión de tu pago.";
      return {
        templateHint: hint,
        resultVars: {
          ...flattenContext(contextData),
          hasDebt: true,
          debt: debtFormatted ?? "",
          amount: balance.amount ?? balance.debt,
        },
        action: "RESPOND_DEBT_WITH_OPTIONS",
        status: "ESCALATED",
      };
    } else if (outcome.reason === "SUPPORT_DEBT_ESCALATED") {
      const balance = (contextData.balance ?? {}) as Record<string, unknown>;
      const debtFormatted = formatDebtAmount(balance.amount) ?? formatDebtAmount(balance.debt);
      hint = debtFormatted
        ? (templates.RESPOND_DEBT ??
          "Detectamos un saldo pendiente de ${{debt}} en tu cuenta. Te comunico con un asesor de Soporte Técnico para revisar tu servicio y ayudarte con tu caso.")
        : "Detectamos un saldo pendiente en tu cuenta. Te comunico con un asesor de Soporte Técnico para revisar tu servicio y ayudarte con tu caso.";
      return {
        templateHint: hint,
        resultVars: {
          ...flattenContext(contextData),
          hasDebt: true,
          debt: debtFormatted ?? "",
          amount: balance.amount ?? balance.debt,
        },
        action: "RESPOND_DEBT",
        status: "ESCALATED",
      };
    } else if (contextData.allContractsInactive) {
      hint = `Identificamos tu número de cédula, pero tus contratos anteriores figuran como retirados o anulados y actualmente no registras un servicio de internet activo. Te comunicamos con un asesor para asistirte.`;
    }
    return {
      templateHint: hint,
      resultVars: flattenContext(contextData),
      action: "ESCALATED",
      status: "ESCALATED",
    };
  }

  // CONTINUE leftover / ACTIVE
  const balance = (contextData.balance ?? {}) as Record<string, unknown>;
  if (
    outcome.nextState === "RESPOND_NO_DEBT" ||
    outcome.nextState === "RESPOND_DEBT_WITH_OPTIONS" ||
    (templates.RESPOND_NO_DEBT && balance.hasDebt === false) ||
    (templates.RESPOND_DEBT_WITH_OPTIONS && balance.hasDebt === true)
  ) {
    return billingBalanceReply(templates, contextData, balance, "ACTIVE", outcome.nextState);
  }
  if (balance.hasDebt === true || outcome.nextState === "RESPOND_DEBT") {
    return debtReply(templates, contextData, balance, "ACTIVE");
  }
  if (outcome.nextState === "RESPOND_OFFER") {
    const offer = (contextData.offer ?? {}) as Record<string, unknown>;
    return {
      templateHint: templates[outcome.nextState] ?? templates.ACTIVE ?? "Seguimos con tu caso.",
      resultVars: {
        ...flattenContext(contextData),
        offerAnswer: offer.answer ?? "",
      },
      action: outcome.nextState,
      status: "ACTIVE",
    };
  }

  return {
    templateHint: templates.ACTIVE ?? "Seguimos con tu caso.",
    resultVars: flattenContext(contextData),
    action: outcome.nextState,
    status: "ACTIVE",
  };
}

function resolveCompleted(
  templates: Record<string, string>,
  contextData: Record<string, unknown>,
): { templateHint: string; resultVars: Record<string, unknown>; action: string; status: string } {
  const balance = (contextData.balance ?? {}) as Record<string, unknown>;
  const payment = (contextData.payment ?? {}) as Record<string, unknown>;
  const offer = (contextData.offer ?? {}) as Record<string, unknown>;
  const flat = flattenContext(contextData);

  if (payment.status === "RECORDED" || payment.status === "PENDING") {
    const amount = formatDebtAmount(payment.amount) ?? "";
    return {
      templateHint:
        "Recibimos tu información de pago. Un asesor de nuestro equipo de Facturación la revisará para proceder con el registro del pago.",
      resultVars: {
        ...flat,
        debt: amount,
        reference: payment.reference ?? "",
        paymentMessage: amount
          ? `Revisaremos tu información de pago de $${amount} (ref. ${String(payment.reference ?? "")}) para proceder con el registro.`
          : "Revisaremos tu información de pago para proceder con el registro.",
      },
      action: "RECORD_PAYMENT",
      status: "ESCALATED",
    };
  }

  // BILLING consulta de saldo (§15): dos plantillas distintas según hasDebt.
  if (
    (templates.RESPOND_NO_DEBT || templates.RESPOND_DEBT_WITH_OPTIONS) &&
    balance.hasDebt !== undefined
  ) {
    return billingBalanceReply(templates, contextData, balance, "COMPLETED");
  }

  // SUPPORT cierre por deuda.
  if (balance.hasDebt === true && templates.RESPOND_DEBT) {
    return debtReply(templates, contextData, balance, "COMPLETED");
  }

  const answerStr = typeof contextData.answer === "string" ? contextData.answer : typeof offer.answer === "string" ? offer.answer : "";

  return {
    templateHint: templates.COMPLETED ?? "Tu solicitud fue atendida.",
    resultVars: {
      ...flat,
      diagnostic:
        typeof (contextData.diagnostic as { result?: string } | undefined)?.result === "string"
          ? (contextData.diagnostic as { result: string }).result
          : "",
      offerAnswer: answerStr,
      answer: answerStr,
      paymentMessage: "",
    },
    action: "COMPLETED",
    status: "COMPLETED",
  };
}

function billingBalanceReply(
  templates: Record<string, string>,
  contextData: Record<string, unknown>,
  balance: Record<string, unknown>,
  status: string,
  nextState?: string,
): { templateHint: string; resultVars: Record<string, unknown>; action: string; status: string } {
  const hasDebt = balance.hasDebt === true || nextState === "RESPOND_DEBT_WITH_OPTIONS";
  const debtFormatted = formatDebtAmount(balance.amount) ?? formatDebtAmount(balance.debt);
  const debtValue = debtFormatted ?? (hasDebt ? "" : "0.00");
  const flat = flattenContext(contextData);

  if (!hasDebt) {
    return {
      templateHint:
        templates.RESPOND_NO_DEBT ??
        "Revisé tu cuenta y no tienes ningún saldo pendiente en este momento.",
      resultVars: {
        ...flat,
        hasDebt: false,
        debt: debtValue,
        amount: balance.amount ?? balance.debt ?? 0,
      },
      action: "RESPOND_NO_DEBT",
      status,
    };
  }

  return {
    templateHint:
      templates.RESPOND_DEBT_WITH_OPTIONS ??
      "Revisé tu cuenta y encontré un saldo pendiente de ${{debt}}. Si ya realizaste el pago, envíame la foto del comprobante y lo registro; si no, cuéntame si necesitas ayuda con las formas de pago disponibles.",
    resultVars: {
      ...flat,
      hasDebt: true,
      debt: debtValue,
      amount: balance.amount ?? balance.debt,
    },
    action: "RESPOND_DEBT_WITH_OPTIONS",
    status,
  };
}

function debtReply(
  templates: Record<string, string>,
  contextData: Record<string, unknown>,
  balance: Record<string, unknown>,
  status: string,
): { templateHint: string; resultVars: Record<string, unknown>; action: string; status: string } {
  const debtFormatted = formatDebtAmount(balance.amount) ?? formatDebtAmount(balance.debt);
  const debtValue = debtFormatted ?? "";
  return {
    templateHint:
      templates.RESPOND_DEBT ??
      "Detectamos un saldo pendiente de {{debt}} en tu cuenta. Cuando regularices el pago podemos continuar con el soporte técnico.",
    resultVars: {
      ...flattenContext(contextData),
      hasDebt: true,
      debt: debtValue,
      amount: balance.amount ?? balance.debt,
    },
    action: "RESPOND_DEBT",
    status,
  };
}

function extractCustomerFirstName(fullName?: string): string {
  if (!fullName || typeof fullName !== "string") return "";
  const parts = fullName.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= 1) return capitalizeWords(parts[0] ?? "");
  if (parts.length === 2) return capitalizeWords(parts[0] ?? "");
  // En Ecuador los registros en CRM suelen ser APELLIDO_PATERNO APELLIDO_MATERNO NOMBRES
  // e.g. "FUENTES MEZA JEAN PIERRE" -> "Jean Pierre"
  const givenNames = parts.slice(2).join(" ");
  return capitalizeWords(givenNames || parts[0] || "");
}

function capitalizeWords(str: string): string {
  return str.toLowerCase().replace(/(?:^|\s)\S/g, (a) => a.toUpperCase());
}

function flattenContext(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      for (const [innerKey, innerValue] of Object.entries(value as Record<string, unknown>)) {
        out[innerKey] = innerValue;
        out[`${key}.${innerKey}`] = innerValue;
      }
    } else {
      out[key] = value;
    }
  }

  const clientObj = data.client as { fullName?: string } | undefined;
  const pendingContracts = Array.isArray(data.pendingContracts)
    ? (data.pendingContracts as Array<{ name?: string }>)
    : [];
  const rawFullName = (clientObj?.fullName || pendingContracts[0]?.name || "").trim();

  if (rawFullName) {
    out["fullName"] = rawFullName;
    out["client.fullName"] = rawFullName;
    const firstName = extractCustomerFirstName(rawFullName);
    if (firstName) {
      out["clientName"] = firstName;
      out["clientFirstName"] = firstName;
    }
  }

  return out;
}
