import type { Case, CaseStatus } from "../../domain/case.entity";
import type { CaseContext } from "../../domain/contexts/case-context";
import type { WorkflowInstance } from "../../domain/workflow-instance.entity";
import type { AutomationState } from "../../domain/automation-state.entity";

export type CaseAggregate = {
  case: Case;
  workflowInstance: WorkflowInstance;
};

export type CreateCaseInput = {
  conversationId: string;
  workflowType: string;
  departmentId: string | null;
  context: CaseContext;
  initialState: string;
  expiresAt: Date | null;
};

/**
 * Actualizacion optimista (docs/spec/01_DATA_MODEL.md §3): `expectedCaseVersion`
 * y `expectedWorkflowVersion` deben coincidir con la fila actual o la
 * implementacion debe lanzar (0 rows affected -> conflicto, reintento a nivel
 * de aplicacion).
 */
export type ApplyCaseTransitionInput = {
  caseId: string;
  expectedCaseVersion: number;
  expectedWorkflowVersion: number;
  status: CaseStatus;
  context: CaseContext;
  currentState: string;
  /** `undefined` = no tocar la columna; se pasa explicito en cada llamada relevante. */
  departmentId?: string | null;
  expiresAt: Date | null;
};

export interface CaseRepositoryPort {
  create(input: CreateCaseInput): Promise<CaseAggregate>;

  findById(caseId: string): Promise<CaseAggregate | null>;

  /** Invariante: a lo sumo un caso por conversacion en ACTIVE/WAITING_USER. */
  findActiveByConversation(conversationId: string): Promise<CaseAggregate | null>;

  findPausedByConversationAndType(
    conversationId: string,
    workflowType: string,
  ): Promise<CaseAggregate | null>;

  listByConversation(conversationId: string): Promise<Case[]>;

  /** Carga casos de múltiples conversaciones en una sola consulta batch (opcional en fakes). */
  listByConversationIds?(conversationIds: string[]): Promise<Map<string, Case[]>>;

  listAutomatableExpiring(now: Date): Promise<Case[]>;

  /**
   * Lista casos aún en manos de IA (sin agente asignado y con automatización activa)
   * que superaron el umbral de espera en WAITING_USER o se atascaron en NEW/ACTIVE.
   */
  listStaleAiCases?(input: {
    waitingCutoff: Date;
    stuckCutoff: Date;
    limit?: number;
  }): Promise<Case[]>;

  applyTransition(input: ApplyCaseTransitionInput): Promise<CaseAggregate>;

  setAssignedAgent(caseId: string, agentId: string | null): Promise<void>;

  /**
   * Asigna atómicamente el caso solo si `assigned_agent_id IS NULL` y la versión coincide.
   * Devuelve la nueva versión del caso, o `null` si otro agente/worker ganó la carrera.
   */
  claimUnassignedAgent?(
    caseId: string,
    agentId: string,
    expectedVersion: number,
  ): Promise<number | null>;

  getAutomationState(caseId: string): Promise<AutomationState | null>;

  /** Carga estados de automatización de múltiples casos en una sola consulta batch (opcional en fakes). */
  getAutomationStatesByCaseIds?(caseIds: string[]): Promise<Map<string, AutomationState>>;

  setAutomationEnabled(
    caseId: string,
    enabled: boolean,
    options: { reason?: string | null; changedBy?: string | null },
  ): Promise<AutomationState>;

  appendEvent(caseId: string, type: string, payload: Record<string, unknown>): Promise<void>;

  /** Eventos de `workflow_event` para timeline / resumen §D. */
  listEvents(caseId: string): Promise<Array<{ type: string; payload: Record<string, unknown>; occurredAt: Date }>>;

  /**
   * Casos `HUMAN_ACTIVE` por agente — usado por el algoritmo de
   * auto-asignacion (docs/spec/06_BACKEND_GAPS.md §2) para elegir al agente
   * con menor carga del departamento. Devuelve 0 para los ids sin casos.
   */
  countActiveCasesByAgent(agentIds: string[]): Promise<Record<string, number>>;

  /**
   * Métricas de inicio O(1) agregadas por rol (agent, manager, admin)
   * ejecutadas en una sola pasada en base de datos.
   */
  getDashboardMetrics(input: DashboardMetricsInput): Promise<DashboardMetricsResult>;

  /**
   * Consulta casos en HUMAN_ACTIVE donde el cliente espera respuesta del asesor asignado
   * y el tiempo de espera supera minWaitMinutes (para centinela de SLA). Opcional en fakes.
   */
  findUnattendedHumanCases?(minWaitMinutes: number, limit?: number): Promise<UnattendedHumanCaseItem[]>;
}

export type UnattendedHumanCaseItem = {
  caseId: string;
  conversationId: string;
  departmentId: string | null;
  departmentName: string | null;
  assignedAgentId: string | null;
  assignedAgentName: string | null;
  customerName: string;
  customerPhone: string;
  waitMinutes: number;
};

export type DashboardMetricsInput = {
  actorId: string;
  role: "agent" | "manager" | "admin";
  targetUserId: string;
  departmentIds: string[];
  primaryDepartmentId: string | null;
};

export type DepartmentBreakdownMetric = {
  departmentId: string | null;
  departmentName: string;
  activeCases: number;
  queueCases?: number;
  handledCases?: number;
};

export type DashboardMetricsResult = {
  openConversations: number;
  myAssignedCases: number;
  escalatedPending: number;
  waitingUser: number;
  unattendedCases: number;
  departmentCases?: number;
  unassignedQueue?: number;
  teamLoad?: Array<{ agentId: string; agentName: string; activeCases: number }>;
  departmentBreakdown?: DepartmentBreakdownMetric[];
};
