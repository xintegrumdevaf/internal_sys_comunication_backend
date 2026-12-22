import { describe, expect, it } from "vitest";
import { AdvanceCaseUseCase } from "../../../src/core/modules/cases/application/use-cases/advance-case.use-case";
import { WorkflowEngine } from "../../../src/core/modules/cases/application/engine/workflow-engine";
import { supportInternetWorkflow } from "../../../src/core/modules/cases/application/engine/definitions/support-internet.workflow";
import { billingBalanceWorkflow } from "../../../src/core/modules/cases/application/engine/definitions/billing-balance.workflow";
import { CaseRepositoryFake, N8nGatewayFake, WorkflowExecutionRepositoryFake } from "../fakes";
import { ConversationRepositoryFake } from "../../support/fakes";
import { silentLogger } from "../../support/silent-logger";

function buildUseCase(gateway: N8nGatewayFake) {
  const caseRepo = new CaseRepositoryFake();
  const workflowExecutionRepo = new WorkflowExecutionRepositoryFake();
  const conversationRepo = new ConversationRepositoryFake();
  const engine = new WorkflowEngine([supportInternetWorkflow, billingBalanceWorkflow]);
  const advanceCase = new AdvanceCaseUseCase({
    caseRepo,
    workflowExecutionRepo,
    conversationRepo,
    engine,
    gateway,
    logger: silentLogger,
  });
  return { caseRepo, workflowExecutionRepo, conversationRepo, engine, advanceCase };
}

describe("AdvanceCaseUseCase (docs/spec/05_BUILD_PLAN.md Etapa 2 + §13)", () => {
  it("sin nationalId se detiene en WAITING_USER_CLIENT antes de llamar n8n", async () => {
    const gateway = new N8nGatewayFake({
      VALIDATE_CLIENT: () => ({
        success: true,
        result: {
          found: true,
          contractNumbers: 1,
          contracts: [{ id: "1", name: "Ana", router: { sector: "pomasqui", olt_name: "olt1", pon: "3", serial: "S1" } }],
        },
      }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    const result = await advanceCase.execute({ caseId: created.id, correlationId: "corr-1" });

    expect(result.case.status).toBe("WAITING_USER");
    const aggregate = await caseRepo.findById(created.id);
    expect(aggregate?.workflowInstance.currentState).toBe("WAITING_USER_CLIENT");
    expect(gateway.actionsCalledFor("VALIDATE_CLIENT")).toBe(0);
  });

  it("con nationalId encadena pasos hasta WAITING_USER_DIAGNOSTIC", async () => {
    const gateway = new N8nGatewayFake({
      VALIDATE_CLIENT: () => ({
        success: true,
        result: {
          found: true,
          contractNumbers: 1,
          contracts: [{ id: "1", name: "Ana", router: { sector: "pomasqui", olt_name: "olt1", pon: "3", serial: "S1", ip: "10.1.1.1" } }],
        },
      }),
      CHECK_CLIENT_STATUS: () => ({ success: true, result: { status: "ACTIVO" } }),
      DIAGNOSTIC: () => ({ success: true, result: { status: "WAITING_USER", question: "¿ONU encendida?" } }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    await advanceCase.execute({ caseId: created.id, correlationId: "corr-1a" });
    const result = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-1b",
      text: "1",
      entities: { nationalId: "1" },
    });

    expect(result.case.status).toBe("WAITING_USER");
    const aggregate = await caseRepo.findById(created.id);
    expect(aggregate?.workflowInstance.currentState).toBe("WAITING_USER_DIAGNOSTIC");
    expect(gateway.actionsCalledFor("VALIDATE_CLIENT")).toBe(1);
    expect(gateway.actionsCalledFor("CHECK_CLIENT_STATUS")).toBe(1);
    expect(gateway.actionsCalledFor("DIAGNOSTIC")).toBe(1);

    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.activeCaseId).toBe(created.id);
  });

  it("continua desde WAITING_USER_DIAGNOSTIC sin volver a VALIDATE_CLIENT/CHECK_BALANCE", async () => {
    const gateway = new N8nGatewayFake({
      CONTINUE_DIAGNOSTIC: () => ({ success: true, result: { status: "COMPLETED", diagnostic: "ONU reiniciada" } }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created, workflowInstance } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: { diagnostic: { status: "PENDING", lastQuestion: "¿ONU encendida?" } } },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    // Simula que el caso quedo esperando la respuesta del usuario en el diagnostico.
    await caseRepo.applyTransition({
      caseId: created.id,
      expectedCaseVersion: created.version,
      expectedWorkflowVersion: workflowInstance.version,
      status: "WAITING_USER",
      context: created.context,
      currentState: "WAITING_USER_DIAGNOSTIC",
      expiresAt: created.expiresAt,
    });

    const result = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-2",
      text: "si, ya esta encendida",
      entities: { answer: "si, ya esta encendida" },
    });

    expect(result.case.status).toBe("COMPLETED");
    expect(gateway.actionsCalledFor("VALIDATE_CLIENT")).toBe(0);
    expect(gateway.actionsCalledFor("CHECK_BALANCE")).toBe(0);
    expect(gateway.actionsCalledFor("CONTINUE_DIAGNOSTIC")).toBe(1);

    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.activeCaseId).toBeNull();
    expect(conversationAfter?.status).toBe("resolved");
    expect(conversationAfter?.unreadCount).toBe(0);
  });

  it("completa un caso sin deuda y con diagnostico resuelto cuando hay nationalId", async () => {
    const gateway = new N8nGatewayFake({
      VALIDATE_CLIENT: () => ({
        success: true,
        result: {
          found: true,
          contractNumbers: 1,
          contracts: [{ id: "1", name: "Ana", router: { sector: "pomasqui", olt_name: "olt1", pon: "3", serial: "S1" } }],
        },
      }),
      CHECK_BALANCE: () => ({ success: true, result: { hasDebt: false } }),
      DIAGNOSTIC: () => ({ success: true, result: { status: "COMPLETED", diagnostic: "Reinicio de ONU resolvio el problema" } }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: {
        workflowType: "SUPPORT_INTERNET",
        data: { client: { nationalId: "1", fullName: "" } },
      },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const result = await advanceCase.execute({ caseId: created.id, correlationId: "corr-3" });

    expect(result.case.status).toBe("COMPLETED");
  });

  it("escala y deshabilita la automatizacion cuando el diagnostico no es resoluble", async () => {
    const gateway = new N8nGatewayFake({
      DIAGNOSTIC: () => ({ success: true, result: { status: "ESCALATED" } }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "DIAGNOSTIC",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    const result = await advanceCase.execute({ caseId: created.id, correlationId: "corr-4" });

    expect(result.case.status).toBe("ESCALATED");
    const automation = await caseRepo.getAutomationState(created.id);
    expect(automation?.enabled).toBe(false);
    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.activeCaseId).toBeNull();
    expect(conversationAfter?.status).toBe("open");
  });

  it("escala de inmediato cuando el usuario expresa hostilidad, groserías o rechazo durante un WaitingStep", async () => {
    const gateway = new N8nGatewayFake({});
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    // Avanzar a WAITING_USER_CLIENT
    await advanceCase.execute({ caseId: created.id, correlationId: "corr-guard-1", text: "" });

    // Cliente responde con groserías/hostilidad
    const hostileResult = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-guard-2",
      text: "Vengan y lleven esas huevadas que chucha les voy a dar",
      entities: {},
    });

    expect(hostileResult.case.status).toBe("ESCALATED");
    expect(hostileResult.outcome.type).toBe("ESCALATED");
    const automation = await caseRepo.getAutomationState(created.id);
    expect(automation?.enabled).toBe(false);
  });

  it("escala tras agotar el límite de intentos cuando el usuario manda respuestas que no aportan entidades", async () => {
    const gateway = new N8nGatewayFake({});
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    // Paso 1: Pasa a WAITING_USER_CLIENT
    await advanceCase.execute({ caseId: created.id, correlationId: "corr-max-1", text: "" });

    // Intento 1: mensaje sin entidad (no saludo)
    const attempt1 = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-max-2",
      text: "no se cual es el numero de contrato",
      entities: {},
    });
    expect(attempt1.outcome.type).toBe("WAITING_USER");

    // Intento 2: segundo mensaje sin entidad
    const attempt2 = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-max-3",
      text: "no tengo ese dato a mano",
      entities: {},
    });
    expect(attempt2.outcome.type).toBe("WAITING_USER");

    // Intento 3: tercer mensaje sin entidad -> debe escalar por maxAttempts=3
    const attempt3 = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-max-4",
      text: "no puedo conseguir la cedula",
      entities: {},
    });
    expect(attempt3.outcome.type).toBe("ESCALATED");
    expect(attempt3.case.status).toBe("ESCALATED");
  });

  it("en WAITING_USER_DISAMBIGUATE, si el usuario envía una nueva cédula (no existente), ejecuta VALIDATE_CLIENT y pasa a WAITING_USER_CLIENT con clientNotFound", async () => {
    let searchedNationalId = "";
    const gateway = new N8nGatewayFake({
      VALIDATE_CLIENT: (params) => {
        searchedNationalId = (params.input as { id?: string })?.id ?? "";
        return {
          success: true,
          result: {
            found: false,
            contractNumbers: 0,
            contracts: [],
          },
        };
      },
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: {
        workflowType: "SUPPORT_INTERNET",
        data: {
          client: { nationalId: "1710000001", fullName: "Cliente Existente" },
          pendingContracts: [
            { id: "101", name: "Cliente Existente", address: "Dir 1", sector: "pifo", oltName: "o1", pon: "1", serial: "s1" },
            { id: "102", name: "Cliente Existente", address: "Dir 2", sector: "mtk", oltName: "o2", pon: "2", serial: "s2" },
          ],
        },
      },
      initialState: "WAITING_USER_DISAMBIGUATE",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    // El usuario envía una cédula nueva/errónea
    const result = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-cedula-new",
      text: "mi cedula es 172424482722",
      entities: {},
    });

    expect(gateway.actionsCalledFor("VALIDATE_CLIENT")).toBe(1);
    expect(searchedNationalId).toBe("0172424482722");
    expect(result.outcome.type).toBe("WAITING_USER");
    if (result.outcome.type !== "WAITING_USER") throw new Error("unreachable");
    expect(result.outcome.nextState).toBe("WAITING_USER_CLIENT");
    const data = result.outcome.context.data as Record<string, unknown>;
    expect(data.clientNotFound).toBe(true);
    expect(data.lastSearchedNationalId).toBe("0172424482722");
  });

  it("en WAITING_USER_DISAMBIGUATE, resuelve el contrato por sector en lenguaje natural sin quemar intentos", async () => {
    const gateway = new N8nGatewayFake({
      CHECK_CLIENT_STATUS: () => ({ success: true, result: { status: "ACTIVO" } }),
      DIAGNOSTIC: () => ({ success: true, result: { status: "WAITING_USER", question: "¿Luz LOS roja?" } }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen();
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: {
        workflowType: "SUPPORT_INTERNET",
        data: {
          client: { nationalId: "1710000001", fullName: "Cliente Existente" },
          pendingContracts: [
            { id: "101", name: "Cliente Existente", address: "Av. Cordova Galarza", sector: "pomasqui", oltName: "o1", pon: "1", serial: "s1" },
            { id: "102", name: "Cliente Existente", address: "Calle Diego de Vasquez", sector: "carcelen", oltName: "o2", pon: "2", serial: "s2" },
          ],
        },
      },
      initialState: "WAITING_USER_DISAMBIGUATE",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    // Cliente responde texto libre mencionando el sector
    const result = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-disambiguate-sector",
      text: "el que está en Pomasqui",
      entities: {},
    });

    expect(result.outcome.type).toBe("WAITING_USER");
    if (result.outcome.type !== "WAITING_USER") throw new Error("unreachable");
    expect(result.outcome.nextState).toBe("WAITING_USER_DIAGNOSTIC");
    const data = result.outcome.context.data as Record<string, unknown>;
    expect((data.contract as { id: string })?.id).toBe("101");
  });

  it("al completar BILLING_BALANCE (RESPOND_NO_DEBT), resuelve la conversación para no dejarla ABIERTA sin caso activo", async () => {
    const gateway = new N8nGatewayFake({
      VALIDATE_CLIENT: () => ({
        success: true,
        result: {
          found: true,
          contractNumbers: 1,
          contracts: [{ id: "200", name: "Gabriela" }],
        },
      }),
      CHECK_BALANCE: () => ({
        success: true,
        result: { hasDebt: false, debt: 0 },
      }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen({ status: "open", unreadCount: 2 });
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: "dept-billing",
      context: { workflowType: "BILLING_BALANCE", data: { purpose: "balance" } },
      initialState: "WAITING_USER_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    const result = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-billing-debt-resolved",
      text: "0105997910",
      entities: { nationalId: "0105997910" },
    });

    expect(result.case.status).toBe("COMPLETED");
    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.activeCaseId).toBeNull();
    expect(conversationAfter?.status).toBe("resolved");
    expect(conversationAfter?.unreadCount).toBe(0);
  });

  it("al tener deuda en BILLING_BALANCE (RESPOND_DEBT_WITH_OPTIONS), escala a Facturación y mantiene la conversación abierta", async () => {
    const gateway = new N8nGatewayFake({
      VALIDATE_CLIENT: () => ({
        success: true,
        result: {
          found: true,
          contractNumbers: 1,
          contracts: [{ id: "200", name: "Gabriela" }],
        },
      }),
      CHECK_BALANCE: () => ({
        success: true,
        result: { hasDebt: true, debt: 16.8 },
      }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen({ status: "open", unreadCount: 2 });
    const { case: created } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: "dept-billing",
      context: { workflowType: "BILLING_BALANCE", data: { purpose: "balance" } },
      initialState: "WAITING_USER_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await conversationRepo.setActiveCaseId(conversation.id, created.id);

    const result = await advanceCase.execute({
      caseId: created.id,
      correlationId: "corr-billing-debt-escalated",
      text: "0105997910",
      entities: { nationalId: "0105997910" },
    });

    expect(result.case.status).toBe("ESCALATED");
    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.activeCaseId).toBeNull();
    expect(conversationAfter?.status).toBe("open");
  });

  it("no marca la conversación como resolved si existe otro caso abierto en atención humana", async () => {
    const gateway = new N8nGatewayFake({
      CONTINUE_DIAGNOSTIC: () => ({ success: true, result: { status: "COMPLETED", diagnostic: "OK" } }),
    });
    const { caseRepo, conversationRepo, advanceCase } = buildUseCase(gateway);

    const conversation = conversationRepo.createOpen({ status: "open", unreadCount: 1 });
    const { case: humanCase, workflowInstance: humanWf } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: "dept-billing",
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: humanCase.id,
      expectedCaseVersion: humanCase.version,
      expectedWorkflowVersion: humanWf.version,
      status: "HUMAN_ACTIVE",
      context: humanCase.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const { case: aiCase, workflowInstance: aiWf } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: "dept-support",
      context: { workflowType: "SUPPORT_INTERNET", data: { diagnostic: { status: "PENDING", lastQuestion: "¿Luz verde?" } } },
      initialState: "VALIDATE_CLIENT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await caseRepo.applyTransition({
      caseId: aiCase.id,
      expectedCaseVersion: aiCase.version,
      expectedWorkflowVersion: aiWf.version,
      status: "WAITING_USER",
      context: aiCase.context,
      currentState: "WAITING_USER_DIAGNOSTIC",
      expiresAt: aiCase.expiresAt,
    });
    await conversationRepo.setActiveCaseId(conversation.id, aiCase.id);

    const result = await advanceCase.execute({
      caseId: aiCase.id,
      correlationId: "corr-keep-open-human-sibling",
      text: "si, luz verde",
      entities: { answer: "si, luz verde" },
    });

    expect(result.case.status).toBe("COMPLETED");
    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.status).toBe("open");
  });
});

