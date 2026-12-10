import { describe, expect, it } from "vitest";
import { EscalationService } from "../../src/core/modules/escalation/application/services/escalation.service";
import { humanizeAuditEvent } from "../../src/core/modules/audit/application/services/audit-humanizer.service";
import { AutoAssignAgentService } from "../../src/core/modules/escalation/application/services/auto-assign-agent.service";
import { CaseSummaryBuilderService } from "../../src/core/modules/escalation/application/services/case-summary-builder.service";
import { RealtimeBroadcaster } from "../../src/core/modules/realtime/application/realtime-broadcaster";
import { CaseRepositoryFake, WorkflowExecutionRepositoryFake } from "../cases/fakes";
import { AgentRepositoryFake, AuditRepositoryFake } from "../support/agent-audit.fakes";
import { ConversationRepositoryFake, DepartmentRepositoryFake, MessageRepositoryFake } from "../support/fakes";
import { EscalationRepositoryFake } from "../../src/core/modules/escalation/infrastructure/postgres/escalation.repository.pg";
import { silentLogger } from "../support/silent-logger";

function buildStack(maxActiveCasesPerAgent = 6) {
  const caseRepo = new CaseRepositoryFake();
  const escalationRepo = new EscalationRepositoryFake();
  const workflowExecutionRepo = new WorkflowExecutionRepositoryFake();
  const conversationRepo = new ConversationRepositoryFake();
  const departmentRepo = new DepartmentRepositoryFake();
  const messageRepo = new MessageRepositoryFake();
  const agentRepo = new AgentRepositoryFake();
  const auditRepo = new AuditRepositoryFake();
  const broadcaster = new RealtimeBroadcaster();
  const autoAssign = new AutoAssignAgentService({ agentRepo, caseRepo, maxActiveCasesPerAgent });

  const escalationService = new EscalationService({
    caseRepo,
    escalationRepo,
    workflowExecutionRepo,
    conversationRepo,
    departmentRepo,
    summaryBuilder: new CaseSummaryBuilderService(),
    logger: silentLogger,
    broadcaster,
    autoAssign,
    auditRepo,
    messageRepo,
  });

  return {
    caseRepo,
    escalationRepo,
    conversationRepo,
    departmentRepo,
    messageRepo,
    agentRepo,
    auditRepo,
    broadcaster,
    escalationService,
  };
}

describe("Auto-asignacion al escalar (docs/spec/06_BACKEND_GAPS.md §2)", () => {
  it("asigna automaticamente el caso al agente disponible del departamento y pasa a HUMAN_ACTIVE", async () => {
    const { caseRepo, conversationRepo, departmentRepo, messageRepo, agentRepo, auditRepo, broadcaster, escalationService } = buildStack();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const agent = agentRepo.seed({
      name: "Ana",
      email: "ana@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      autoAssignEnabled: true,
    });
    const conversation = conversationRepo.createOpen({
      waPhone: "593991112233",
      waProfileName: "Carlos Perez",
    });
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const received: unknown[] = [];
    broadcaster.subscribe({ userId: agent.id, departmentIds: new Set([support.id]), role: "agent", send: (e) => received.push(e) });

    const { case: escalated, escalation } = await escalationService.escalateExistingCase({
      caseId: created.id,
      reason: "REQUEST_HUMAN",
      correlationId: "corr-1",
    });

    expect(escalated.status).toBe("HUMAN_ACTIVE");
    expect(escalated.assignedAgentId).toBe(agent.id);
    expect(escalation.status).toBe("ASSIGNED");
    expect(escalation.assignedAgentId).toBe(agent.id);

    expect(auditRepo.events).toContainEqual(
      expect.objectContaining({ action: "CASE_AUTO_ASSIGNED", resourceId: created.id, actorId: null }),
    );
    expect(received).toContainEqual(
      expect.objectContaining({
        type: "HUMAN_ASSIGNED",
        caseId: created.id,
        agentUserId: agent.id,
        conversationId: conversation.id,
        customerName: "Carlos Perez",
        customerPhone: "593991112233",
      }),
    );

    const sysMessages = messageRepo.messages.filter((m) => m.conversationId === conversation.id && m.author === "system");
    expect(sysMessages).toHaveLength(1);
    expect(sysMessages[0]?.body).toContain("Caso asignado automáticamente a Ana");
  });

  it("deja el caso ESCALATED y sin asignar si no hay agentes disponibles en el departamento", async () => {
    const { departmentRepo, caseRepo, messageRepo, agentRepo, auditRepo, escalationService } = buildStack();
    const billing = departmentRepo.seed({ slug: "billing", name: "Facturacion" });
    agentRepo.seed({
      name: "Luis",
      email: "luis@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      autoAssignEnabled: false,
    });
    const { case: created } = await caseRepo.create({
      conversationId: "conv-2",
      workflowType: "BILLING_BALANCE",
      departmentId: billing.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const { case: escalated, escalation } = await escalationService.escalateExistingCase({
      caseId: created.id,
      reason: "REQUEST_HUMAN",
      correlationId: "corr-2",
    });

    expect(escalated.status).toBe("ESCALATED");
    expect(escalated.assignedAgentId).toBeNull();
    expect(escalation.status).toBe("PENDING");

    const sysMessages = messageRepo.messages.filter((m) => m.conversationId === "conv-2" && m.author === "system");
    expect(sysMessages).toHaveLength(1);
    expect(sysMessages[0]?.body).toContain("Caso derivado a la cola del área Facturacion (pendiente de asignación)");
    expect(sysMessages[0]?.body).toContain("Motivo: REQUEST_HUMAN");

    const skippedAudit = auditRepo.events.find((e) => e.action === "CASE_AUTO_ASSIGN_SKIPPED");
    expect(skippedAudit).toBeDefined();
    expect(skippedAudit?.metadata).toMatchObject({
      departmentId: billing.id,
      summaryText: "Luis: turno/auto-asignación apagada",
    });

    const humanized = humanizeAuditEvent(
      {
        id: "audit-1",
        action: "CASE_AUTO_ASSIGN_SKIPPED",
        category: "operational",
        resourceType: "case",
        resourceId: created.id,
        actorType: "system",
        actorId: null,
        actorName: null,
        departmentId: billing.id,
        metadata: (skippedAudit?.metadata ?? {}) as Record<string, unknown>,
        beforeState: null,
        afterState: null,
        ipAddress: null,
        userAgent: null,
        correlationId: null,
        occurredAt: new Date(),
      },
      { agents: {}, departments: { [billing.id]: { name: "Facturacion" } }, cases: {}, conversations: {} },
    );
    expect(humanized.summary).toContain("Luis: turno/auto-asignación apagada");
    expect(humanized.details).toContainEqual({ label: "Luis", value: "turno/auto-asignación apagada" });
  });

  it("nunca auto-asigna el pool de triage (departmentId null)", async () => {
    const { escalationService, agentRepo, departmentRepo, messageRepo } = buildStack();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    agentRepo.seed({ name: "Ana", email: "ana@isp.local", role: "agent", primaryDepartmentId: support.id });

    const { case: triaged, escalation } = await escalationService.sendToTriage({
      conversationId: "conv-3",
      reason: "UNSUPPORTED:UNKNOWN",
      correlationId: "corr-3",
    });

    expect(triaged.departmentId).toBeNull();
    expect(triaged.assignedAgentId).toBeNull();
    expect(escalation.status).toBe("PENDING");

    const sysMessages = messageRepo.messages.filter((m) => m.conversationId === "conv-3" && m.author === "system");
    expect(sysMessages).toHaveLength(1);
    expect(sysMessages[0]?.body).toContain("Caso enviado al pool de triage (pendiente de clasificación)");
  });

  it("balancea equitativamente al agente con menor carga activa (least-connections)", async () => {
    const { caseRepo, departmentRepo, agentRepo, escalationService } = buildStack();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const ana = agentRepo.seed({
      name: "Ana",
      email: "ana@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      autoAssignEnabled: true,
    });
    const beto = agentRepo.seed({
      name: "Beto",
      email: "beto@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      autoAssignEnabled: true,
    });

    // Ana ya tiene 1 caso activo
    const { case: existing } = await caseRepo.create({
      conversationId: "conv-prev",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: existing.id,
      expectedCaseVersion: existing.version,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: existing.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.setAssignedAgent(existing.id, ana.id);

    const { case: created } = await caseRepo.create({
      conversationId: "conv-4",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const { case: escalated } = await escalationService.escalateExistingCase({
      caseId: created.id,
      reason: "REQUEST_HUMAN",
      correlationId: "corr-4",
    });

    // Debe balancear a Beto que tiene 0 casos activos
    expect(escalated.assignedAgentId).toBe(beto.id);
    expect(escalated.status).toBe("HUMAN_ACTIVE");
  });

  it("enruta casos sin clasificar (sendToTriage) al departamento General cuando existe y permite auto-asignación", async () => {
    const { escalationService, agentRepo, departmentRepo } = buildStack();
    const general = departmentRepo.seed({ slug: "general", name: "General" });
    const carlos = agentRepo.seed({
      name: "Carlos",
      email: "carlos@isp.local",
      role: "agent",
      primaryDepartmentId: general.id,
      autoAssignEnabled: true,
    });

    const { case: routedCase, escalation } = await escalationService.sendToTriage({
      conversationId: "conv-general-fallback",
      reason: "MAX_CLARIFY_ATTEMPTS_EXCEEDED",
      correlationId: "corr-general-fallback",
    });

    expect(routedCase.departmentId).toBe(general.id);
    expect(routedCase.workflowType).toBe("GENERAL_INQUIRY");
    expect(routedCase.assignedAgentId).toBe(carlos.id);
    expect(routedCase.status).toBe("HUMAN_ACTIVE");
    expect(escalation.departmentId).toBe(general.id);
    expect(escalation.assignedAgentId).toBe(carlos.id);
    expect(escalation.status).toBe("ASSIGNED");
  });

  it("sendToTriage reutiliza un caso HUMAN_ACTIVE existente sin duplicar casos ni quitar el agente asignado", async () => {
    const { caseRepo, conversationRepo, departmentRepo, agentRepo, escalationService } = buildStack();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const jessica = agentRepo.seed({
      name: "Jessica Chicaiza",
      email: "jessica@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      autoAssignEnabled: true,
    });
    const conversation = conversationRepo.createOpen();
    const { case: existingCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: support.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: existingCase.id,
      expectedCaseVersion: existingCase.version,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: existingCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.setAssignedAgent(existingCase.id, jessica.id);
    await conversationRepo.setActiveCaseId(conversation.id, existingCase.id);

    const { case: resultCase, escalation } = await escalationService.sendToTriage({
      conversationId: conversation.id,
      reason: "EXTERNAL_SERVICE_ERROR",
      correlationId: "corr-reuse-human",
    });

    const allCases = await caseRepo.listByConversation(conversation.id);
    expect(allCases).toHaveLength(1);
    expect(resultCase.id).toBe(existingCase.id);
    expect(resultCase.assignedAgentId).toBe(jessica.id);
    expect(escalation.assignedAgentId).toBe(jessica.id);
    expect(escalation.status).toBe("ASSIGNED");

    const updatedConv = await conversationRepo.findById(conversation.id);
    expect(updatedConv?.activeCaseId).toBe(existingCase.id);
  });

  it("sendToTriage reutiliza un caso ACTIVE existente en vez de crear un segundo caso ESCALATED", async () => {
    const { caseRepo, conversationRepo, departmentRepo, escalationService } = buildStack();
    const billing = departmentRepo.seed({ slug: "billing", name: "Facturación" });
    const conversation = conversationRepo.createOpen();
    const { case: existingActive } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billing.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: existingActive.id,
      expectedCaseVersion: existingActive.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: existingActive.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, existingActive.id);

    const { case: escalatedCase } = await escalationService.sendToTriage({
      conversationId: conversation.id,
      reason: "MAX_CLARIFY_ATTEMPTS_EXCEEDED",
      correlationId: "corr-reuse-active",
    });

    const allCases = await caseRepo.listByConversation(conversation.id);
    expect(allCases).toHaveLength(1);
    expect(escalatedCase.id).toBe(existingActive.id);
    expect(escalatedCase.status).toBe("ESCALATED");
  });
});
