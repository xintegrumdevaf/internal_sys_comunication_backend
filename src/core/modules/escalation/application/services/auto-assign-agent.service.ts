import type { Agent } from "../../../departments/domain/agent.entity";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { CaseRepositoryPort } from "../../../cases/application/ports/case.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import { isAgentEligibleForDepartmentQueue } from "../../../departments/application/services/agent-department-scope.helper";

export type AutoAssignAgentDeps = {
  agentRepo: AgentRepositoryPort;
  caseRepo: CaseRepositoryPort;
  departmentRepo?: Pick<DepartmentRepositoryPort, "findById">;
  broadcaster?: Pick<RealtimeBroadcaster, "isUserConnected">;
  /**
   * Umbral opcional de referencia o fallback por defecto (default: 6).
   */
  maxActiveCasesPerAgent?: number;
};

export type AutoAssignOptions = {
  /**
   * Si es true, ignora el tope de casos concurrentes (para transferencias forzadas o casos críticos).
   */
  ignoreCapacityLimit?: boolean;
};

export type AutoAssignExclusionReason =
  | "eligible"
  | "inactive"
  | "role_excluded"
  | "shift_off"
  | "status_paused"
  | "status_offline"
  | "sse_disconnected"
  | "capacity_full";

export type AutoAssignAgentEvaluation = {
  agentId: string;
  agentName: string;
  email: string;
  eligible: boolean;
  reasonCode: AutoAssignExclusionReason;
  reasonLabel: string;
  activeCases?: number;
  maxConcurrency?: number;
};

export type AutoAssignAvailabilityDiagnostic = {
  departmentId: string;
  maxConcurrency: number;
  evaluatedAgents: AutoAssignAgentEvaluation[];
  summaryText: string;
};

/**
 * Elige el agente humano que debe recibir un caso recién escalado dentro de
 * un departamento. Reglas:
 *
 * 1. Solo agentes `active` con `autoAssignEnabled`, actualmente conectados
 *    (`broadcaster.isUserConnected(id) === true`) y con `role` `agent` o
 *    `manager` (los `admin` no reciben carga operativa automática).
 *    Si un agente se desconecta o cierra sesión, queda estrictamente excluido
 *    del pool de asignación.
 * 2. Elegibles: `primaryDepartmentId` del departamento, o con
 *    `agent_membership` explícita en él (departamentos `restricted` con
 *    varios agentes asignados vía membership).
 * 3. Balanceo Equitativo Garantizado (Least-Connections): Entre los elegibles,
 *    se elige al de MENOR carga activa en ese instante (`HUMAN_ACTIVE`).
 * 4. Desempate determinista por nombre.
 * 5. Si no hay ningún agente elegible en turno, devuelve `null` — el caso
 *    queda en estado ESCALATED en el pool del departamento a la espera de claim
 *    o asignación manual.
 */
export class AutoAssignAgentService {
  constructor(private readonly deps: AutoAssignAgentDeps) {}

  async pickAgentForDepartment(
    departmentId: string,
    options?: AutoAssignOptions,
  ): Promise<Agent | null> {
    const { candidates } = await this.evaluateDepartment(departmentId, options);
    return candidates[0] ?? null;
  }

  async diagnoseDepartmentAvailability(
    departmentId: string,
    options?: AutoAssignOptions,
  ): Promise<AutoAssignAvailabilityDiagnostic> {
    const { maxConcurrency, evaluatedAgents } = await this.evaluateDepartment(departmentId, options);
    const summaryText =
      evaluatedAgents.length === 0
        ? "No hay asesores asignados al departamento"
        : evaluatedAgents
            .filter((item) => !item.eligible)
            .map((item) => `${item.agentName}: ${item.reasonLabel}`)
            .join(" | ") || "Todos los asesores evaluados resultaron elegibles";

    return {
      departmentId,
      maxConcurrency,
      evaluatedAgents,
      summaryText,
    };
  }

  private async evaluateDepartment(
    departmentId: string,
    options?: AutoAssignOptions,
  ): Promise<{
    candidates: Agent[];
    maxConcurrency: number;
    evaluatedAgents: AutoAssignAgentEvaluation[];
  }> {
    const allAgents = await this.deps.agentRepo.list();
    const departmentAgents: Agent[] = [];
    for (const agent of allAgents) {
      const inDept = await isAgentEligibleForDepartmentQueue(
        agent,
        departmentId,
        this.deps.agentRepo,
      );
      if (inDept) {
        departmentAgents.push(agent);
      }
    }

    const dept = await this.deps.departmentRepo?.findById(departmentId);
    const maxConcurrency = dept?.maxConcurrentCases ?? this.deps.maxActiveCasesPerAgent ?? 6;

    if (departmentAgents.length === 0) {
      return { candidates: [], maxConcurrency, evaluatedAgents: [] };
    }

    const loads = await this.deps.caseRepo.countActiveCasesByAgent(
      departmentAgents.map((a) => a.id),
    );
    const evaluatedAgents: AutoAssignAgentEvaluation[] = [];
    const candidates: Agent[] = [];

    for (const agent of departmentAgents) {
      const activeCases = loads[agent.id] ?? 0;
      const exclusion = this.classifyExclusion(agent, activeCases, maxConcurrency, options);
      if (exclusion) {
        evaluatedAgents.push({
          agentId: agent.id,
          agentName: agent.name,
          email: agent.email,
          eligible: false,
          reasonCode: exclusion.code,
          reasonLabel: exclusion.label,
          activeCases,
          maxConcurrency,
        });
        continue;
      }

      evaluatedAgents.push({
        agentId: agent.id,
        agentName: agent.name,
        email: agent.email,
        eligible: true,
        reasonCode: "eligible",
        reasonLabel: `disponible (${activeCases}/${maxConcurrency})`,
        activeCases,
        maxConcurrency,
      });
      candidates.push(agent);
    }

    // Balanceo Equitativo Garantizado (Least-Connections):
    // Siempre se elige al agente con menor carga activa en ese instante.
    candidates.sort((a, b) => {
      const diff = (loads[a.id] ?? 0) - (loads[b.id] ?? 0);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name, "es");
    });

    return { candidates, maxConcurrency, evaluatedAgents };
  }

  private classifyExclusion(
    agent: Agent,
    activeCases: number,
    maxConcurrency: number,
    options?: AutoAssignOptions,
  ): { code: AutoAssignExclusionReason; label: string } | null {
    if (!agent.active) return { code: "inactive", label: "usuario inactivo" };
    if (agent.role !== "agent" && agent.role !== "manager") {
      return { code: "role_excluded", label: `rol ${agent.role} excluido` };
    }
    if (!agent.autoAssignEnabled) {
      return { code: "shift_off", label: "turno/auto-asignación apagada" };
    }
    if (agent.availabilityStatus === "paused") {
      return { code: "status_paused", label: "estado en pausa" };
    }
    if (agent.availabilityStatus === "offline") {
      return { code: "status_offline", label: "estado desconectado (offline)" };
    }
    if (this.deps.broadcaster && !this.deps.broadcaster.isUserConnected(agent.id)) {
      return { code: "sse_disconnected", label: "sin conexión en tiempo real (SSE)" };
    }
    if (!options?.ignoreCapacityLimit && activeCases >= maxConcurrency) {
      return { code: "capacity_full", label: `cupo lleno (${activeCases}/${maxConcurrency})` };
    }
    return null;
  }
}
