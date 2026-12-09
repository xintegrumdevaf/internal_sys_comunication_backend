import { describe, expect, it } from "vitest";
import { AutoAssignAgentService } from "../../../src/core/modules/escalation/application/services/auto-assign-agent.service";
import { CaseRepositoryFake } from "../../cases/fakes";
import { AgentRepositoryFake } from "../../support/agent-audit.fakes";

function build(
  maxActiveCasesPerAgent = 6,
  broadcaster?: { isUserConnected: (userId: string) => boolean },
) {
  const agentRepo = new AgentRepositoryFake();
  const caseRepo = new CaseRepositoryFake();
  const service = new AutoAssignAgentService({ agentRepo, caseRepo, broadcaster, maxActiveCasesPerAgent });
  return { agentRepo, caseRepo, service };
}

async function seedHumanActiveCase(caseRepo: CaseRepositoryFake, agentId: string, departmentId: string) {
  const { case: created } = await caseRepo.create({
    conversationId: "conv-x",
    workflowType: "SUPPORT_INTERNET",
    departmentId,
    context: { workflowType: "SUPPORT_INTERNET", data: {} },
    initialState: "VALIDATE_CLIENT",
    expiresAt: null,
  });
  await caseRepo.applyTransition({
    caseId: created.id,
    expectedCaseVersion: created.version,
    expectedWorkflowVersion: 1,
    status: "HUMAN_ACTIVE",
    context: created.context,
    currentState: "VALIDATE_CLIENT",
    expiresAt: null,
  });
  await caseRepo.setAssignedAgent(created.id, agentId);
}

describe("AutoAssignAgentService (docs/spec/06_BACKEND_GAPS.md §2)", () => {
  it("elige al agente con menor carga activa del departamento", async () => {
    const { agentRepo, caseRepo, service } = build();
    const busy = agentRepo.seed({
      name: "Busy",
      email: "busy@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });
    const free = agentRepo.seed({
      name: "Free",
      email: "free@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });
    await seedHumanActiveCase(caseRepo, busy.id, "dept-1");
    await seedHumanActiveCase(caseRepo, busy.id, "dept-1");

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(free.id);
  });

  it("desempata por nombre cuando la carga es igual", async () => {
    const { agentRepo, service } = build();
    agentRepo.seed({
      name: "Zulema",
      email: "z@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });
    const ana = agentRepo.seed({
      name: "Ana",
      email: "a@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(ana.id);
  });

  it("excluye agentes inactivos y con roles admin/manager fuera del pool operativo por defecto", async () => {
    const { agentRepo, service } = build();
    agentRepo.seed({
      name: "Inactivo",
      email: "i@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: false,
      autoAssignEnabled: true,
    });
    agentRepo.seed({
      name: "AdminX",
      email: "adm@isp.local",
      role: "admin",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });
    const manager = agentRepo.seed({
      name: "Manager",
      email: "m@isp.local",
      role: "manager",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(manager.id); // manager si es elegible, admin no
  });

  it("asigna al agente con menor carga activa garantizando balanceo equitativo aun con carga existente", async () => {
    const { agentRepo, caseRepo, service } = build();
    const ana = agentRepo.seed({
      name: "Ana",
      email: "ana@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });
    const beto = agentRepo.seed({
      name: "Beto",
      email: "beto@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });
    await seedHumanActiveCase(caseRepo, ana.id, "dept-1");
    await seedHumanActiveCase(caseRepo, ana.id, "dept-1");
    await seedHumanActiveCase(caseRepo, beto.id, "dept-1");

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(beto.id);
  });

  it("incluye agentes con membership explicita aunque su primaryDepartmentId sea otro", async () => {
    const { agentRepo, service } = build();
    const member = agentRepo.seed({
      name: "Ana",
      email: "ana@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-2",
      autoAssignEnabled: true,
    });
    await agentRepo.addMembership(member.id, "dept-1");

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(member.id);
  });

  it("ignora agentes active del departamento con autoAssignEnabled=false", async () => {
    const { agentRepo, service } = build();
    agentRepo.seed({
      name: "Sin OptIn",
      email: "no@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: false,
    });
    const optedIn = agentRepo.seed({
      name: "Con OptIn",
      email: "yes@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      autoAssignEnabled: true,
    });

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(optedIn.id);
  });

  it("devuelve null si solo hay agentes active sin autoAssignEnabled", async () => {
    const { agentRepo, service } = build();
    agentRepo.seed({
      name: "Ana",
      email: "ana@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: false,
    });

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen).toBeNull();
  });

  it("devuelve null si no hay ningun agente elegible en el departamento", async () => {
    const { service } = build();
    const chosen = await service.pickAgentForDepartment("dept-vacio");
    expect(chosen).toBeNull();
  });

  it("excluye a agentes con autoAssignEnabled=true pero desconectados en tiempo real (broadcaster.isUserConnected=false)", async () => {
    const connectedUsers = new Set<string>();
    const broadcaster = {
      isUserConnected: (userId: string) => connectedUsers.has(userId),
    };
    const { agentRepo, service } = build(6, broadcaster);

    const offlineAgent = agentRepo.seed({
      name: "Offline",
      email: "offline@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: true,
    });

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen).toBeNull();

    // Cuando se conecta a SSE, ya puede recibir casos
    connectedUsers.add(offlineAgent.id);
    const chosenAfterConnect = await service.pickAgentForDepartment("dept-1");
    expect(chosenAfterConnect?.id).toBe(offlineAgent.id);
  });

  it("asigna al agente conectado si otro agente elegible está desconectado", async () => {
    const connectedUsers = new Set<string>();
    const broadcaster = {
      isUserConnected: (userId: string) => connectedUsers.has(userId),
    };
    const { agentRepo, service } = build(6, broadcaster);

    const offlineAgent = agentRepo.seed({
      name: "Agente Desconectado",
      email: "offline@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: true,
    });
    const onlineAgent = agentRepo.seed({
      name: "Agente Conectado",
      email: "online@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: true,
    });

    // Solo el agente online está conectado a SSE
    connectedUsers.add(onlineAgent.id);

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen?.id).toBe(onlineAgent.id);
  });

  it("devuelve null si todos los agentes elegibles con autoAssignEnabled están desconectados", async () => {
    const broadcaster = {
      isUserConnected: () => false,
    };
    const { agentRepo, service } = build(6, broadcaster);

    agentRepo.seed({
      name: "Agente 1",
      email: "a1@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: true,
    });
    agentRepo.seed({
      name: "Agente 2",
      email: "a2@isp.local",
      role: "agent",
      primaryDepartmentId: "dept-1",
      active: true,
      autoAssignEnabled: true,
    });

    const chosen = await service.pickAgentForDepartment("dept-1");
    expect(chosen).toBeNull();
  });

  it("excluye al agente si activeDepartmentIds conserva un departamento revocado al que ya no pertenece", async () => {
    const { agentRepo, service } = build();
    const maria = agentRepo.seed({
      name: "Maria Sanchez",
      email: "ventas@isp.local",
      role: "manager",
      primaryDepartmentId: "dept-sales",
      departmentIds: ["dept-sales"],
      activeDepartmentIds: ["dept-sales", "dept-billing"],
      autoAssignEnabled: true,
    });

    const pickedBilling = await service.pickAgentForDepartment("dept-billing");
    expect(pickedBilling).toBeNull();

    const pickedSales = await service.pickAgentForDepartment("dept-sales");
    expect(pickedSales?.id).toBe(maria.id);
  });
});
