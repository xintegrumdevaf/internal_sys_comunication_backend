import { describe, expect, it } from "vitest";
import { AiWaitingRescueService } from "../../../src/core/modules/cases/application/services/ai-waiting-rescue.service";
import { DepartmentResolverService } from "../../../src/core/modules/cases/application/services/department-resolver.service";
import { AutoAssignAgentService } from "../../../src/core/modules/escalation/application/services/auto-assign-agent.service";
import { CaseSummaryBuilderService } from "../../../src/core/modules/escalation/application/services/case-summary-builder.service";
import { EscalationService } from "../../../src/core/modules/escalation/application/services/escalation.service";
import { RealtimeBroadcaster } from "../../../src/core/modules/realtime/application/realtime-broadcaster";
import { EscalationRepositoryFake } from "../../../src/core/modules/escalation/infrastructure/postgres/escalation.repository.pg";
import { AgentRepositoryFake, AuditRepositoryFake } from "../../support/agent-audit.fakes";
import {
  ConversationRepositoryFake,
  DepartmentRepositoryFake,
  MessageRepositoryFake,
} from "../../support/fakes";
import { silentLogger } from "../../support/silent-logger";
import { CaseRepositoryFake, WorkflowExecutionRepositoryFake } from "../fakes";

function buildHarness() {
  const caseRepo = new CaseRepositoryFake();
  const conversationRepo = new ConversationRepositoryFake();
  const escalationRepo = new EscalationRepositoryFake();
  const executionRepo = new WorkflowExecutionRepositoryFake();
  const departmentRepo = new DepartmentRepositoryFake();
  const agentRepo = new AgentRepositoryFake();
  const auditRepo = new AuditRepositoryFake();
  const messageRepo = new MessageRepositoryFake();
  const broadcaster = new RealtimeBroadcaster();

  const autoAssign = new AutoAssignAgentService({ agentRepo, caseRepo });
  const escalationService = new EscalationService({
    caseRepo,
    escalationRepo,
    workflowExecutionRepo: executionRepo,
    conversationRepo,
    departmentRepo,
    summaryBuilder: new CaseSummaryBuilderService(),
    logger: silentLogger,
    broadcaster,
    autoAssign,
    auditRepo,
  });
  const departmentResolver = new DepartmentResolverService(departmentRepo);

  const service = new AiWaitingRescueService({
    caseRepo,
    conversationRepo,
    escalationService,
    departmentResolver,
    departmentRepo,
    agentRepo,
    auditRepo,
    messageRepo,
    broadcaster,
    logger: silentLogger,
  });

  return {
    caseRepo,
    conversationRepo,
    escalationRepo,
    departmentRepo,
    agentRepo,
    auditRepo,
    messageRepo,
    service,
  };
}

describe("AiWaitingRescueService", () => {
  it("rescata caso WAITING_USER > 45 min, lo escala a su departamento, lo auto-asigna y registra nota interna sin escribir al cliente", async () => {
    const { caseRepo, conversationRepo, departmentRepo, agentRepo, messageRepo, service } =
      buildHarness();

    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });
    const agent = agentRepo.seed({
      name: "Gabriela Mangia",
      email: "gabriela@isp.local",
      role: "agent",
      primaryDepartmentId: billingDept.id,
      autoAssignEnabled: true,
    });

    const conv = conversationRepo.createOpen({ status: "open" });
    const { case: created } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    const transitioned = await caseRepo.applyTransition({
      caseId: created.id,
      expectedCaseVersion: created.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: created.context,
      currentState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    // Simular 50 minutos sin actividad
    transitioned.case.lastActivityAt = new Date(Date.now() - 50 * 60_000);

    const rescued = await service.rescueStaleCases(new Date());
    expect(rescued).toBe(1);

    const updated = await caseRepo.findById(created.id);
    expect(updated?.case.status).toBe("HUMAN_ACTIVE");
    expect(updated?.case.assignedAgentId).toBe(agent.id);

    const auto = await caseRepo.getAutomationState(created.id);
    expect(auto?.enabled).toBe(false);
    expect(auto?.disabledReason).toBe("AI_WAITING_TIMEOUT");

    const messages = await messageRepo.listByConversation(conv.id);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.author).toBe("system");
    expect(messages[0]!.body).toContain("Facturación");
  });

  it("rescata caso atascado en ACTIVE > 5 min y lo deja en cola ESCALATED si no hay asesores en turno", async () => {
    const { caseRepo, conversationRepo, departmentRepo, agentRepo, service } = buildHarness();

    const supportDept = departmentRepo.seed({ slug: "soporte", name: "Soporte Técnico" });
    // Asesor desconectado (autoAssignEnabled: false)
    agentRepo.seed({
      name: "Erick",
      email: "erick@isp.local",
      role: "agent",
      primaryDepartmentId: supportDept.id,
      autoAssignEnabled: false,
    });

    const conv = conversationRepo.createOpen({ status: "open" });
    const { case: created } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const transitioned = await caseRepo.applyTransition({
      caseId: created.id,
      expectedCaseVersion: created.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: created.context,
      currentState: "DIAGNOSTIC",
      expiresAt: null,
    });
    transitioned.case.lastActivityAt = new Date(Date.now() - 8 * 60_000);

    const rescued = await service.rescueStaleCases(new Date());
    expect(rescued).toBe(1);

    const updated = await caseRepo.findById(created.id);
    expect(updated?.case.status).toBe("ESCALATED");
    expect(updated?.case.departmentId).toBe(supportDept.id);
    expect(updated?.case.assignedAgentId).toBeNull();

    const auto = await caseRepo.getAutomationState(created.id);
    expect(auto?.disabledReason).toBe("AI_STUCK_TIMEOUT");
  });

  it("no toca casos WAITING_USER recientes (< 15 min) ni conversaciones ya cerradas", async () => {
    const { caseRepo, conversationRepo, departmentRepo, service } = buildHarness();
    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });

    // Caso reciente (8 min)
    const convRecent = conversationRepo.createOpen({ status: "open" });
    const { case: recent } = await caseRepo.create({
      conversationId: convRecent.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    const tRecent = await caseRepo.applyTransition({
      caseId: recent.id,
      expectedCaseVersion: recent.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: recent.context,
      currentState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    tRecent.case.lastActivityAt = new Date(Date.now() - 8 * 60_000);

    // Caso viejo pero en conversación cerrada
    const convClosed = conversationRepo.createOpen({ status: "closed" });
    const { case: closedCase } = await caseRepo.create({
      conversationId: convClosed.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    const tClosed = await caseRepo.applyTransition({
      caseId: closedCase.id,
      expectedCaseVersion: closedCase.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: closedCase.context,
      currentState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    tClosed.case.lastActivityAt = new Date(Date.now() - 120 * 60_000);

    const rescued = await service.rescueStaleCases(new Date());
    expect(rescued).toBe(0);
    expect((await caseRepo.findById(recent.id))?.case.status).toBe("WAITING_USER");
    expect((await caseRepo.findById(closedCase.id))?.case.status).toBe("WAITING_USER");
  });

  it("respeta aiWaitingRescueMinutes configurado en el departamento (menor y mayor al global) y registra auditoría legible", async () => {
    const { caseRepo, conversationRepo, departmentRepo, agentRepo, auditRepo, messageRepo, service } =
      buildHarness();

    const fastDept = departmentRepo.seed({
      slug: "soporte-fast",
      name: "Soporte Técnico",
      aiWaitingRescueMinutes: 10,
    });
    const slowDept = departmentRepo.seed({
      slug: "ventas-slow",
      name: "Ventas",
      aiWaitingRescueMinutes: 60,
    });
    const agent = agentRepo.seed({
      name: "Jessica Chicaiza",
      email: "jessica@isp.local",
      role: "agent",
      primaryDepartmentId: fastDept.id,
      autoAssignEnabled: true,
    });

    // Caso en Soporte (umbral 10 min) con 12 min en espera -> debe rescatarse
    const convFast = conversationRepo.createOpen({ status: "open" });
    const { case: fastCase } = await caseRepo.create({
      conversationId: convFast.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: fastDept.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "WAITING_USER_ID",
      expiresAt: null,
    });
    const tFast = await caseRepo.applyTransition({
      caseId: fastCase.id,
      expectedCaseVersion: fastCase.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: fastCase.context,
      currentState: "WAITING_USER_ID",
      expiresAt: null,
    });
    tFast.case.lastActivityAt = new Date(Date.now() - 12 * 60_000);

    // Caso en Ventas (umbral 60 min) con 50 min en espera -> NO debe rescatarse aunque supere el global de 45 min
    const convSlow = conversationRepo.createOpen({ status: "open" });
    const { case: slowCase } = await caseRepo.create({
      conversationId: convSlow.id,
      workflowType: "SALES",
      departmentId: slowDept.id,
      context: { workflowType: "SALES", data: {} },
      initialState: "WAITING_USER_INFO",
      expiresAt: null,
    });
    const tSlow = await caseRepo.applyTransition({
      caseId: slowCase.id,
      expectedCaseVersion: slowCase.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: slowCase.context,
      currentState: "WAITING_USER_INFO",
      expiresAt: null,
    });
    tSlow.case.lastActivityAt = new Date(Date.now() - 50 * 60_000);

    const rescued = await service.rescueStaleCases(new Date());
    expect(rescued).toBe(1);

    const updatedFast = await caseRepo.findById(fastCase.id);
    expect(updatedFast?.case.status).toBe("HUMAN_ACTIVE");
    expect(updatedFast?.case.assignedAgentId).toBe(agent.id);

    const updatedSlow = await caseRepo.findById(slowCase.id);
    expect(updatedSlow?.case.status).toBe("WAITING_USER");

    const fastMsgs = await messageRepo.listByConversation(convFast.id);
    expect(fastMsgs[0]?.body).toContain("límite configurado: 10 min");

    const auditEntry = auditRepo.events.find((e) => e.action === "CASE_AI_TIMEOUT_RESCUED");
    expect(auditEntry).toBeDefined();
    expect(auditEntry?.departmentId).toBe(fastDept.id);
    expect(auditEntry?.actorType).toBe("system");
    expect(auditEntry?.metadata?.thresholdMinutes).toBe(10);
    expect(auditEntry?.metadata?.thresholdSource).toBe("department");
    expect(auditEntry?.metadata?.assignedAgentName).toBe("Jessica Chicaiza");
    expect(String(auditEntry?.metadata?.summary)).toContain("límite del departamento Soporte Técnico: 10 min");
  });

  it("no entra en bucle infinito cuando un caso ya tiene una fila previa en escalation (caso reactivado a IA)", async () => {
    const { caseRepo, conversationRepo, escalationRepo, departmentRepo, messageRepo, service } =
      buildHarness();

    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });
    const conv = conversationRepo.createOpen({ status: "open" });
    const { case: created } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    // Simula que el caso ya tuvo una escalación previa antes de ser devuelto a la IA
    const previousEscalation = await escalationRepo.create({
      caseId: created.id,
      departmentId: billingDept.id,
      priority: "normal",
      reason: "REQUEST_HUMAN",
      summary: {
        problem: "Consulta de facturación",
        workflow: "BILLING_BALANCE",
        department: "Facturación",
        status: "ESCALATED",
        reason: "REQUEST_HUMAN",
        completedSteps: [],
        results: {},
        pendingAction: "Atención humana",
        timeline: [],
      },
      assignedAgentId: "agent-prev",
    });
    await escalationRepo.updateAssignment(previousEscalation.id, {
      assignedAgentId: "agent-prev",
      status: "ASSIGNED",
      departmentId: billingDept.id,
    });

    // Luego un agente reactivó la IA -> status ACTIVE, automation enabled = true, assignedAgentId = null
    const reactivated = await caseRepo.applyTransition({
      caseId: created.id,
      expectedCaseVersion: created.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: created.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.setAutomationEnabled(created.id, true, { reason: null });
    reactivated.case.lastActivityAt = new Date(Date.now() - 565 * 60_000);

    // Primera corrida: debe escalar de verdad, apagar IA y reabrir la fila de escalación
    const firstRun = await service.rescueStaleCases(new Date());
    expect(firstRun).toBe(1);

    const afterFirst = await caseRepo.findById(created.id);
    expect(afterFirst?.case.status).toBe("ESCALATED");
    const autoAfterFirst = await caseRepo.getAutomationState(created.id);
    expect(autoAfterFirst?.enabled).toBe(false);
    expect(autoAfterFirst?.disabledReason).toBe("AI_STUCK_TIMEOUT");

    const escAfterFirst = await escalationRepo.findByCaseId(created.id);
    expect(escAfterFirst?.status).toBe("PENDING");
    expect(escAfterFirst?.assignedAgentId).toBeNull();

    const msgsAfterFirst = await messageRepo.listByConversation(conv.id);
    expect(msgsAfterFirst).toHaveLength(1);

    // Segunda corrida 2 minutos después: NO debe volver a rescatar ni spamear mensajes
    const secondRun = await service.rescueStaleCases(new Date(Date.now() + 2 * 60_000));
    expect(secondRun).toBe(0);
    const msgsAfterSecond = await messageRepo.listByConversation(conv.id);
    expect(msgsAfterSecond).toHaveLength(1);
  });

  it("rescata conversaciones abiertas sin caso activo atascadas en CLARIFY y las enruta a Facturación si hubo contexto de pago/transferencia", async () => {
    const { caseRepo, conversationRepo, departmentRepo, agentRepo, messageRepo, service } =
      buildHarness();

    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });
    departmentRepo.seed({ slug: "general", name: "General" });
    const billingAgent = agentRepo.seed({
      name: "Alexandra Morquecho",
      email: "alexandra@isp.local",
      role: "agent",
      primaryDepartmentId: billingDept.id,
      autoAssignEnabled: true,
    });

    const now = new Date();
    const twentyMinAgo = new Date(now.getTime() - 20 * 60_000);
    const conv = conversationRepo.createOpen({
      status: "open",
      activeCaseId: null,
      lastActivityAt: twentyMinAgo,
    });

    messageRepo.seedText(
      conv.id,
      "Estimado/a cliente, debido a la falta de pago la orden de suspensión fue emitida.",
      {
        direction: "outbound",
        author: "agent",
        caption: "template:aviso_suspension",
        createdAt: new Date(now.getTime() - 120 * 60_000),
      },
    );
    messageRepo.seedText(conv.id, "Ya le envío la transferencia", {
      direction: "inbound",
      author: "customer",
      createdAt: new Date(now.getTime() - 21 * 60_000),
    });
    messageRepo.seedText(
      conv.id,
      "No logré comprender del todo tu solicitud. ¿Podrías indicarme si necesitas ayuda con soporte técnico de internet, pagos y facturación, o prefieres comunicarte con un asesor?",
      {
        direction: "outbound",
        author: "ai",
        caption: JSON.stringify({ action: "CLARIFY" }),
        createdAt: twentyMinAgo,
      },
    );

    const rescued = await service.rescueStaleCases(now);
    expect(rescued).toBe(1);

    const cases = await caseRepo.listByConversation(conv.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.departmentId).toBe(billingDept.id);
    expect(cases[0]!.workflowType).toBe("BILLING_BALANCE");
    expect(cases[0]!.status).toBe("HUMAN_ACTIVE");
    expect(cases[0]!.assignedAgentId).toBe(billingAgent.id);

    const auto = await caseRepo.getAutomationState(cases[0]!.id);
    expect(auto?.enabled).toBe(false);
    expect(auto?.disabledReason).toBe("AI_CLARIFY_TIMEOUT");

    const msgs = await messageRepo.listByConversation(conv.id);
    const sysMsg = msgs.find((m) => m.author === "system");
    expect(sysMsg?.body).toContain("Facturación");
    expect(sysMsg?.body).toContain("aclaración IA");

    // Una segunda corrida no debe duplicar ni volver a rescatar la conversación
    const secondRun = await service.rescueStaleCases(new Date(now.getTime() + 2 * 60_000));
    expect(secondRun).toBe(0);
    expect(await caseRepo.listByConversation(conv.id)).toHaveLength(1);
  });

  it("rescata conversaciones abiertas huérfanas en CLARIFY sin pista de área hacia General", async () => {
    const { caseRepo, conversationRepo, departmentRepo, messageRepo, service } = buildHarness();

    const generalDept = departmentRepo.seed({ slug: "general", name: "General" });
    const now = new Date();
    const twentyMinAgo = new Date(now.getTime() - 20 * 60_000);
    const conv = conversationRepo.createOpen({
      status: "open",
      activeCaseId: null,
      lastActivityAt: twentyMinAgo,
    });

    messageRepo.seedText(conv.id, "Hola buenas", {
      direction: "inbound",
      author: "customer",
      createdAt: new Date(now.getTime() - 21 * 60_000),
    });
    messageRepo.seedText(
      conv.id,
      "No logré comprender del todo tu solicitud. ¿Podrías indicarme si necesitas ayuda con soporte técnico de internet, pagos y facturación, o prefieres comunicarte con un asesor?",
      {
        direction: "outbound",
        author: "ai",
        caption: JSON.stringify({ action: "CLARIFY" }),
        createdAt: twentyMinAgo,
      },
    );

    const rescued = await service.rescueStaleCases(now);
    expect(rescued).toBe(1);

    const cases = await caseRepo.listByConversation(conv.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.departmentId).toBe(generalDept.id);
    expect(cases[0]!.status).toBe("ESCALATED");
  });
});
