import { describe, expect, it } from "vitest";
import { ReplyAsHumanUseCase } from "../../src/core/modules/conversations/application/use-cases/reply-as-human.use-case";
import { CaseRepositoryFake } from "../cases/fakes";
import { AgentRepositoryFake, AuditRepositoryFake } from "../support/agent-audit.fakes";
import { ConversationRepositoryFake, DepartmentRepositoryFake, MessageRepositoryFake, WhatsAppSenderFake } from "../support/fakes";
import { silentLogger } from "../support/silent-logger";

function build() {
  const conversationRepo = new ConversationRepositoryFake();
  const messageRepo = new MessageRepositoryFake();
  const whatsappSender = new WhatsAppSenderFake();
  const auditRepo = new AuditRepositoryFake();
  const caseRepo = new CaseRepositoryFake();
  const agentRepo = new AgentRepositoryFake();
  const departmentRepo = new DepartmentRepositoryFake();
  const useCase = new ReplyAsHumanUseCase({
    conversationRepo,
    messageRepo,
    whatsappSender,
    auditRepo,
    logger: silentLogger,
    caseRepo,
    agentRepo,
    departmentRepo,
  });
  return { conversationRepo, caseRepo, agentRepo, departmentRepo, useCase };
}

describe("ReplyAsHumanUseCase — solo lectura para agentes no asignados (docs/spec/06_BACKEND_GAPS.md §2)", () => {
  it("permite responder si la conversacion no tiene un caso HUMAN_ACTIVE/ESCALATED (bot activo, sin dueno)", async () => {
    const { conversationRepo, agentRepo, useCase } = build();
    const conversation = conversationRepo.createOpen();
    const agent = agentRepo.seed({ name: "Cualquiera", email: "a@isp.local", role: "agent" });

    const message = await useCase.execute({ conversationId: conversation.id, agentUserId: agent.id, body: "hola" });
    expect(message.author).toBe("agent");
  });

  it("permite enviar un sticker y normaliza body como [sticker] sin caption", async () => {
    const { conversationRepo, agentRepo, useCase } = build();
    const conversation = conversationRepo.createOpen();
    const agent = agentRepo.seed({ name: "Sticker Agent", email: "stk@isp.local", role: "agent" });

    const message = await useCase.execute({
      conversationId: conversation.id,
      agentUserId: agent.id,
      body: "este texto no debe ir al cliente",
      media: {
        buffer: Buffer.from("RIFF....WEBPVP8 "),
        mimeType: "image/webp",
        filename: "saludo.webp",
        type: "sticker",
      },
    });

    expect(message.type).toBe("sticker");
    expect(message.body).toBe("[sticker]");
    expect(message.caption).toBeNull();
  });

  it("permite responder al agente asignado del caso HUMAN_ACTIVE", async () => {
    const { conversationRepo, caseRepo, agentRepo, departmentRepo, useCase } = build();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const conversation = conversationRepo.createOpen();
    const owner = agentRepo.seed({ name: "Ana", email: "ana@isp.local", role: "agent", primaryDepartmentId: support.id });
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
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
    await caseRepo.setAssignedAgent(created.id, owner.id);

    const message = await useCase.execute({ conversationId: conversation.id, agentUserId: owner.id, body: "hola" });
    expect(message.author).toBe("agent");
  });

  it("bloquea a otro agente (no asignado, no manager) — solo lectura", async () => {
    const { conversationRepo, caseRepo, agentRepo, departmentRepo, useCase } = build();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const conversation = conversationRepo.createOpen();
    const owner = agentRepo.seed({ name: "Ana", email: "ana@isp.local", role: "agent", primaryDepartmentId: support.id });
    const other = agentRepo.seed({ name: "Beto", email: "beto@isp.local", role: "agent", primaryDepartmentId: support.id });
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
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
    await caseRepo.setAssignedAgent(created.id, owner.id);

    await expect(
      useCase.execute({ conversationId: conversation.id, agentUserId: other.id, body: "hola" }),
    ).rejects.toMatchObject({ type: "AUTHORIZATION_ERROR" });
  });

  it("un manager del mismo departamento si puede responder por el agente asignado", async () => {
    const { conversationRepo, caseRepo, agentRepo, departmentRepo, useCase } = build();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const conversation = conversationRepo.createOpen();
    const owner = agentRepo.seed({ name: "Ana", email: "ana@isp.local", role: "agent", primaryDepartmentId: support.id });
    const manager = agentRepo.seed({ name: "Jefa", email: "jefa@isp.local", role: "manager", primaryDepartmentId: support.id });
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: support.id,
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
    await caseRepo.setAssignedAgent(created.id, owner.id);

    const message = await useCase.execute({ conversationId: conversation.id, agentUserId: manager.id, body: "hola" });
    expect(message.author).toBe("agent");
  });

  it("prioriza conversation.activeCaseId sobre un caso huerfano ESCALATED sin asignar al validar permisos", async () => {
    const { conversationRepo, caseRepo, agentRepo, departmentRepo, useCase } = build();
    const support = departmentRepo.seed({ slug: "support", name: "Soporte" });
    const conversation = conversationRepo.createOpen();
    const jessica = agentRepo.seed({
      name: "Jessica Chicaiza",
      email: "jessica@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
    });
    const otherAgent = agentRepo.seed({
      name: "Otro Agente",
      email: "otro@isp.local",
      role: "agent",
      primaryDepartmentId: support.id,
    });

    // Caso huérfano ESCALATED sin asignar que aparece primero en listByConversation (como ORDER BY created_at DESC)
    const { case: orphanEscalated } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "GENERAL_INQUIRY",
      departmentId: support.id,
      context: { workflowType: "GENERAL_INQUIRY", data: {} },
      initialState: "TRIAGE",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: orphanEscalated.id,
      expectedCaseVersion: orphanEscalated.version,
      expectedWorkflowVersion: 1,
      status: "ESCALATED",
      context: orphanEscalated.context,
      currentState: "TRIAGE",
      expiresAt: null,
    });

    // Caso activo real transferido y asignado a Jessica
    const { case: assignedCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: support.id,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: assignedCase.id,
      expectedCaseVersion: assignedCase.version,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: assignedCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.setAssignedAgent(assignedCase.id, jessica.id);
    await conversationRepo.setActiveCaseId(conversation.id, assignedCase.id);

    // Jessica (dueña del activeCaseId) debe poder responder sin recibir "El caso no está reclamado"
    const message = await useCase.execute({
      conversationId: conversation.id,
      agentUserId: jessica.id,
      body: "Buenas, ayúdeme con sus datos",
    });
    expect(message.author).toBe("agent");
    expect(message.caseId).toBe(assignedCase.id);

    // Otro agente no dueño sigue bloqueado sobre el caso activo
    await expect(
      useCase.execute({ conversationId: conversation.id, agentUserId: otherAgent.id, body: "hola" }),
    ).rejects.toMatchObject({ type: "AUTHORIZATION_ERROR" });
  });
});
