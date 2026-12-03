import { describe, expect, it } from "vitest";
import { ListMessagesUseCase } from "../../src/core/modules/conversations/application/use-cases/list-messages.use-case";
import { CaseRepositoryFake } from "../cases/fakes";
import { AgentRepositoryFake } from "../support/agent-audit.fakes";
import { ConversationRepositoryFake, MessageRepositoryFake } from "../support/fakes";

describe("ListMessagesUseCase — marcadores cronológicos de cierres históricos", () => {
  it("intercala el cierre de un caso COMPLETED antiguo en su fecha real aunque la conversación se haya reabierto", async () => {
    const conversationRepo = new ConversationRepositoryFake();
    const messageRepo = new MessageRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const agentRepo = new AgentRepositoryFake();

    const alexandra = agentRepo.seed({
      name: "Alexandra Morquecho",
      email: "alexandra@isp.local",
      role: "agent",
    });

    const conversation = conversationRepo.createOpen({ status: "open" });

    const oldMsg = messageRepo.seedText(conversation.id, "Espero evitar inconvenientes");
    oldMsg.createdAt = new Date("2026-11-04T16:10:00.000Z");

    const newMsg = messageRepo.seedText(conversation.id, "Buenas, necesito ayuda hoy");
    newMsg.createdAt = new Date("2026-12-02T15:00:00.000Z");

    const { case: completedCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: completedCase.id,
      expectedCaseVersion: completedCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: {
        ...completedCase.context,
        closeReason: "RESOLVED",
        closedByAgentId: alexandra.id,
        closedByAgentName: alexandra.name,
        closedAt: "2026-11-04T16:14:00.000Z",
      },
      currentState: "COMPLETED",
      expiresAt: null,
    });

    // Simular caso nuevo activo tras reabrir la conversación
    const { case: reopenedCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "GENERAL_INQUIRY",
      departmentId: null,
      context: { workflowType: "GENERAL_INQUIRY", data: {} },
      initialState: "START",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, reopenedCase.id);

    const useCase = new ListMessagesUseCase(conversationRepo, messageRepo, caseRepo, agentRepo);
    const result = await useCase.execute(conversation.id);

    expect(result).toHaveLength(3);
    expect(result[0]!.body).toBe("Espero evitar inconvenientes");
    expect(result[1]!.author).toBe("system");
    expect(result[1]!.body).toBe("🔒 Caso completado por Alexandra Morquecho • Motivo: Resuelto");
    expect(result[1]!.createdAt.toISOString()).toBe("2026-11-04T16:14:00.000Z");
    expect(result[2]!.body).toBe("Buenas, necesito ayuda hoy");
  });

  it("no duplica el marcador si ya existe un mensaje de sistema persistido para ese cierre", async () => {
    const conversationRepo = new ConversationRepositoryFake();
    const messageRepo = new MessageRepositoryFake();
    const caseRepo = new CaseRepositoryFake();
    const agentRepo = new AgentRepositoryFake();

    const conversation = conversationRepo.createOpen({ status: "resolved" });

    const { case: completedCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: completedCase.id,
      expectedCaseVersion: completedCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: {
        ...completedCase.context,
        closeReason: "RESOLVED",
        closedByAgentName: "Aracely Novillo",
        closedAt: "2026-11-04T18:25:00.000Z",
      },
      currentState: "COMPLETED",
      expiresAt: null,
    });

    const persistedClose = await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "system",
      body: "🔒 Caso completado por Aracely Novillo • Motivo: Resuelto",
      caseId: completedCase.id,
      status: "sent",
    });
    persistedClose.createdAt = new Date("2026-11-04T18:25:00.000Z");

    const useCase = new ListMessagesUseCase(conversationRepo, messageRepo, caseRepo, agentRepo);
    const result = await useCase.execute(conversation.id);

    expect(result).toHaveLength(1);
    expect(result[0]!.id).toBe(persistedClose.id);
  });
});
