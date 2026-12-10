import type { AuditEvent } from "../../domain/audit-event.entity";
import type { AuditDetailItem } from "../dtos/audit.dto";
import type {
  AuditContextLookupInput,
  AuditContextLookupResult,
} from "../ports/audit.repository.port";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const AGENT_ID_KEYS = [
  "assignedAgentId",
  "toAgentId",
  "fromAgentId",
  "previousAgentId",
  "targetAgentId",
  "agentId",
  "agentUserId",
] as const;

const DEPARTMENT_ID_KEYS = [
  "departmentId",
  "toDepartmentId",
  "fromDepartmentId",
  "previousDepartmentId",
  "fallbackDepartmentId",
  "originDepartmentId",
] as const;

const WORKFLOW_LABELS: Record<string, string> = {
  SUPPORT_INTERNET: "Soporte Técnico",
  BILLING_BALANCE: "Facturación / Pagos",
  SALES: "Ventas",
  HOME_RELOCATION: "Traslado de Domicilio",
  GENERAL_INQUIRY: "Consulta General",
};

const REASON_LABELS: Record<string, string> = {
  manual_transfer: "Transferencia manual",
  transfer_auto_assign: "Asignación automática tras transferencia",
  auto_assign: "Asignación automática por disponibilidad",
  overflow_fallback: "Desborde automático a departamento de respaldo",
  overflow_manager: "Desborde automático a supervisión en turno",
  AI_WAITING_TIMEOUT: "Tiempo máximo de espera con IA excedido",
  AI_STUCK_TIMEOUT: "Bloqueo en flujo automático de IA",
  AI_CLARIFY_TIMEOUT: "Sin respuesta tras solicitud de aclaración de IA",
  REQUEST_HUMAN: "Cliente solicitó hablar con un asesor",
  MAX_CLARIFY_ATTEMPTS_EXCEEDED: "IA no pudo clasificar tras varios intentos",
  EXTERNAL_SERVICE_ERROR: "Fallo en servicio externo",
  AI_ERROR: "Error del motor de IA",
  TIMEOUT: "Tiempo de espera agotado",
  TRANSFER_MANUAL: "Transferencia manual",
  TRANSFER_AUTO_ASSIGN: "Asignación automática al transferir",
  TRANSFER_QUEUE: "Transferido a cola de espera",
  HUMAN_CLAIMED: "Asesor tomó el caso",
  HUMAN_ASSIGNED: "Caso asignado a asesor",
  HUMAN_TAKEOVER: "Asesor tomó control manual",
  MANUAL_DISABLE: "Automatización pausada manualmente",
  returned_to_ai: "Caso devuelto al asistente IA",
  ai_resolved: "Resuelto automáticamente por el asistente IA",
  resolved: "Caso resuelto",
  no_response: "Sin respuesta del cliente",
  duplicate: "Caso duplicado",
  other: "Otro motivo",
};

export const EMPTY_AUDIT_CONTEXT: AuditContextLookupResult = {
  agents: {},
  departments: {},
  cases: {},
  conversations: {},
};

function asUuid(val: unknown): string | null {
  return typeof val === "string" && UUID_RE.test(val.trim()) ? val.trim() : null;
}

function asNonEmptyString(val: unknown): string | null {
  if (typeof val !== "string") return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asNumber(val: unknown): number | null {
  return typeof val === "number" && Number.isFinite(val) ? val : null;
}

export function extractLookupIds(events: AuditEvent[]): AuditContextLookupInput {
  const agentIds = new Set<string>();
  const departmentIds = new Set<string>();
  const caseIds = new Set<string>();
  const conversationIds = new Set<string>();

  for (const ev of events) {
    const resUuid = asUuid(ev.resourceId);
    if (resUuid) {
      if (ev.resourceType === "case") caseIds.add(resUuid);
      else if (ev.resourceType === "conversation") conversationIds.add(resUuid);
      else if (ev.resourceType === "agent") agentIds.add(resUuid);
      else if (ev.resourceType === "department") departmentIds.add(resUuid);
    }

    const meta = ev.metadata ?? {};
    for (const key of AGENT_ID_KEYS) {
      const id = asUuid(meta[key]);
      if (id) agentIds.add(id);
    }
    for (const key of DEPARTMENT_ID_KEYS) {
      const id = asUuid(meta[key]);
      if (id) departmentIds.add(id);
    }
    const metaCaseId = asUuid(meta.caseId);
    if (metaCaseId) caseIds.add(metaCaseId);
    const metaConvId = asUuid(meta.conversationId);
    if (metaConvId) conversationIds.add(metaConvId);
  }

  return {
    agentIds: [...agentIds],
    departmentIds: [...departmentIds],
    caseIds: [...caseIds],
    conversationIds: [...conversationIds],
  };
}

function formatCustomer(name: string | null | undefined, phone: string | null | undefined): string | null {
  const n = asNonEmptyString(name);
  const p = asNonEmptyString(phone);
  if (n && p) return `${n} (${p})`;
  return n ?? p ?? null;
}

function translateReason(raw: string | null): string | null {
  if (!raw) return null;
  return REASON_LABELS[raw] ?? raw;
}

function translateWorkflow(raw: string | null | undefined): string | null {
  if (!raw) return null;
  return WORKFLOW_LABELS[raw] ?? raw;
}

const DIFF_FIELD_LABELS: Record<string, string> = {
  name: "Nombre",
  slug: "Slug",
  visibility: "Visibilidad",
  maxConcurrentCases: "Límite casos/asesor",
  fallbackDepartmentId: "Respaldo",
  aiWaitingRescueMinutes: "Espera máxima con IA",
  active: "Estado",
  role: "Rol",
  autoAssignEnabled: "Auto-asignación",
};

function formatDurationShort(minutes: number): string {
  if (minutes < 60) return `${minutes} min`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

function formatDiffValue(
  key: string,
  val: unknown,
  ctx: AuditContextLookupResult,
): string {
  if (val === null || val === undefined) {
    return key === "aiWaitingRescueMinutes" ? "15 min (defecto)" : "ninguno";
  }
  if (key === "aiWaitingRescueMinutes" && typeof val === "number") {
    return formatDurationShort(val);
  }
  if (key === "active" && typeof val === "boolean") {
    return val ? "Activo" : "Inactivo";
  }
  if (key === "visibility" && typeof val === "string") {
    return val === "restricted" ? "Restringida" : "Compartida";
  }
  if (key === "fallbackDepartmentId" && typeof val === "string") {
    return ctx.departments[val]?.name ?? val;
  }
  return String(val);
}

function summarizeStateDiff(
  before: Record<string, unknown> | null,
  after: Record<string, unknown> | null,
  ctx: AuditContextLookupResult,
): string | null {
  if (!before || !after) return null;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const changes: string[] = [];
  for (const key of keys) {
    const b = before[key];
    const a = after[key];
    if (JSON.stringify(b) === JSON.stringify(a)) continue;
    const label = DIFF_FIELD_LABELS[key] ?? key;
    changes.push(`${label} (${formatDiffValue(key, b, ctx)} → ${formatDiffValue(key, a, ctx)})`);
  }
  return changes.length > 0 ? changes.join(", ") : null;
}

export interface HumanizedAuditResult {
  summary: string;
  resourceLabel: string | null;
  details: AuditDetailItem[];
  resolvedDepartment: { id: string; name: string } | null;
}

export function humanizeAuditEvent(
  event: AuditEvent,
  ctx: AuditContextLookupResult = EMPTY_AUDIT_CONTEXT,
): HumanizedAuditResult {
  const meta = event.metadata ?? {};
  const details: AuditDetailItem[] = [];

  const actorLabel =
    event.actorName ?? (event.actorType === "system" ? "El sistema" : "Un usuario");

  // 1. Resolver entidades relacionadas
  const caseId =
    (event.resourceType === "case" ? asUuid(event.resourceId) : null) ?? asUuid(meta.caseId);
  const caseInfo = caseId ? ctx.cases[caseId] : undefined;

  const convId =
    (event.resourceType === "conversation" ? asUuid(event.resourceId) : null) ??
    asUuid(meta.conversationId) ??
    caseInfo?.conversationId ??
    null;
  const convInfo = convId ? ctx.conversations[convId] : undefined;

  const customerLabel =
    formatCustomer(caseInfo?.customerName ?? convInfo?.customerName, caseInfo?.customerPhone ?? convInfo?.customerPhone) ??
    formatCustomer(asNonEmptyString(meta.customerName), asNonEmptyString(meta.customerPhone));

  const targetDeptId =
    asUuid(meta.toDepartmentId) ??
    asUuid(meta.departmentId) ??
    event.departmentId ??
    caseInfo?.departmentId ??
    null;
  const targetDeptName =
    asNonEmptyString(meta.toDepartmentName) ??
    asNonEmptyString(meta.departmentName) ??
    (targetDeptId ? ctx.departments[targetDeptId]?.name : null) ??
    event.departmentName ??
    caseInfo?.departmentName ??
    null;

  const prevDeptId = asUuid(meta.previousDepartmentId) ?? asUuid(meta.fromDepartmentId);
  const prevDeptName =
    asNonEmptyString(meta.previousDepartmentName) ??
    (prevDeptId ? ctx.departments[prevDeptId]?.name : null);

  const assignedAgentId = asUuid(meta.assignedAgentId) ?? asUuid(meta.toAgentId);
  const assignedAgent = assignedAgentId ? ctx.agents[assignedAgentId] : undefined;
  const assignedAgentName =
    asNonEmptyString(meta.assignedAgentName) ?? assignedAgent?.name ?? null;

  const targetAgentId =
    event.resourceType === "agent"
      ? asUuid(event.resourceId)
      : asUuid(meta.targetAgentId) ?? asUuid(meta.agentId);
  const targetAgent = targetAgentId ? ctx.agents[targetAgentId] : undefined;

  const workflowLabel = translateWorkflow(
    asNonEmptyString(meta.workflowType) ?? caseInfo?.workflowType,
  );
  const rawReason = asNonEmptyString(meta.reason);
  const reasonLabel = translateReason(rawReason);
  const transferNote = asNonEmptyString(meta.transferNote) ?? asNonEmptyString(meta.note);
  const elapsedMinutes = asNumber(meta.elapsedMinutes);
  const thresholdMinutes = asNumber(meta.thresholdMinutes);
  const thresholdSource = asNonEmptyString(meta.thresholdSource);

  // 2. Construir resourceLabel humano
  let resourceLabel: string | null = null;
  if (event.resourceType === "case") {
    const parts = [workflowLabel ? `Caso de ${workflowLabel}` : "Caso"];
    if (customerLabel) parts.push(customerLabel);
    resourceLabel = parts.join(" · ");
  } else if (event.resourceType === "conversation") {
    resourceLabel = customerLabel ? `Conversación · ${customerLabel}` : "Conversación";
  } else if (event.resourceType === "department") {
    const dName =
      asNonEmptyString(meta.departmentName) ??
      asNonEmptyString(meta.name) ??
      (asUuid(event.resourceId) ? ctx.departments[event.resourceId]?.name : null) ??
      event.departmentName;
    resourceLabel = dName ? `Departamento · ${dName}` : "Departamento";
  } else if (event.resourceType === "agent") {
    const aName = asNonEmptyString(meta.name) ?? targetAgent?.name;
    resourceLabel = aName ? `Agente · ${aName}` : "Agente";
  }

  // 3. Construir details estructurados (sin duplicar ni perder IDs)
  if (customerLabel) {
    details.push({
      label: "Cliente",
      value: customerLabel,
      ...(convId ? { technicalId: convId } : {}),
    });
  }
  if (workflowLabel) {
    details.push({ label: "Tipo de caso", value: workflowLabel });
  }
  if (prevDeptId && prevDeptId !== targetDeptId) {
    details.push({
      label: "Área origen",
      value: prevDeptName ?? "Departamento no encontrado",
      technicalId: prevDeptId,
    });
  }
  if (targetDeptId) {
    details.push({
      label: prevDeptId && prevDeptId !== targetDeptId ? "Área destino" : "Departamento",
      value: targetDeptName ?? "Departamento",
      technicalId: targetDeptId,
    });
  }
  if (assignedAgentId) {
    details.push({
      label: "Agente asignado",
      value: assignedAgentName
        ? assignedAgent?.email
          ? `${assignedAgentName} (${assignedAgent.email})`
          : assignedAgentName
        : "Agente no encontrado",
      technicalId: assignedAgentId,
    });
  }
  if (reasonLabel) {
    details.push({ label: "Motivo", value: reasonLabel });
  }
  if (transferNote && transferNote !== rawReason) {
    details.push({ label: "Nota / Observación", value: transferNote });
  }
  if (elapsedMinutes !== null && thresholdMinutes !== null) {
    const originText =
      thresholdSource === "department"
        ? "límite del departamento"
        : thresholdSource === "global_stuck"
          ? "límite global de bloqueo IA"
          : "límite global";
    details.push({
      label: "Tiempo de espera / Umbral",
      value: `${elapsedMinutes} min transcurridos (${originText}: ${thresholdMinutes} min)`,
    });
  }
  if (meta.aiWaitingRescueMinutes !== undefined) {
    const v = asNumber(meta.aiWaitingRescueMinutes);
    details.push({
      label: "Espera máxima con IA",
      value: v !== null ? `${v} minutos` : "Hereda valor global del sistema",
    });
  }

  // 4. Generar summary narrativo en español claro
  const customSummary = asNonEmptyString(meta.summary);
  let summary = customSummary ?? "";

  if (!summary) {
    const caseSubject = customerLabel ? `el caso de ${customerLabel}` : "el caso";
    const areaSuffix = targetDeptName ? ` en el área ${targetDeptName}` : "";

    switch (event.action) {
      case "CASE_ASSIGNED":
      case "CASE_REASSIGNED": {
        const target = assignedAgentName ?? "un asesor";
        const prevAgId = asUuid(meta.previousAgentId);
        const prevAgName = prevAgId ? ctx.agents[prevAgId]?.name : null;
        const fromPart = prevAgName && event.action === "CASE_REASSIGNED" ? ` desde ${prevAgName}` : "";
        const why = reasonLabel ? ` por ${reasonLabel.toLowerCase()}` : "";
        const verb = event.action === "CASE_REASSIGNED" ? "reasignó" : "asignó";
        summary = `${actorLabel} ${verb} ${caseSubject}${fromPart} a ${target}${areaSuffix}${why}.`;
        break;
      }
      case "CASE_AUTO_ASSIGNED": {
        const target = assignedAgentName ?? "un asesor disponible";
        const viaQueue = meta.via === "queue_drain" ? " desde la cola al liberarse un cupo" : "";
        const why = reasonLabel && meta.via !== "queue_drain" ? ` (${reasonLabel.toLowerCase()})` : "";
        summary = `El sistema asignó automáticamente ${caseSubject} a ${target}${areaSuffix}${viaQueue}${why}.`;
        break;
      }
      case "CASE_AUTO_ASSIGN_SKIPPED": {
        const diagSummary = asNonEmptyString(meta.summaryText) ?? "sin asesores disponibles";
        summary = `El sistema dejó ${caseSubject} en cola${areaSuffix} sin auto-asignar: ${diagSummary}.`;
        const evaluated = Array.isArray(meta.evaluatedAgents) ? meta.evaluatedAgents : [];
        for (const rawItem of evaluated) {
          if (rawItem && typeof rawItem === "object") {
            const item = rawItem as Record<string, unknown>;
            const name = asNonEmptyString(item.agentName);
            const reasonLabelItem = asNonEmptyString(item.reasonLabel);
            if (name && reasonLabelItem) {
              details.push({ label: name, value: reasonLabelItem });
            }
          }
        }
        break;
      }
      case "CASE_QUEUE_OVERFLOW": {
        const fromPart = prevDeptName ? ` desde ${prevDeptName}` : "";
        const toPart = targetDeptName ? ` hacia ${targetDeptName}` : "";
        const agentPart = assignedAgentName ? ` (asignado a ${assignedAgentName})` : "";
        const waitPart = asNumber(meta.waitMinutes) !== null ? ` tras ${meta.waitMinutes} min sin asesores conectados` : "";
        summary = `El sistema desbordó automáticamente ${caseSubject}${fromPart}${toPart}${agentPart}${waitPart}.`;
        break;
      }
      case "CASE_COMPLETED_BY_AI": {
        summary = `El asistente IA resolvió y cerró automáticamente ${caseSubject}${areaSuffix}.`;
        break;
      }
      case "CASE_EXPIRED": {
        summary = `El sistema cerró automáticamente ${caseSubject}${areaSuffix} por expiración tras inactividad.`;
        break;
      }
      case "CASE_SCHEDULED": {
        const tag = asNonEmptyString(meta.scheduleTag);
        const tagPart = tag ? ` (${tag})` : "";
        summary = `${actorLabel} puso en espera ${caseSubject}${tagPart}${areaSuffix}.`;
        break;
      }
      case "CONVERSATION_CLOSED": {
        const who = customerLabel ? ` con ${customerLabel}` : "";
        summary = `${actorLabel} cerró la conversación${who}${areaSuffix}.`;
        break;
      }
      case "AUTOMATION_ENABLED": {
        summary = `${actorLabel} devolvió ${caseSubject} al asistente IA${areaSuffix}.`;
        break;
      }
      case "AUTOMATION_DISABLED": {
        const why = reasonLabel ? ` (${reasonLabel})` : "";
        summary = `${actorLabel} pausó el asistente IA en ${caseSubject}${areaSuffix}${why}.`;
        break;
      }
      case "CASE_TRANSFERRED": {
        const fromPart = prevDeptName ? ` desde ${prevDeptName}` : "";
        const toPart = targetDeptName ? ` hacia ${targetDeptName}` : " a otra área";
        const agentPart = assignedAgentName
          ? ` (asignado a ${assignedAgentName})`
          : " (quedó en cola de espera)";
        const why = reasonLabel ? ` Motivo: ${reasonLabel}.` : "";
        summary = `${actorLabel} transfirió ${caseSubject}${fromPart}${toPart}${agentPart}.${why}`;
        break;
      }
      case "CASE_AI_TIMEOUT_RESCUED": {
        const toPart = targetDeptName ? ` hacia ${targetDeptName}` : "";
        const timePart =
          elapsedMinutes !== null ? ` tras ${elapsedMinutes} min sin respuesta` : "";
        const agentPart = assignedAgentName
          ? ` y lo asignó a ${assignedAgentName}`
          : " (quedó en cola de espera)";
        summary = `El sistema derivó automáticamente ${caseSubject}${toPart}${timePart}${agentPart}.`;
        break;
      }
      case "CASE_COMPLETED": {
        const closeWhy = reasonLabel ? ` (${reasonLabel})` : "";
        summary = `${actorLabel} marcó como resuelto ${caseSubject}${areaSuffix}${closeWhy}.`;
        break;
      }
      case "CASE_CANCELLED": {
        const cancelWhy = reasonLabel ? ` (${reasonLabel})` : "";
        summary = `${actorLabel} canceló ${caseSubject}${areaSuffix}${cancelWhy}.`;
        break;
      }
      case "CASE_CLAIMED":
      case "TAKE_CONTROL": {
        summary = `${actorLabel} tomó el control manual de ${caseSubject}${areaSuffix}.`;
        break;
      }
      case "CONVERSATION_REPLY": {
        const msgType = asNonEmptyString(meta.type);
        const typeSuffix = msgType && msgType !== "text" ? ` (${msgType})` : "";
        const who = customerLabel ? ` a ${customerLabel}` : " al cliente";
        summary = `${actorLabel} envió una respuesta${typeSuffix}${who}${areaSuffix}.`;
        break;
      }
      case "DEPARTMENT_CREATED":
      case "DEPARTMENT_UPDATED":
      case "DEPARTMENT_DEACTIVATED": {
        const verb =
          event.action === "DEPARTMENT_CREATED"
            ? "creó"
            : event.action === "DEPARTMENT_DEACTIVATED"
              ? "desactivó"
              : "actualizó";
        const diffSummary = summarizeStateDiff(event.beforeState, event.afterState, ctx);
        summary = diffSummary
          ? `${actorLabel} ${verb} ${targetDeptName ?? "el departamento"}: ${diffSummary}.`
          : `${actorLabel} ${verb} la configuración del departamento ${targetDeptName ?? "seleccionado"}.`;
        break;
      }
      case "AGENT_AVAILABILITY_CHANGED": {
        const isOn = meta.switch === "ON" || meta.currentAutoAssign === true;
        summary = `${actorLabel} ${isOn ? "activó su turno de atención" : "cerró su turno de atención"}${areaSuffix}.`;
        break;
      }
      case "USER_LOGIN":
      case "AGENT_LOGIN":
        summary = `${actorLabel} inició sesión en la plataforma${areaSuffix}.`;
        break;
      case "USER_LOGOUT":
      case "AGENT_LOGOUT": {
        const durSec = asNumber(meta.durationSeconds);
        const durPart =
          durSec !== null ? ` tras ${formatDurationShort(Math.max(1, Math.round(durSec / 60)))} conectado` : "";
        summary = `${actorLabel} cerró su sesión manualmente${durPart}${areaSuffix}.`;
        break;
      }
      case "AGENT_SESSION_EXPIRED_INACTIVITY": {
        const durSec = asNumber(meta.durationSeconds);
        const durPart =
          durSec !== null ? ` (duración: ${formatDurationShort(Math.max(1, Math.round(durSec / 60)))})` : "";
        summary = `Sesión de ${actorLabel} cerrada automáticamente por inactividad${durPart}${areaSuffix}.`;
        break;
      }
      case "AGENT_SESSION_CLOSED_TAB": {
        const durSec = asNumber(meta.durationSeconds);
        const durPart =
          durSec !== null ? ` (duración: ${formatDurationShort(Math.max(1, Math.round(durSec / 60)))})` : "";
        summary = `Sesión de ${actorLabel} cerrada automáticamente al cerrar la pestaña${durPart}${areaSuffix}.`;
        break;
      }
      case "SESSION_POLICY_UPDATED": {
        const mins = asNumber(meta.inactivityTimeoutMinutes);
        summary = `${actorLabel} actualizó la política de inactividad de sesión${mins !== null ? ` a ${formatDurationShort(mins)}` : ""}.`;
        break;
      }
      default: {
        summary = `${actorLabel} ejecutó ${event.action}${resourceLabel ? ` sobre ${resourceLabel}` : ""}${areaSuffix}.`;
        break;
      }
    }
  }

  const resolvedDepartment =
    event.departmentId && event.departmentName
      ? { id: event.departmentId, name: event.departmentName }
      : targetDeptId && targetDeptName
        ? { id: targetDeptId, name: targetDeptName }
        : event.departmentId
          ? { id: event.departmentId, name: "Departamento" }
          : null;

  return {
    summary,
    resourceLabel,
    details,
    resolvedDepartment,
  };
}
