import type { Agent } from "../../domain/agent.entity";
import type { AgentRepositoryPort } from "../ports/agent.repository.port";
import type { DepartmentRepositoryPort } from "../ports/department.repository.port";

/**
 * Construye el conjunto de departamentos realmente asignados al agente
 * (`primaryDepartmentId` + `departmentIds` / `agent_membership`).
 */
export function buildAllowedDepartmentSet(
  agent: Pick<Agent, "primaryDepartmentId" | "departmentIds">,
): Set<string> {
  const allowed = new Set<string>();
  if (agent.primaryDepartmentId) {
    allowed.add(agent.primaryDepartmentId);
  }
  for (const deptId of agent.departmentIds ?? []) {
    allowed.add(deptId);
  }
  return allowed;
}

/**
 * Filtra `activeDepartmentIds` para garantizar que solo contenga departamentos
 * presentes en `primaryDepartmentId` o `departmentIds` (evita colas huérfanas tras revocación).
 */
export function pruneActiveDepartmentIds(
  activeDepartmentIds: string[] | undefined,
  primaryDepartmentId: string | null | undefined,
  departmentIds: string[] | undefined,
): string[] | undefined {
  if (activeDepartmentIds === undefined) {
    return undefined;
  }
  const allowed = buildAllowedDepartmentSet({
    primaryDepartmentId: primaryDepartmentId ?? null,
    departmentIds,
  });
  return Array.from(new Set(activeDepartmentIds.filter((id) => allowed.has(id))));
}

/**
 * Verifica si un agente pertenece realmente a un departamento (como primario o membresía).
 */
export async function isAgentMemberOfDepartment(
  agent: Pick<Agent, "id" | "primaryDepartmentId" | "departmentIds">,
  departmentId: string,
  agentRepo: Pick<AgentRepositoryPort, "belongsToDepartment">,
): Promise<boolean> {
  if (agent.primaryDepartmentId === departmentId) {
    return true;
  }
  if (agent.departmentIds?.includes(departmentId)) {
    return true;
  }
  return agentRepo.belongsToDepartment(agent.id, departmentId);
}

/**
 * Determina si un agente es elegible para recibir casos de la cola de `departmentId`.
 * Invariante: primero debe pertenecer al departamento; `activeDepartmentIds` solo
 * restringe el subconjunto de colas activas en turno y nunca otorga acceso a un
 * departamento revocado.
 */
export async function isAgentEligibleForDepartmentQueue(
  agent: Pick<Agent, "id" | "primaryDepartmentId" | "departmentIds" | "activeDepartmentIds">,
  departmentId: string,
  agentRepo: Pick<AgentRepositoryPort, "belongsToDepartment">,
): Promise<boolean> {
  const isMember = await isAgentMemberOfDepartment(agent, departmentId, agentRepo);
  if (!isMember) {
    return false;
  }
  if (agent.activeDepartmentIds !== undefined) {
    return agent.activeDepartmentIds.includes(departmentId);
  }
  return true;
}

/**
 * Resuelve los departamentos cuya cola debe drenarse para un agente, garantizando
 * intersección estricta entre sus membresías vigentes y `activeDepartmentIds` (si existe).
 */
export async function resolveAgentQueueDepartmentIds(
  agent: Pick<Agent, "id" | "primaryDepartmentId" | "departmentIds" | "activeDepartmentIds">,
  departmentRepo: Pick<DepartmentRepositoryPort, "list">,
  agentRepo: Pick<AgentRepositoryPort, "belongsToDepartment">,
  options?: { onlyActiveDepartments?: boolean },
): Promise<string[]> {
  const memberDeptIds = buildAllowedDepartmentSet(agent);
  const departments = await departmentRepo.list();
  const activeDeptIds = new Set(
    departments.filter((d) => !options?.onlyActiveDepartments || d.active).map((d) => d.id),
  );

  for (const dept of departments) {
    if (options?.onlyActiveDepartments && !dept.active) continue;
    if (!memberDeptIds.has(dept.id)) {
      const belongs = await agentRepo.belongsToDepartment(agent.id, dept.id);
      if (belongs) {
        memberDeptIds.add(dept.id);
      }
    }
  }

  const validMemberIds = [...memberDeptIds].filter((id) =>
    options?.onlyActiveDepartments ? activeDeptIds.has(id) : true,
  );

  if (agent.activeDepartmentIds !== undefined) {
    const activeSet = new Set(agent.activeDepartmentIds);
    return validMemberIds.filter((id) => activeSet.has(id));
  }

  return validMemberIds;
}
