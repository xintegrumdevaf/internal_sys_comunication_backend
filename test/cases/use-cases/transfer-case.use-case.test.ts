import { describe, expect, it } from "vitest";
import { TransferCaseUseCase } from "../../../src/core/modules/cases/application/use-cases/transfer-case.use-case";
import { ReplyAsHumanUseCase } from "../../../src/core/modules/conversations/application/use-cases/reply-as-human.use-case";
import { AutoAssignAgentService } from "../../../src/core/modules/escalation/application/services/auto-assign-agent.service";
import { RealtimeBroadcaster, type RealtimeEvent } from "../../../src/core/modules/realtime/application/realtime-broadcaster";
import { EscalationRepositoryFake } from "../../../src/core/modules/escalation/infrastructure/postgres/escalation.repository.pg";
import { CaseRepositoryFake } from "../fakes";
import { AgentRepositoryFake, AuditRepositoryFake } from "../../support/agent-audit.fakes";
import {
  ConversationRepositoryFake,
  DepartmentRepositoryFake,
  MessageRepositoryFake,
  WhatsAppSenderFake,
} from "../../support/fakes";
import { silentLogger } from "../../support/silent-logger";

function buildTestStack() {
  const caseRepo = new CaseRepositoryFake();
  const departmentRepo = new DepartmentRepositoryFake();
  const agentRepo = new AgentRepositoryFake();
  const auditRepo = new AuditRepositoryFake();
  const escalationRepo = new EscalationRepositoryFake();
  const messageRepo = new MessageRepositoryFake();
  const broadcaster = new RealtimeBroadcaster();

  const autoAssign = new AutoAssignAgentService({
    agentRepo,
    caseRepo,
  });

  const transferCase = new TransferCaseUseCase({
    caseRepo,
    departmentRepo,
    auditRepo,
    logger: silentLogger,
    autoAssign,
    escalationRepo,
    broadcaster,
    messageRepo,
    agentRepo,
  });

  const support = departmentRepo.seed({
    name: "Soporte Técnico",
    slug: "support",
    visibility: "shared",
    active: true,
  });

  const billing = departmentRepo.seed({
    name: "Facturación",
    slug: "billing",
    visibility: "shared",
    active: true,
  });

  return {
    caseRepo,
    departmentRepo,
    agentRepo,
    auditRepo,
    escalationRepo,
    messageRepo,
    broadcaster,
    autoAssign,
    transferCase,
    support,
    billing,
  };
}

describe("TransferCaseUseCase - Auto-asignación al transferir de área", () => {
  it("asigna automáticamente al agente disponible del nuevo departamento y pasa a HUMAN_ACTIVE", async () => {
    const { caseRepo, agentRepo, transferCase, support, billing, broadcaster } = buildTestStack();

    // Agente inicial en soporte
    const agentSupport = agentRepo.seed({
      name: "Jessica Chicaiza",
      email: "jessica@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      active: true,
      autoAssignEnabled: true,
    });

    // Agentes en Facturación: uno ocupado y uno libre
    const busyBilling = agentRepo.seed({
      name: "Agente Ocupado",
      email: "busy@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      autoAssignEnabled: true,
    });

    const freeBilling = agentRepo.seed({
      name: "Agente de Cartera",
      email: "cartera@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      autoAssignEnabled: true,
    });

    // Simular que busyBilling ya tiene 2 casos activos
    for (let i = 0; i < 2; i++) {
      const { case: c } = await caseRepo.create({
        conversationId: `conv-busy-${i}`,
        workflowType: "SUPPORT_INTERNET",
        departmentId: billing.id,
        context: { workflowType: "SUPPORT_INTERNET", data: {} },
        initialState: "VALIDATE_CLIENT",
        expiresAt: null,
      });
      await caseRepo.applyTransition({
        caseId: c.id,
        expectedCaseVersion: c.version,
        expectedWorkflowVersion: 1,
        status: "HUMAN_ACTIVE",
        context: c.context,
        currentState: "VALIDATE_CLIENT",
        expiresAt: null,
      });
      await caseRepo.setAssignedAgent(c.id, busyBilling.id);
    }

    // Crear el caso actual atendido por Jessica en soporte
    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-client-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: currentCase.id,
      expectedCaseVersion: currentCase.version,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: currentCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.setAssignedAgent(currentCase.id, agentSupport.id);

    const eventsReceived: RealtimeEvent[] = [];
    broadcaster.subscribe({
      userId: agentSupport.id,
      departmentIds: new Set([support.id, billing.id]),
      role: "agent",
      send: (e) => eventsReceived.push(e),
    });

    // Transferir a Facturación
    const transferred = await transferCase.execute({
      caseId: currentCase.id,
      toDepartmentId: billing.id,
      reason: "Cliente consulta sobre su factura pendiente",
      agentUserId: agentSupport.id,
    });

    // Debe pertenecer a Facturación
    expect(transferred.departmentId).toBe(billing.id);
    // Debe haber sido asignado automáticamente al agente de Facturación con menor carga
    expect(transferred.assignedAgentId).toBe(freeBilling.id);
    expect(transferred.status).toBe("HUMAN_ACTIVE");

    // Verificar en repositorio
    const persisted = await caseRepo.findById(currentCase.id);
    expect(persisted?.case.departmentId).toBe(billing.id);
    expect(persisted?.case.assignedAgentId).toBe(freeBilling.id);

    // Debe emitir evento realtime HUMAN_ASSIGNED
    const assignEvent = eventsReceived.find((e) => e.type === "HUMAN_ASSIGNED");
    expect(assignEvent).toBeDefined();
    if (assignEvent && assignEvent.type === "HUMAN_ASSIGNED") {
      expect(assignEvent.caseId).toBe(currentCase.id);
      expect(assignEvent.agentUserId).toBe(freeBilling.id);
    }
  });

  it("actualiza la escalación asociada con el nuevo departamento y agente asignado", async () => {
    const { caseRepo, agentRepo, escalationRepo, transferCase, support, billing } = buildTestStack();

    const billingAgent = agentRepo.seed({
      name: "Agente Facturación",
      email: "billing@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      autoAssignEnabled: true,
    });

    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-esc-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    // Crear escalación previa
    await escalationRepo.create({
      caseId: currentCase.id,
      departmentId: support.id,
      priority: "normal",
      reason: "REQUEST_HUMAN",
      summary: {
        problem: "Consulta",
        workflow: "SUPPORT_INTERNET",
        department: "support",
        status: "ESCALATED",
        reason: "REQUEST_HUMAN",
        completedSteps: [],
        results: {},
        pendingAction: "none",
        timeline: [],
        readableSummary: "Requiere atención",
      },
    });

    await transferCase.execute({
      caseId: currentCase.id,
      toDepartmentId: billing.id,
      reason: "Transferencia a facturación",
      agentUserId: "user-admin",
    });

    const escalation = await escalationRepo.findByCaseId(currentCase.id);
    expect(escalation?.departmentId).toBe(billing.id);
    expect(escalation?.assignedAgentId).toBe(billingAgent.id);
    expect(escalation?.status).toBe("ASSIGNED");
  });

  it("no asigna a agentes con autoAssignEnabled=false; deja el caso en cola (ESCALATED, assignedAgentId=null)", async () => {
    const { caseRepo, agentRepo, messageRepo, escalationRepo, transferCase, support, billing } = buildTestStack();

    // Agente en facturación pero con autoAssignEnabled: false (no disponible en turno)
    agentRepo.seed({
      name: "Sara Terán",
      email: "sara@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      autoAssignEnabled: false,
    });

    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-fallback-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const transferred = await transferCase.execute({
      caseId: currentCase.id,
      toDepartmentId: billing.id,
      reason: "Transferencia a facturación",
      agentUserId: "user-admin",
    });

    // No debe forzar asignación a Sara Terán si no tiene autoAssignEnabled activo
    expect(transferred.assignedAgentId).toBeNull();
    expect(transferred.status).toBe("ESCALATED");

    const messages = await messageRepo.listByConversation("conv-fallback-1");
    const systemMsg = messages.find((m) => m.author === "system");
    expect(systemMsg?.body).toContain("al área Facturación por Agente (en cola de espera)");
    expect(systemMsg?.body).not.toContain("Sara Terán");
  });

  it("queda sin asignar (null) de forma segura si el nuevo departamento no tiene ningún agente activo", async () => {
    const { caseRepo, transferCase, support, billing } = buildTestStack();

    // No creamos ningún agente en facturación
    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-empty-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const transferred = await transferCase.execute({
      caseId: currentCase.id,
      toDepartmentId: billing.id,
      reason: "Depto vacío",
      agentUserId: "user-admin",
    });

    expect(transferred.departmentId).toBe(billing.id);
    expect(transferred.assignedAgentId).toBeNull();
  });

  it("inserta un mensaje del sistema en la conversación como respaldo de la transferencia", async () => {
    const { caseRepo, agentRepo, messageRepo, transferCase, support, billing } = buildTestStack();

    const actor = agentRepo.seed({
      name: "Jessica Chicaiza",
      email: "jessica2@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      active: true,
    });

    const target = agentRepo.seed({
      name: "Carlos Pérez",
      email: "carlos@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
    });

    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-trace-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    await transferCase.execute({
      caseId: currentCase.id,
      toDepartmentId: billing.id,
      toAgentId: target.id,
      reason: "Verificación de pago",
      agentUserId: actor.id,
    });

    const messages = await messageRepo.listByConversation("conv-trace-1");
    const systemMsg = messages.find((m) => m.author === "system");
    expect(systemMsg).toBeDefined();
    expect(systemMsg?.body).toContain("Facturación");
    expect(systemMsg?.body).toContain("Carlos Pérez");
    expect(systemMsg?.body).toContain("Jessica Chicaiza");
    expect(systemMsg?.body).toContain("Verificación de pago");
  });

  it("permite transferir directamente a un agente específico (toAgentId)", async () => {
    const { caseRepo, agentRepo, transferCase, support, billing } = buildTestStack();

    const specificAgent = agentRepo.seed({
      name: "Agente Específico",
      email: "especifico@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      autoAssignEnabled: false,
    });

    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-specific-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const transferred = await transferCase.execute({
      caseId: currentCase.id,
      toAgentId: specificAgent.id,
      reason: "Transferencia directa a especialista",
      agentUserId: "user-admin",
    });

    expect(transferred.assignedAgentId).toBe(specificAgent.id);
    expect(transferred.departmentId).toBe(billing.id);
  });

  it("diferencia claramente el mensaje si se transfiere solo al área y el sistema auto-asigna por disponibilidad", async () => {
    const { caseRepo, agentRepo, messageRepo, transferCase, support, billing } = buildTestStack();

    const actor = agentRepo.seed({
      name: "Admin Global",
      email: "admin@isp.local",
      role: "admin",
      primaryDepartmentId: support.id,
      active: true,
    });

    const onlineAgent = agentRepo.seed({
      name: "Sara Terán",
      email: "sara@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      autoAssignEnabled: true,
    });

    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-auto-msg-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    await transferCase.execute({
      caseId: currentCase.id,
      toDepartmentId: billing.id,
      reason: "Requiere atención del área destino",
      agentUserId: actor.id,
    });

    const messages = await messageRepo.listByConversation("conv-auto-msg-1");
    const systemMsg = messages.find((m) => m.author === "system");
    expect(systemMsg).toBeDefined();
    expect(systemMsg?.body).toBe(
      "Caso transferido al área Facturación por Admin Global. Asignado automáticamente a Sara Terán. Motivo: Requiere atención del área destino",
    );
  });

  it("permite transferir directamente a un usuario del departamento aunque esté inactivo (active: false)", async () => {
    const { caseRepo, agentRepo, transferCase, support, billing } = buildTestStack();

    const inactiveAgent = agentRepo.seed({
      name: "Agente Inactivo",
      email: "inactivo@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: false,
    });

    const { case: currentCase } = await caseRepo.create({
      conversationId: "conv-inactive-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: billing.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const transferred = await transferCase.execute({
      caseId: currentCase.id,
      toAgentId: inactiveAgent.id,
      reason: "Transferencia a agente inactivo en mi departamento",
      agentUserId: "user-admin",
    });

    expect(transferred.assignedAgentId).toBe(inactiveAgent.id);
    expect(transferred.departmentId).toBe(billing.id);
  });

  it("cancela casos hermanos huérfanos no terminales y resuelve sus escalaciones pendientes al transferir", async () => {
    const { caseRepo, agentRepo, escalationRepo, transferCase, support, billing } = buildTestStack();

    const jessica = agentRepo.seed({
      name: "Jessica Chicaiza",
      email: "jessica-sibling@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      active: true,
      autoAssignEnabled: true,
    });

    const { case: primaryCase } = await caseRepo.create({
      conversationId: "conv-sibling-cleanup",
      workflowType: "BILLING_BALANCE",
      departmentId: billing.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: primaryCase.id,
      expectedCaseVersion: primaryCase.version,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: primaryCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    // Caso huérfano ESCALATED sin agente en la misma conversación
    const { case: orphanCase } = await caseRepo.create({
      conversationId: "conv-sibling-cleanup",
      workflowType: "GENERAL_INQUIRY",
      departmentId: billing.id,
      context: { workflowType: "GENERAL_INQUIRY", data: {} },
      initialState: "TRIAGE",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: orphanCase.id,
      expectedCaseVersion: orphanCase.version,
      expectedWorkflowVersion: 1,
      status: "ESCALATED",
      context: orphanCase.context,
      currentState: "TRIAGE",
      expiresAt: null,
    });
    await escalationRepo.create({
      caseId: orphanCase.id,
      departmentId: billing.id,
      priority: "normal",
      reason: "EXTERNAL_SERVICE_ERROR",
      summary: {
        problem: "Error previo",
        workflow: "GENERAL_INQUIRY",
        department: "billing",
        status: "ESCALATED",
        reason: "EXTERNAL_SERVICE_ERROR",
        completedSteps: [],
        results: {},
        pendingAction: "Atender",
        timeline: [],
      },
    });

    const transferred = await transferCase.execute({
      caseId: primaryCase.id,
      toDepartmentId: support.id,
      toAgentId: jessica.id,
      reason: "Requiere cambio de clave",
      agentUserId: "user-admin",
    });

    expect(transferred.id).toBe(primaryCase.id);
    expect(transferred.status).toBe("HUMAN_ACTIVE");
    expect(transferred.assignedAgentId).toBe(jessica.id);

    const orphanAfter = await caseRepo.findById(orphanCase.id);
    expect(orphanAfter?.case.status).toBe("CANCELLED");
    expect(orphanAfter?.case.assignedAgentId).toBeNull();

    const orphanEscAfter = await escalationRepo.findByCaseId(orphanCase.id);
    expect(orphanEscAfter?.status).toBe("RESOLVED");
  });

  it("reabre conversacion resuelta, limpia schedulingMetadata y permite responder de inmediato al agente receptor aunque este en pausa", async () => {
    const {
      caseRepo,
      departmentRepo,
      agentRepo,
      auditRepo,
      escalationRepo,
      messageRepo,
      broadcaster,
      autoAssign,
      billing,
      support,
    } = buildTestStack();
    const conversationRepo = new ConversationRepositoryFake();
    const whatsappSender = new WhatsAppSenderFake();

    const transferWithConv = new TransferCaseUseCase({
      caseRepo,
      departmentRepo,
      auditRepo,
      logger: silentLogger,
      autoAssign,
      escalationRepo,
      broadcaster,
      messageRepo,
      agentRepo,
      conversationRepo,
    });

    const replyAsHuman = new ReplyAsHumanUseCase({
      conversationRepo,
      messageRepo,
      whatsappSender,
      auditRepo,
      logger: silentLogger,
      caseRepo,
      agentRepo,
      departmentRepo,
    });

    const previousAgent = agentRepo.seed({
      name: "Agente Soporte",
      email: "soporte@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
      active: true,
    });

    const emilie = agentRepo.seed({
      name: "Emilie Matiz",
      email: "emilie@isp.local",
      role: "agent",
      primaryDepartmentId: billing.id,
      active: true,
      availabilityStatus: "paused",
      autoAssignEnabled: false,
    });

    const conv = conversationRepo.createOpen({ waPhone: "593999111222" });
    await conversationRepo.setStatus(conv.id, "resolved");

    const { case: oldSibling } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: oldSibling.id,
      expectedCaseVersion: oldSibling.version,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: oldSibling.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.setAssignedAgent(oldSibling.id, previousAgent.id);

    const { case: targetCase } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billing.id,
      context: {
        workflowType: "BILLING_BALANCE",
        data: {},
        schedulingMetadata: {
          scheduledAt: new Date(Date.now() + 3600_000).toISOString(),
          scheduleTag: "POSPUESTO",
          scheduledByAgentId: previousAgent.id,
          notifiedAt: null,
        },
      },
      initialState: "CHECK_BALANCE",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conv.id, oldSibling.id);

    const transferred = await transferWithConv.execute({
      caseId: targetCase.id,
      toDepartmentId: billing.id,
      toAgentId: emilie.id,
      reason: "Requiere atención del área destino",
      agentUserId: "user-admin",
    });

    expect(transferred.status).toBe("HUMAN_ACTIVE");
    expect(transferred.assignedAgentId).toBe(emilie.id);
    expect(transferred.context.schedulingMetadata).toBeUndefined();

    const updatedConv = await conversationRepo.findById(conv.id);
    expect(updatedConv?.status).toBe("open");
    expect(updatedConv?.activeCaseId).toBe(targetCase.id);

    const siblingAfter = await caseRepo.findById(oldSibling.id);
    expect(siblingAfter?.case.status).toBe("CANCELLED");

    const msg = await replyAsHuman.execute({
      conversationId: conv.id,
      agentUserId: emilie.id,
      body: "hola!",
    });
    expect(msg.author).toBe("agent");
    expect(msg.body).toBe("hola!");
  });
});

