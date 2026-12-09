import { describe, expect, it } from "vitest";
import { DeriveConversationUseCase } from "../../src/core/modules/conversations/application/use-cases/derive-conversation.use-case";
import { AutoAssignAgentService } from "../../src/core/modules/escalation/application/services/auto-assign-agent.service";
import { CaseSummaryBuilderService } from "../../src/core/modules/escalation/application/services/case-summary-builder.service";
import { EscalationService } from "../../src/core/modules/escalation/application/services/escalation.service";
import { EscalationRepositoryFake } from "../../src/core/modules/escalation/infrastructure/postgres/escalation.repository.pg";
import { CaseRepositoryFake, WorkflowExecutionRepositoryFake } from "../cases/fakes";
import { AgentRepositoryFake } from "../support/agent-audit.fakes";
import {
  ConversationRepositoryFake,
  DepartmentRepositoryFake,
  MessageRepositoryFake,
} from "../support/fakes";
import { silentLogger } from "../support/silent-logger";

describe("DeriveConversationUseCase", () => {
  it("reabre una conversación resuelta (con caso previo completado), crea un caso nuevo en el área elegida y lo auto-asigna", async () => {
    const conversationRepo = new ConversationRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const escalationRepo = new EscalationRepositoryFake();
    const executionRepo = new WorkflowExecutionRepositoryFake();
    const departmentRepo = new DepartmentRepositoryFake();
    const agentRepo = new AgentRepositoryFake();
    const messageRepo = new MessageRepositoryFake();

    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });
    const admin = agentRepo.seed({
      name: "Admin Global",
      email: "admin@isp.local",
      role: "admin",
      primaryDepartmentId: billingDept.id,
      autoAssignEnabled: false,
    });
    const billingAgent = agentRepo.seed({
      name: "Alexandra Morquecho",
      email: "alexandra@isp.local",
      role: "agent",
      primaryDepartmentId: billingDept.id,
      autoAssignEnabled: true,
    });

    const conv = conversationRepo.createOpen({ status: "resolved", activeCaseId: null });
    const { case: oldCase } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: oldCase.id,
      expectedCaseVersion: oldCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: oldCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const escalationService = new EscalationService({
      caseRepo,
      escalationRepo,
      workflowExecutionRepo: executionRepo,
      conversationRepo,
      departmentRepo,
      summaryBuilder: new CaseSummaryBuilderService(),
      logger: silentLogger,
      autoAssign: new AutoAssignAgentService({ agentRepo, caseRepo }),
    });

    const useCase = new DeriveConversationUseCase({
      conversationRepo,
      caseRepo,
      escalationService,
      departmentRepo,
      agentRepo,
      messageRepo,
      logger: silentLogger,
    });

    const result = await useCase.execute({
      conversationId: conv.id,
      agentUserId: admin.id,
      toDepartmentId: billingDept.id,
      reason: "Comprobante de diciembre enviado tras cierre previo",
    });

    expect(result.reopened).toBe(true);
    expect(result.departmentId).toBe(billingDept.id);
    expect(result.departmentName).toBe("Facturación");

    const updatedConv = await conversationRepo.findById(conv.id);
    expect(updatedConv?.status).toBe("open");
    expect(updatedConv?.activeCaseId).toBe(result.caseId);

    const newCaseAgg = await caseRepo.findById(result.caseId);
    expect(newCaseAgg?.case.workflowType).toBe("BILLING_BALANCE");
    expect(newCaseAgg?.case.departmentId).toBe(billingDept.id);
    expect(newCaseAgg?.case.status).toBe("HUMAN_ACTIVE");
    expect(newCaseAgg?.case.assignedAgentId).toBe(billingAgent.id);

    const msgs = await messageRepo.listByConversation(conv.id);
    expect(msgs.some((m) => m.author === "system" && m.body.includes("reabierta y derivada"))).toBe(true);
  });

  it("rechaza derivar si ya existe un caso abierto en la conversación", async () => {
    const conversationRepo = new ConversationRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const escalationRepo = new EscalationRepositoryFake();
    const executionRepo = new WorkflowExecutionRepositoryFake();
    const departmentRepo = new DepartmentRepositoryFake();

    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });
    const conv = conversationRepo.createOpen({ status: "open" });
    await caseRepo.create({
      conversationId: conv.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const escalationService = new EscalationService({
      caseRepo,
      escalationRepo,
      workflowExecutionRepo: executionRepo,
      conversationRepo,
      departmentRepo,
      summaryBuilder: new CaseSummaryBuilderService(),
      logger: silentLogger,
    });

    const useCase = new DeriveConversationUseCase({
      conversationRepo,
      caseRepo,
      escalationService,
      departmentRepo,
      logger: silentLogger,
    });

    await expect(
      useCase.execute({
        conversationId: conv.id,
        agentUserId: "admin-1",
        toDepartmentId: billingDept.id,
      }),
    ).rejects.toThrow("ya tiene un caso");
  });

  it("reabre y deriva una conversación resuelta aunque exista un caso huérfano previo no terminal sin activeCaseId", async () => {
    const conversationRepo = new ConversationRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const escalationRepo = new EscalationRepositoryFake();
    const executionRepo = new WorkflowExecutionRepositoryFake();
    const departmentRepo = new DepartmentRepositoryFake();
    const agentRepo = new AgentRepositoryFake();
    const messageRepo = new MessageRepositoryFake();

    const supportDept = departmentRepo.seed({ slug: "soporte", name: "Soporte" });
    const trasladosDept = departmentRepo.seed({ slug: "traslados", name: "Traslados" });
    const admin = agentRepo.seed({
      name: "Admin Global",
      email: "admin@isp.local",
      role: "admin",
      primaryDepartmentId: supportDept.id,
      autoAssignEnabled: false,
    });

    const conv = conversationRepo.createOpen({
      status: "resolved",
      activeCaseId: null,
      lastActivityAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
    });

    // Caso huérfano antiguo que quedó PAUSED / WAITING_USER sin cerrarse
    const { case: orphanCase, workflowInstance: orphanWf } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: supportDept.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: orphanCase.id,
      expectedCaseVersion: orphanCase.version,
      expectedWorkflowVersion: orphanWf.version,
      status: "PAUSED",
      context: orphanCase.context,
      currentState: "WAITING_USER_CLIENT",
      expiresAt: null,
    });
    const staleEsc = await escalationRepo.create({
      caseId: orphanCase.id,
      departmentId: supportDept.id,
      assignedAgentId: null,
      priority: "normal",
      reason: "Pendiente viejo",
      summary: {
        problem: "Soporte",
        workflow: "SUPPORT_INTERNET",
        department: "Soporte",
        status: "ESCALATED",
        reason: "Pendiente viejo",
        completedSteps: [],
        results: {},
        pendingAction: "Revisar",
        timeline: [],
      },
    });

    // Caso más reciente completado por agente (por el cual la conversación quedó en Resueltas)
    const { case: completedCase, workflowInstance: completedWf } = await caseRepo.create({
      conversationId: conv.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: supportDept.id,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: completedCase.id,
      expectedCaseVersion: completedCase.version,
      expectedWorkflowVersion: completedWf.version,
      status: "COMPLETED",
      context: completedCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const escalationService = new EscalationService({
      caseRepo,
      escalationRepo,
      workflowExecutionRepo: executionRepo,
      conversationRepo,
      departmentRepo,
      summaryBuilder: new CaseSummaryBuilderService(),
      logger: silentLogger,
    });

    const useCase = new DeriveConversationUseCase({
      conversationRepo,
      caseRepo,
      escalationService,
      escalationRepo,
      departmentRepo,
      agentRepo,
      messageRepo,
      logger: silentLogger,
    });

    const result = await useCase.execute({
      conversationId: conv.id,
      agentUserId: admin.id,
      toDepartmentId: trasladosDept.id,
      reason: "Cliente envió contrato PDF de traslado",
    });

    expect(result.reopened).toBe(true);
    expect(result.departmentId).toBe(trasladosDept.id);
    expect(result.caseId).not.toBe(orphanCase.id);

    const orphanAfter = await caseRepo.findById(orphanCase.id);
    expect(orphanAfter?.case.status).toBe("CANCELLED");

    const staleEscAfter = await escalationRepo.findByCaseId(orphanCase.id);
    expect(staleEscAfter?.id).toBe(staleEsc.id);
    expect(staleEscAfter?.status).toBe("RESOLVED");

    const convAfter = await conversationRepo.findById(conv.id);
    expect(convAfter?.status).toBe("open");
    expect(convAfter?.activeCaseId).toBe(result.caseId);
  });
});
