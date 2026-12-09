import { describe, expect, it } from "vitest";
import { UpdateAgentAvailabilityUseCase } from "../../../src/core/modules/auth/application/use-cases/update-agent-availability.use-case";
import { AutoAssignAgentService } from "../../../src/core/modules/escalation/application/services/auto-assign-agent.service";
import { AgentRepositoryFake, AuditRepositoryFake } from "../../support/agent-audit.fakes";
import { CaseRepositoryFake } from "../../cases/fakes";
import { DepartmentRepositoryFake } from "../../support/fakes";
import { silentLogger } from "../../support/silent-logger";

describe("UpdateAgentAvailabilityUseCase & Auto-Assign Load Balancer", () => {
  it("permite a un agente cambiar su disponibilidad (autoAssignEnabled) y registra audit_event de turno (ON/OFF)", async () => {
    const agentRepo = new AgentRepositoryFake();
    const auditRepo = new AuditRepositoryFake();
    const useCase = new UpdateAgentAvailabilityUseCase({ agentRepo, auditRepo, logger: silentLogger });

    const agent = agentRepo.seed({
      name: "Carlos",
      email: "carlos@isp.local",
      autoAssignEnabled: true,
    });

    // Desactivar turno (switch OFF)
    const updatedOff = await useCase.execute({
      agentId: agent.id,
      autoAssignEnabled: false,
    });

    expect(updatedOff.autoAssignEnabled).toBe(false);
    expect(auditRepo.events).toContainEqual(
      expect.objectContaining({
        action: "AGENT_SHIFT_ENDED",
        resourceId: agent.id,
        actorId: agent.id,
        metadata: expect.objectContaining({ switch: "OFF", shiftStatus: "CLOSED" }),
      }),
    );

    // Activar turno (switch ON)
    const updatedOn = await useCase.execute({
      agentId: agent.id,
      autoAssignEnabled: true,
    });

    expect(updatedOn.autoAssignEnabled).toBe(true);
    expect(auditRepo.events).toContainEqual(
      expect.objectContaining({
        action: "AGENT_SHIFT_STARTED",
        resourceId: agent.id,
        actorId: agent.id,
        metadata: expect.objectContaining({ switch: "ON", shiftStatus: "OPEN" }),
      }),
    );
  });

  it("al desconectarse (autoAssignEnabled=false), el balanceador omite a ese agente", async () => {
    const agentRepo = new AgentRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const departmentRepo = new DepartmentRepositoryFake();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });

    const agentA = agentRepo.seed({
      name: "Agente Disponible",
      email: "a@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      autoAssignEnabled: true,
    });
    const agentB = agentRepo.seed({
      name: "Agente Desconectado",
      email: "b@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      autoAssignEnabled: false, // desconectado
    });

    const balancer = new AutoAssignAgentService({
      agentRepo,
      caseRepo,
      maxActiveCasesPerAgent: 5,
    });

    const picked = await balancer.pickAgentForDepartment(support.id);
    expect(picked?.id).toBe(agentA.id);

    // Ahora agente A se desconecta también
    const useCase = new UpdateAgentAvailabilityUseCase({ agentRepo, logger: silentLogger });
    await useCase.execute({ agentId: agentA.id, autoAssignEnabled: false });

    const pickedWhenAllDisconnected = await balancer.pickAgentForDepartment(support.id);
    expect(pickedWhenAllDisconnected).toBeNull();
  });

  it("permite a un agente suplente activar/desactivar colas de atencion especificas", async () => {
    const agentRepo = new AgentRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const departmentRepo = new DepartmentRepositoryFake();

    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const sales = departmentRepo.seed({ slug: "sales", name: "Ventas" });

    // Agente cuyo departamento principal es Soporte, pero es suplente en Ventas
    const substituteAgent = agentRepo.seed({
      name: "Agente Suplente",
      email: "suplente@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      departmentIds: [sales.id],
      autoAssignEnabled: true,
      activeDepartmentIds: [support.id], // Solo atiende Soporte hoy
    });

    const balancer = new AutoAssignAgentService({
      agentRepo,
      caseRepo,
    });

    // En Ventas NO debe ser elegido porque no tiene activa la cola de Ventas
    const pickedSalesBefore = await balancer.pickAgentForDepartment(sales.id);
    expect(pickedSalesBefore).toBeNull();

    // En Soporte SI es elegido porque tiene activa la cola de Soporte
    const pickedSupport = await balancer.pickAgentForDepartment(support.id);
    expect(pickedSupport?.id).toBe(substituteAgent.id);

    // Ahora activa su turno de suplente en Ventas
    const useCase = new UpdateAgentAvailabilityUseCase({ agentRepo, logger: silentLogger });
    await useCase.execute({
      agentId: substituteAgent.id,
      activeDepartmentIds: [support.id, sales.id],
    });

    // Ahora SI entra al balanceador de Ventas
    const pickedSalesAfter = await balancer.pickAgentForDepartment(sales.id);
    expect(pickedSalesAfter?.id).toBe(substituteAgent.id);
  });

  it("sanea activeDepartmentIds huerfanos al cambiar disponibilidad aunque no se reenvie la lista", async () => {
    const agentRepo = new AgentRepositoryFake();
    const departmentRepo = new DepartmentRepositoryFake();
    const sales = departmentRepo.seed({ slug: "sales", name: "Ventas" });
    const billing = departmentRepo.seed({ slug: "billing", name: "Facturación" });

    const maria = agentRepo.seed({
      name: "Maria Sanchez",
      email: "maria@isp.local",
      role: "manager",
      primaryDepartmentId: sales.id,
      departmentIds: [sales.id],
      activeDepartmentIds: [sales.id, billing.id],
      autoAssignEnabled: false,
    });

    const useCase = new UpdateAgentAvailabilityUseCase({ agentRepo, logger: silentLogger });
    const updated = await useCase.execute({
      agentId: maria.id,
      autoAssignEnabled: true,
    });

    expect(updated.activeDepartmentIds).toEqual([sales.id]);
  });
});
