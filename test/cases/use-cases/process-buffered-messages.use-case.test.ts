import { describe, expect, it } from "vitest";
import { ProcessBufferedMessagesUseCase } from "../../../src/core/modules/cases/application/use-cases/process-buffered-messages.use-case";
import { AdvanceCaseUseCase } from "../../../src/core/modules/cases/application/use-cases/advance-case.use-case";
import { CaseArbitrationService } from "../../../src/core/modules/cases/application/services/case-arbitration.service";
import { DepartmentResolverService } from "../../../src/core/modules/cases/application/services/department-resolver.service";
import { WorkflowEngine } from "../../../src/core/modules/cases/application/engine/workflow-engine";
import { supportInternetWorkflow } from "../../../src/core/modules/cases/application/engine/definitions/support-internet.workflow";
import { billingBalanceWorkflow } from "../../../src/core/modules/cases/application/engine/definitions/billing-balance.workflow";
import { salesWorkflow } from "../../../src/core/modules/cases/application/engine/definitions/sales.workflow";
import type {
  Interpretation,
  InterpretationPort,
  InterpretMessageInput,
} from "../../../src/core/modules/cases/application/ports/interpretation.port";
import { ComposeCustomerReplyUseCase } from "../../../src/core/modules/ai/application/use-cases/compose-customer-reply.use-case";
import { TranscribeAudioUseCase } from "../../../src/core/modules/ai/application/use-cases/transcribe-audio.use-case";
import { ExtractReceiptDataUseCase } from "../../../src/core/modules/ai/application/use-cases/extract-receipt-data.use-case";
import { FakeAIProvider } from "../../../src/core/modules/ai/infrastructure/fake/fake-ai.provider";
import { CaseRepositoryFake, N8nGatewayFake, WorkflowExecutionRepositoryFake } from "../fakes";
import {
  ConversationRepositoryFake,
  DepartmentRepositoryFake,
  MessageRepositoryFake,
  WhatsAppSenderFake,
} from "../../support/fakes";
import { silentLogger } from "../../support/silent-logger";
import type { EscalationService } from "../../../src/core/modules/escalation/application/services/escalation.service";

class QueuedInterpretationProvider implements InterpretationPort {
  private readonly queue: Interpretation[];
  constructor(queue: Interpretation[]) {
    this.queue = [...queue];
  }
  async interpretMessage(_input: InterpretMessageInput): Promise<Interpretation> {
    const next = this.queue.shift();
    if (!next) throw new Error("QueuedInterpretationProvider: cola vacia");
    return next;
  }
}

function buildScenario() {
  const caseRepo = new CaseRepositoryFake();
  const conversationRepo = new ConversationRepositoryFake();
  const messageRepo = new MessageRepositoryFake();
  const whatsappSender = new WhatsAppSenderFake();
  const departmentRepo = new DepartmentRepositoryFake();
  departmentRepo.seed({ slug: "support", name: "Soporte tecnico" });
  departmentRepo.seed({ slug: "billing", name: "Facturacion" });

  const workflowExecutionRepo = new WorkflowExecutionRepositoryFake();
  const engine = new WorkflowEngine([
    supportInternetWorkflow,
    billingBalanceWorkflow,
    salesWorkflow,
  ]);
  const gateway = new N8nGatewayFake({
    VALIDATE_CLIENT: () => ({
      success: true,
      result: {
        found: true,
        contractNumbers: 1,
        contracts: [
          { id: "1", name: "Ana", router: { sector: "pomasqui", olt_name: "olt1", pon: "3", serial: "S1" } },
        ],
      },
    }),
    CHECK_BALANCE: () => ({ success: true, result: { hasDebt: false } }),
    DIAGNOSTIC: () => ({ success: true, result: { status: "WAITING_USER", question: "¿La luz ONU esta roja?" } }),
    CONTINUE_DIAGNOSTIC: () => ({ success: true, result: { status: "COMPLETED", diagnostic: "ONU reiniciada" } }),
  });

  const advanceCase = new AdvanceCaseUseCase({
    caseRepo,
    workflowExecutionRepo,
    conversationRepo,
    engine,
    gateway,
    logger: silentLogger,
  });
  const departmentResolver = new DepartmentResolverService(departmentRepo);
  const arbitrationService = new CaseArbitrationService(caseRepo, silentLogger);
  const fakeAi = new FakeAIProvider();
  const composeReply = new ComposeCustomerReplyUseCase(fakeAi);
  const transcribeAudio = new TranscribeAudioUseCase(fakeAi);
  const extractReceiptData = new ExtractReceiptDataUseCase(fakeAi);

  return {
    caseRepo,
    conversationRepo,
    messageRepo,
    whatsappSender,
    departmentRepo,
    engine,
    gateway,
    advanceCase,
    departmentResolver,
    arbitrationService,
    composeReply,
    transcribeAudio,
    extractReceiptData,
  };
}

function textMessages(conversationId: string, messageRepo: MessageRepositoryFake, body: string) {
  return [messageRepo.seedText(conversationId, body)];
}

describe("ProcessBufferedMessagesUseCase (docs/spec/05_BUILD_PLAN.md Etapa 2+5)", () => {
  it(
    "crea el caso con el departamento resuelto por la tabla de mapeo, pausa por cambio de tema " +
      "y reanuda preservando el contexto acumulado",
    async () => {
      const scenario = buildScenario();
      const {
        caseRepo,
        conversationRepo,
        messageRepo,
        whatsappSender,
        departmentRepo,
        engine,
        advanceCase,
        departmentResolver,
        arbitrationService,
        composeReply,
        transcribeAudio,
        extractReceiptData,
      } = scenario;
      const conversation = conversationRepo.createOpen();

      const interpretationProvider = new QueuedInterpretationProvider([
        { type: "NEW_INTENT", intent: "support.internet", entities: {}, confidence: 0.9 },
        {
          type: "ANSWER",
          intent: "support.internet",
          entities: { nationalId: "1" },
          confidence: 0.95,
        },
        { type: "CHANGE_TOPIC", intent: "billing.balance", entities: {}, confidence: 0.9 },
        { type: "CHANGE_TOPIC", intent: "support.internet", entities: {}, confidence: 0.9 },
      ]);

      const useCase = new ProcessBufferedMessagesUseCase({
        caseRepo,
        conversationRepo,
        messageRepo,
        whatsappSender,
        departmentResolver,
        arbitrationService,
        interpretationProvider,
        engine,
        advanceCase,
        composeReply,
        transcribeAudio,
        extractReceiptData,
        logger: silentLogger,
      });

      await useCase.execute({
        conversationId: conversation.id,
        correlationId: "corr-1",
        messages: textMessages(conversation.id, messageRepo, "No tengo internet"),
      });

      const supportCases = await caseRepo.listByConversation(conversation.id);
      expect(supportCases).toHaveLength(1);
      const supportCase = supportCases[0]!;
      expect(supportCase.status).toBe("WAITING_USER");
      const supportDepartment = await departmentRepo.findBySlug("support");
      expect(supportCase.departmentId).toBe(supportDepartment?.id);

      let conversationState = await conversationRepo.findById(conversation.id);
      expect(conversationState?.activeCaseId).toBe(supportCase.id);
      expect(whatsappSender.sent.length).toBeGreaterThanOrEqual(1);
      expect(whatsappSender.sent[0]!.body).not.toMatch(/^\s*\{/);

      // §13: responde cédula → avanza VALIDATE_CLIENT → CHECK_BALANCE → DIAGNOSTIC
      await useCase.execute({
        conversationId: conversation.id,
        correlationId: "corr-1b",
        messages: textMessages(conversation.id, messageRepo, "1"),
      });
      const supportAfterCedula = (await caseRepo.findById(supportCase.id))!.case;
      expect(supportAfterCedula.status).toBe("WAITING_USER");
      if (supportAfterCedula.context.workflowType === "SUPPORT_INTERNET") {
        expect(supportAfterCedula.context.data.client?.nationalId).toBe("1");
      }

      await useCase.execute({
        conversationId: conversation.id,
        correlationId: "corr-2",
        messages: textMessages(conversation.id, messageRepo, "¿Cuanto debo?"),
      });

      const supportAfterPause = (await caseRepo.findById(supportCase.id))!.case;
      expect(supportAfterPause.status).toBe("PAUSED");
      expect(supportAfterPause.context).toEqual(supportAfterCedula.context);

      const allCasesAfterStep2 = await caseRepo.listByConversation(conversation.id);
      const billingCase = allCasesAfterStep2.find((c) => c.workflowType === "BILLING_BALANCE");
      expect(billingCase).toBeDefined();
      expect(billingCase!.status).toBe("WAITING_USER");
      const billingDepartment = await departmentRepo.findBySlug("billing");
      expect(billingCase!.departmentId).toBe(billingDepartment?.id);

      conversationState = await conversationRepo.findById(conversation.id);
      expect(conversationState?.activeCaseId).toBe(billingCase!.id);

      await useCase.execute({
        conversationId: conversation.id,
        correlationId: "corr-3",
        messages: textMessages(conversation.id, messageRepo, "Sigo sin internet"),
      });

      const supportCasesAfterResume = (await caseRepo.listByConversation(conversation.id)).filter(
        (c) => c.workflowType === "SUPPORT_INTERNET",
      );
      expect(supportCasesAfterResume).toHaveLength(1);
      const resumedSupport = supportCasesAfterResume[0]!;
      expect(resumedSupport.id).toBe(supportCase.id);
      expect(resumedSupport.status).toBe("COMPLETED");
      if (resumedSupport.context.workflowType === "SUPPORT_INTERNET") {
        expect(resumedSupport.context.data.client?.nationalId).toBe("1");
        expect(resumedSupport.context.data.diagnostic?.status).toBe("RESOLVED");
      } else {
        throw new Error("contexto con workflowType inesperado");
      }
    },
  );

  it("una interpretacion UNCLEAR no crea caso y envia aclaracion de negocio", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();
    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "UNCLEAR", intent: "unknown", entities: {}, confidence: 0 },
    ]);
    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-1",
      messages: textMessages(conversation.id, messageRepo, "asdkjaslkd"),
    });

    expect(await caseRepo.listByConversation(conversation.id)).toHaveLength(0);
    const conversationAfter = await conversationRepo.findById(conversation.id);
    expect(conversationAfter?.activeCaseId).toBeNull();
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body.length).toBeGreaterThan(10);
    expect(whatsappSender.sent[0]!.body).not.toMatch(/^\s*[\[{]/);
    const outbound = await messageRepo.listByConversation(conversation.id);
    expect(outbound.some((m) => m.author === "ai")).toBe(true);
  });

  it("error en el proveedor de interpretacion activa el fallback de error tecnico y no deja muerta la conversacion", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();
    const interpretationProvider: InterpretationPort = {
      interpretMessage: async () => {
        throw new Error("Ollama connection failed");
      },
    };
    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-err-1",
      messages: textMessages(conversation.id, messageRepo, "quiero soporte"),
    });

    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("Disculpa, tuvimos un inconveniente técnico al procesar tu mensaje.");
  });

  it("extrae la cedula de 10 digitos del historial de mensajes si falta en la interpretacion", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();
    
    // Seed message in history with a 10-digit number (Ecuadorian cédula format)
    messageRepo.seedText(conversation.id, "1724482722");

    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "NEW_INTENT", intent: "support.internet", entities: {}, confidence: 0.9 },
    ]);
    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-hist-1",
      messages: textMessages(conversation.id, messageRepo, "soporte"),
    });

    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    // Since history had 1724482722, it got auto-extracted, VALIDATE_CLIENT succeeded, and case is in WAITING_USER (diagnostic/luz roja)
    expect(cases[0]!.status).toBe("WAITING_USER");
    if (cases[0]!.context.workflowType === "SUPPORT_INTERNET") {
      expect(cases[0]!.context.data.client?.nationalId).toBe("1724482722");
    }
  });

  it("responde de forma cálida y humana con el monto dinámico al recibir un comprobante de pago", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "NEW_INTENT", intent: "billing.record_payment", entities: { amount: 20.53 }, confidence: 0.95 },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const imageMsg = messageRepo.seedText(conversation.id, "Buenos días envío el comprobante de pago de $20,53");
    imageMsg.type = "image";

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-receipt-1",
      messages: [imageMsg],
    });

    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toBe(
      "¡Recibido, gracias! 🙌 Estamos verificando tu comprobante de pago de $20,53 y te confirmamos por aquí mismo en cuanto quede listo. ¡Gracias por tu confianza!"
    );
  });

  it("no silencia el bot si el caso escalado previo ya expiro por inactividad (>24h) y atiende la nueva interaccion", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    // Crear un caso escalado de hace 4 días (como en la BD real)
    const oldCase = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const storedCase = (await caseRepo.findById(oldCase.case.id))!.case;
    storedCase.status = "ESCALATED";
    storedCase.lastActivityAt = new Date(Date.now() - 4 * 24 * 60 * 60 * 1000);

    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "NEW_INTENT", intent: "support.internet", entities: {}, confidence: 0.95 },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const newMsg = messageRepo.seedText(conversation.id, "Hola");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-expired-escalation",
      messages: [newMsg],
    });

    // El bot no fue silenciado: atendió el mensaje y envió respuesta
    expect(whatsappSender.sent.length).toBeGreaterThan(0);
    // Y el caso viejo quedó en EXPIRED
    const refreshedOldCase = await caseRepo.findById(oldCase.case.id);
    expect(refreshedOldCase?.case.status).toBe("EXPIRED");
  });

  it("no responde la IA cuando un agente inició la conversación y el cliente contesta", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    const openCase = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const storedCase = (await caseRepo.findById(openCase.case.id))!.case;
    storedCase.status = "HUMAN_ACTIVE";
    storedCase.assignedAgentId = "agent-adriana";
    storedCase.lastActivityAt = new Date(Date.now() - 30 * 60 * 60 * 1000);
    await caseRepo.setAutomationEnabled(openCase.case.id, true, { reason: "human_reply_missing" });

    messageRepo.seedText(
      conversation.id,
      "Buen dia, por favor me ayuda validando nuevamente el servicio de la tv",
      { author: "agent", direction: "outbound", agentId: "agent-adriana" },
    );
    const customerReply = messageRepo.seedText(conversation.id, "Buenas tardes no estoy en casa");

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-agent-started",
      messages: [customerReply],
    });

    expect(whatsappSender.sent).toHaveLength(0);
    const refreshed = await caseRepo.findById(openCase.case.id);
    expect(refreshed?.case.status).toBe("HUMAN_ACTIVE");
  });

  it("activa el Circuit Breaker y escala a triage con MAX_CLARIFY_ATTEMPTS_EXCEEDED si el bot ya había pedido aclaración", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();

    // 1. Simular que el bot ya envió una aclaración previa
    messageRepo.seedText(
      conversation.id,
      "¡Hola! 👋 ¿En qué te puedo ayudar hoy? ¿Tienes algún inconveniente con tu internet, pagos, o prefieres hablar con un especialista?",
      {
        direction: "outbound",
        author: "ai",
        caption: JSON.stringify({ action: "CLARIFY" }),
      },
    );

    // 2. El cliente responde algo ambiguo que vuelve a dar UNCLEAR
    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "UNCLEAR", intent: "unknown", entities: {}, confidence: 0.2 },
    ]);

    let triageInput: any = null;
    const escalationService = {
      sendToTriage: async (input: any) => {
        triageInput = input;
        return {
          case: {} as any,
          escalation: {} as any,
          customerMessage: "Te estamos transfiriendo con un asesor humano.",
        };
      },
      escalateExistingCase: async () => ({ case: {} as any, escalation: {} as any, customerMessage: "" }),
    } as any;

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      escalationService,
      logger: silentLogger,
    });

    const customerMsg = messageRepo.seedText(conversation.id, "No me funciona nada");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-circuit-breaker-test",
      messages: [customerMsg],
    });

    // Se activó el circuit breaker hacia triage
    expect(triageInput).not.toBeNull();
    expect(triageInput.reason).toBe("MAX_CLARIFY_ATTEMPTS_EXCEEDED");
    expect(triageInput.conversationId).toBe(conversation.id);

    // Se envió la respuesta al cliente sin entrar en bucle de clarificación
    const lastSent = whatsappSender.sent[whatsappSender.sent.length - 1];
    expect(lastSent?.body).toBe("Te estamos transfiriendo con un asesor humano.");
  });

  it("no confunde una foto general o de televisión con un comprobante e interpreta correctamente la solicitud de soporte", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "support.internet",
        entities: { problemDescription: "internet lento" },
        confidence: 0.95,
      },
    ]);

    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: false,
      amount: undefined,
      reference: undefined,
      date: undefined,
      description: "foto de televisor encendido en habitación",
    });

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      logger: silentLogger,
    });

    const imgMsg = messageRepo.seedText(conversation.id, "", { type: "image", mediaId: "media-tv" });
    const textMsg1 = messageRepo.seedText(conversation.id, "Porfavor para que me ayude con el internet");
    const textMsg2 = messageRepo.seedText(conversation.id, "Está más lento que la otra vez");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-non-receipt-img",
      messages: [imgMsg, textMsg1, textMsg2],
    });

    // 1. NO debe enviar el mensaje de verificación de pago
    for (const sent of whatsappSender.sent) {
      expect(sent.body).not.toContain("Estamos verificando tu pago");
    }

    // 2. Debe haber creado un caso de SUPPORT_INTERNET, NO de BILLING_BALANCE
    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("SUPPORT_INTERNET");
  });

  it("reconoce comprobante de pago con foto y texto 'Pago realizado' derivando a Cartera y silenciando el bot", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();

    let escalatedReason: string | null = null;
    const escalationService = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedReason = input.reason;
        return { customerMessage: "" };
      },
      sendToTriage: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const fakeAi = new FakeAIProvider();
    // Simulamos que el OCR visual no extrajo monto explícito, pero la foto vino con 'Pago realizado'
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: true,
      amount: undefined,
      reference: undefined,
      date: undefined,
      description: "depósito bancario",
    });

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        { type: "NEW_INTENT", intent: "billing.record_payment", entities: {}, confidence: 0.95 },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService,
      logger: silentLogger,
    });

    const textMsg1 = messageRepo.seedText(conversation.id, "Pago realizado");
    const imgMsg = messageRepo.seedText(conversation.id, "", { type: "image", mediaId: "media-receipt" });
    const textMsg2 = messageRepo.seedText(conversation.id, "Buenos dias");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-payment-submission",
      messages: [textMsg1, imgMsg, textMsg2],
    });

    // 1. Debe haber enviado el mensaje fijo de confirmación de pago recibido
    const lastSent = whatsappSender.sent[whatsappSender.sent.length - 1];
    expect(lastSent?.body).toContain("¡Recibido, gracias! 🙌 Estamos verificando tu comprobante de pago");

    // 2. Debe haber creado el caso en BILLING_BALANCE
    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("BILLING_BALANCE");

    // 3. Debe haberse escalado
    expect(escalatedReason).toContain("Comprobante de pago");

    // 4. La automatización del bot debe estar DESACTIVADA para que no responda con consultas de saldo
    const autoState = await caseRepo.getAutomationState(cases[0]!.id);
    expect(autoState?.enabled).toBe(false);
  });

  it("deriva a cartera una foto de comprobante aunque el cliente no escriba nada y la interpretación sea UNCLEAR", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    let escalatedReason: string | null = null;
    const escalationService = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedReason = input.reason;
        return { customerMessage: "" };
      },
      sendToTriage: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: true,
      amount: 21.55,
      reference: undefined,
      date: undefined,
      description: "comprobante de transferencia Banco Pichincha",
    });

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        { type: "UNCLEAR", intent: "unknown", entities: {}, confidence: 0.2 },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService,
      logger: silentLogger,
    });

    const imgMsg = messageRepo.seedText(conversation.id, "", { type: "image", mediaId: "media-pichincha" });
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-receipt-image-only",
      messages: [imgMsg],
    });

    const lastSent = whatsappSender.sent[whatsappSender.sent.length - 1];
    expect(lastSent?.body).toContain("Estamos verificando tu comprobante de pago");
    expect(lastSent?.body).not.toContain("¿En qué te puedo ayudar");

    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("BILLING_BALANCE");
    expect(escalatedReason).toContain("Comprobante de pago");
    const autoState = await caseRepo.getAutomationState(cases[0]!.id);
    expect(autoState?.enabled).toBe(false);
  });

  it("si el cliente envió una foto en los últimos 30 min y luego manda un punto (.) como bump, reconoce el comprobante y deriva a cartera", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    let escalatedReason: string | null = null;
    const escalationService = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedReason = input.reason;
        return { customerMessage: "" };
      },
      sendToTriage: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const fakeAi = new FakeAIProvider();
    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        { type: "UNCLEAR", intent: "general.inquiry", entities: {}, confidence: 0.3 },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService,
      logger: silentLogger,
    });

    // Simulamos que el cliente envió una imagen previamente (hace 2 minutos)
    messageRepo.seedText(conversation.id, "", {
      type: "image",
      mediaId: "prior-media-1",
      createdAt: new Date(Date.now() - 2 * 60 * 1000),
    });

    // Y ahora el cliente envía un punto (.) como toque de atención
    const dotMsg = messageRepo.seedText(conversation.id, ".");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-dot-bump",
      messages: [dotMsg],
    });

    const lastSent = whatsappSender.sent[whatsappSender.sent.length - 1];
    expect(lastSent?.body).toContain("Estamos verificando tu comprobante de pago");
    expect(lastSent?.body).not.toContain("¡Hola! Buenos días");
    expect(escalatedReason).toContain("Comprobante de pago adjunto");
  });

  it("cuando el cliente envía un punto citando un comprobante previo (replyTo), enriquece el texto y deriva a cartera", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    let escalatedReason: string | null = null;
    const escalationService = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedReason = input.reason;
        return { customerMessage: "" };
      },
      sendToTriage: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const fakeAi = new FakeAIProvider();
    let capturedAiText = "";
    const interpretationProvider = {
      interpretMessage: async (input: { text: string }) => {
        capturedAiText = input.text;
        return {
          type: "NEW_INTENT" as const,
          intent: "billing.record_payment",
          entities: { isReceipt: true },
          confidence: 0.95,
        };
      },
    };

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService,
      logger: silentLogger,
    });

    const priorImg = messageRepo.seedText(conversation.id, "", {
      type: "image",
      externalId: "ext-photo-1",
      mediaId: "prior-media-1",
    });

    const replyMsg = messageRepo.seedText(conversation.id, ".", {
      replyToExternalId: "ext-photo-1",
      replyToMessageId: priorImg.id,
      replyTo: {
        id: priorImg.id,
        author: "customer",
        body: "",
        type: "image",
      },
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-quoted-receipt",
      messages: [replyMsg],
    });

    expect(capturedAiText).toContain("[En respuesta a mensaje de cliente: \"foto/comprobante\"]");
    const lastSent = whatsappSender.sent[whatsappSender.sent.length - 1];
    expect(lastSent?.body).toContain("Estamos verificando tu comprobante de pago");
    expect(escalatedReason).toContain("Comprobante de pago adjunto");
  });

  it("prioriza soporte técnico (support.internet) cuando el cliente reporta que no tiene internet aunque adjunte comprobante de pago", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "support.internet",
        entities: { paymentReported: true, amount: 20 },
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const textMsg = messageRepo.seedText(conversation.id, "No tengo internet, pero ya pague en la mañana el servicio");
    const imgMsg = messageRepo.seedText(conversation.id, "", { type: "image", mediaId: "media-receipt-1" });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-support-with-payment",
      messages: [textMsg, imgMsg],
    });

    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("SUPPORT_INTERNET");
  });

  it("procesa y analiza archivos de video incorporando su descripción al contexto de interpretación", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    let textReceivedByAi = "";
    const interpretationProvider = {
      interpretMessage: async (input: { text: string }) => {
        textReceivedByAi = input.text;
        return {
          type: "NEW_INTENT" as const,
          intent: "support.internet",
          entities: { answer: "luces rojas" },
          confidence: 0.95,
        };
      },
    };

    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async (_url, mime) => {
      expect(mime).toBe("video/mp4");
      return {
        isReceipt: false,
        description: "video de router con luces rojas en LOS",
      };
    };

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      logger: silentLogger,
    });

    const videoMsg = messageRepo.seedText(conversation.id, "Miren cómo está el router", {
      type: "video",
      mediaId: "video-router-1",
      mimeType: "video/mp4",
      caption: "Miren cómo está el router",
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-video-analysis",
      messages: [videoMsg],
    });

    expect(textReceivedByAi).toContain("[Adjunto video: video de router con luces rojas en LOS]");
    expect(textReceivedByAi).toContain("Miren cómo está el router");
    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("SUPPORT_INTERNET");
  });

  it("silencia el bot si el caso está asignado a un agente humano y el cliente vuelve a escribir", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    const { case: existingCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: "dept-support",
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    // Simulamos que el caso fue asignado a un agente humano
    await caseRepo.setAssignedAgent(existingCase.id, "agent-adriana");
    await caseRepo.applyTransition({
      caseId: existingCase.id,
      expectedCaseVersion: 1,
      expectedWorkflowVersion: 1,
      status: "HUMAN_ACTIVE",
      context: existingCase.context,
      currentState: "HUMAN_DIRECT",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, existingCase.id);

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "support.internet",
        entities: {},
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const clientMsg = messageRepo.seedText(conversation.id, "Buenas tardes no estoy en casa");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-human-assigned",
      messages: [clientMsg],
    });

    // El bot NO debe haber respondido porque el caso está asignado a un agente
    expect(whatsappSender.sent).toHaveLength(0);
    const autoState = await caseRepo.getAutomationState(existingCase.id);
    expect(autoState?.enabled).toBe(false);
  });

  it("permite que el bot responda si el caso previo fue completado o resuelto", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    const { case: completedCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: "dept-support",
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "RESOLVED",
      expiresAt: null,
    });

    // Caso resuelto anteriormente
    await caseRepo.setAssignedAgent(completedCase.id, "agent-adriana");
    await caseRepo.applyTransition({
      caseId: completedCase.id,
      expectedCaseVersion: 1,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: completedCase.context,
      currentState: "RESOLVED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "support.internet",
        entities: {},
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const newClientMsg = messageRepo.seedText(conversation.id, "Hola, se cayó mi internet de nuevo");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-completed-case",
      messages: [newClientMsg],
    });

    // Al estar resuelto el caso anterior, el bot SÍ puede atender la nueva consulta
    expect(whatsappSender.sent.length).toBeGreaterThan(0);
  });

  it("si el cliente menciona pago pero no adjunta comprobante visual, no acusa recibo falso y solicita la foto o comprobante", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "NEW_INTENT", intent: "billing.record_payment", entities: {}, confidence: 0.95 },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const textOnlyMsg = messageRepo.seedText(conversation.id, "ya pagué el servicio");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-no-receipt-text",
      messages: [textOnlyMsg],
    });

    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("foto o captura del comprobante");
    expect(whatsappSender.sent[0]!.body).not.toContain("¡Recibido, gracias!");

    const convCases = await caseRepo.listByConversation(conversation.id);
    expect(convCases).toHaveLength(1);
    expect(convCases[0]!.status).toBe("WAITING_USER");
  });

  it("permite que el bot responda inmediatamente si el mensaje previo fue una plantilla o campaña (agentId: null)", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "📋 [Plantilla: recordatorio_pago_v1] Bienvenido a un nuevo mes...",
      agentId: null,
      caption: "template:recordatorio_pago_v1",
    });

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "billing.balance",
        entities: {},
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const newClientMsg = messageRepo.seedText(
      conversation.id,
      "Buenas tardes me ayuda con el valor a cancelar",
    );

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-template-reply",
      messages: [newClientMsg],
    });

    expect(whatsappSender.sent.length).toBeGreaterThan(0);
  });

  it("responde cordialmente con agradecimiento post-cierre sin crear casos nuevos cuando el cliente agradece o confirma servicio", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    // 1. Caso previo completado de soporte técnico
    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: { client: { nationalId: "0102030405", fullName: "Cliente" } } },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    // 2. Cliente escribe minutos/horas después agradeciendo que ya le funcionó el internet
    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isClosing: true, isThankYou: true },
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const thankMsg = messageRepo.seedText(conversation.id, "muchas gracias amigo, ya me funcionó el internet");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-thank-you-post-close",
      messages: [thankMsg],
    });

    // Verificaciones:
    // 1. Debe haber enviado una respuesta cordial reconociendo el soporte resuelto
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Con mucho gusto!");
    expect(whatsappSender.sent[0]!.body).not.toContain("¿En qué te podemos ayudar hoy? Puedes consultarnos sobre nuestros planes");

    // 2. NO debe haber creado un nuevo caso en la base de datos
    const allCases = await caseRepo.listByConversation(conversation.id);
    expect(allCases).toHaveLength(1); // Sólo el caso original completado
    expect(allCases[0]!.status).toBe("COMPLETED");

    // 3. activeCaseId debe permanecer null
    const convAfter = await conversationRepo.findById(conversation.id);
    expect(convAfter?.activeCaseId).toBeNull();
  });

  it("reconoce modismos y erratas coloquiales (ej. 'muchas grasias ya valio el internet') como confirmación de servicio post-cierre", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;
    const conversation = conversationRepo.createOpen();

    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    // La IA analiza semánticamente el mensaje contextual y detecta agradecimiento / confirmación de servicio
    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isThankYou: true, serviceConfirmed: true, isClosing: true },
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const colloquialMsg = messageRepo.seedText(conversation.id, "muchas grasias ya valio el internet");

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-colloquial-thank-you",
      messages: [colloquialMsg],
    });

    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Con mucho gusto!");

    const allCases = await caseRepo.listByConversation(conversation.id);
    expect(allCases).toHaveLength(1);
    expect(allCases[0]!.status).toBe("COMPLETED");
  });

  it("evita bucle post-cierre cuando el cliente envía varios emojis 👍, stickers o confirmaciones repetidas tras cerrar el caso", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "resolved" });

    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    // Agente humano confirmó pago y cerró caso
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "Tu pago ha sido registrado correctamente. ¡Muchas gracias!",
      status: "sent",
    });
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "system",
      body: "🔒 Caso completado por Aracely Novillo • Motivo: Resuelto",
      status: "sent",
    });

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isThankYou: true, isClosing: true, isCourtesy: true },
        confidence: 0.95,
      },
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isThankYou: true, isClosing: true, isCourtesy: true },
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    // 1. Cliente envía primer 👍 -> NLU interpreta semánticamente y responde una sola vez de forma natural
    const thumb1 = messageRepo.seedText(conversation.id, "👍");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-thumb-1",
      messages: [thumb1],
    });
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Con mucho gusto!");

    // 2. Cliente envía segundo 👍 -> post-close ack ya enviado, silencio absoluto
    const thumb2 = messageRepo.seedText(conversation.id, "👍");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-thumb-2",
      messages: [thumb2],
    });
    expect(whatsappSender.sent).toHaveLength(1);

    // 3. Cliente envía un sticker -> post-close ack ya enviado, silencio absoluto
    const stickerMsg = messageRepo.seedText(conversation.id, "[sticker]", { type: "sticker" });
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-sticker-3",
      messages: [stickerMsg],
    });
    expect(whatsappSender.sent).toHaveLength(1);

    // 4. Cliente envía "ok gracias" -> tampoco debe repetir la despedida en bucle
    const ackText = messageRepo.seedText(conversation.id, "ok gracias");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-ack-4",
      messages: [ackText],
    });
    expect(whatsappSender.sent).toHaveLength(1);
  });

  it("interpreta semánticamente un sticker post-cierre en primera instancia y responde con despedida natural única", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "resolved" });

    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "system",
      body: "🔒 Caso completado por Aracely Novillo • Motivo: Resuelto",
      status: "sent",
    });

    let receivedTextInNLU = "";
    const interpretationProvider = {
      interpretMessage: async (input: { text: string }) => {
        receivedTextInNLU = input.text;
        return {
          type: "CANCEL" as const,
          intent: "general.inquiry",
          entities: { isClosing: true, isCourtesy: true, isThankYou: true },
          confidence: 0.95,
        };
      },
    } as any;

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const stickerMsg = messageRepo.seedText(conversation.id, "[sticker]", { type: "sticker" });
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-sticker-first",
      messages: [stickerMsg],
    });

    expect(receivedTextInNLU).toBe("[Sticker enviado por el cliente]");
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Con mucho gusto!");

    // Sticker subsecuente -> silencio absoluto
    const stickerMsg2 = messageRepo.seedText(conversation.id, "[sticker]", { type: "sticker" });
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-sticker-second",
      messages: [stickerMsg2],
    });
    expect(whatsappSender.sent).toHaveLength(1);
  });

  it("cuando el cliente envía 'Gracias' y luego 'Ok Gracias' tras cerrar el caso, la IA despide una sola vez sin repetir plantilla ni bucle", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "resolved" });

    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    // Mensaje previo del asesor confirmando el pago y cierre del caso
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "Tu pago ha sido registrado correctamente. ¡Muchas gracias!",
      status: "sent",
    });
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "system",
      body: "🔒 Caso completado por Aracely Novillo • Motivo: Resuelto",
      status: "sent",
    });

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isThankYou: true, isClosing: true },
        confidence: 0.95,
      },
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isThankYou: true, isClosing: true },
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    // 1. Cliente envía 'Gracias' -> responde una sola vez de forma cordial y natural
    const msg1 = messageRepo.seedText(conversation.id, "Gracias");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-gracias-1",
      messages: [msg1],
    });
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Con mucho gusto!");
    expect(whatsappSender.sent[0]!.body).not.toContain("Tu pago quedó registrado correctamente");

    // 2. Cliente envía 'Ok Gracias' -> silencio absoluto, no repite el mensaje ni genera bucle
    const msg2 = messageRepo.seedText(conversation.id, "Ok Gracias");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-ok-gracias-2",
      messages: [msg2],
    });
    expect(whatsappSender.sent).toHaveLength(1);
  });

  it("reconoce foto de comprobante con texto 'Me ayuda registrando el pago por favor' aunque el OCR falle, derivando a cartera", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();

    // extractReceiptData falla o devuelve vacío (simulando timeout u OCR no disponible)
    const extractReceiptData = {
      execute: async () => ({}),
    } as any;

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "billing.record_payment",
        entities: {},
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const imgMsg = messageRepo.seedText(
      conversation.id,
      "Bertha Mercedes Espin Buce\n1705193025\nMe ayuda registrando el pago por favor!",
      { type: "image", mediaId: "media-produbanco-receipt" }
    );

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-produbanco-receipt",
      messages: [imgMsg],
    });

    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Recibido, gracias!");
    expect(whatsappSender.sent[0]!.body).not.toContain("por favor envíanos una foto");

    const convCases = await caseRepo.listByConversation(conversation.id);
    expect(convCases).toHaveLength(1);
    expect(convCases[0]!.status).toBe("NEW");
  });

  it("activa el circuit breaker y no repite la solicitud de comprobante si el cliente responde sin adjuntar imagen", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();

    // Caso previo en WAITING_USER_RECEIPT y el bot ya le había solicitado la foto
    const { case: activeCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "WAITING_USER_RECEIPT",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, activeCase.id);

    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "ai",
      body: "Para poder verificar y registrar tu pago en el sistema, por favor envíanos una foto o captura del comprobante de transferencia o depósito bancario.",
      status: "sent",
    });

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "CONTINUE",
        intent: "billing.record_payment",
        entities: {},
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const clientMsg = messageRepo.seedText(conversation.id, "Aquí tiene el comprobante..");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-circuit-breaker-receipt",
      messages: [clientMsg],
    });

    // Verificaciones:
    // 1. Debe responder derivando a un asesor humano, NUNCA repitiendo la misma plantilla
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("asesor");
    expect(whatsappSender.sent[0]!.body).not.toContain("por favor envíanos una foto o captura");
  });

  it("tras notificación automática de campaña en conversación cerrada, un agradecimiento semántico guarda silencio, no crea caso de cuentas bancarias y mantiene la conversación cerrada", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "closed" });

    // Campaña con cuentas bancarias y luego campaña de aviso de suspensión
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "Puede realizar su pago en Banco Pichincha o Produbanco.",
      caption: "template:aviso_cuentas_pago",
      status: "sent",
    });
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "Estimado/a cliente, la orden de suspensión de su servicio ya ha sido emitida.",
      caption: "template:aviso_suspension",
      status: "sent",
    });

    let capturedInput: Record<string, unknown> | null = null;
    const interpretationProvider = {
      interpretMessage: async (input: Record<string, unknown>) => {
        capturedInput = input;
        return {
          type: "CANCEL" as const,
          intent: "billing.payment_methods", // incluso si NLU arrastra intent de facturación junto al cierre
          entities: { isClosing: true, isThankYou: true, isCourtesy: true },
          confidence: 0.95,
        };
      },
    } as any;

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const msg = messageRepo.seedText(conversation.id, "Ok gracias");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-post-campaign-ack",
      messages: [msg],
    });

    expect(capturedInput).not.toBeNull();
    expect((capturedInput as any).conversationStatus).toBe("closed");
    expect((capturedInput as any).lastOutboundWasTemplate).toBe(true);
    expect((capturedInput as any).recentMessages[0].author).toBe("system_notification");
    expect((capturedInput as any).recentMessages[0].body).toContain(
      "[Notificación/Campaña automática enviada al cliente]",
    );

    // Silencio absoluto, sin crear casos ni responder sobre cuentas bancarias
    expect(whatsappSender.sent).toHaveLength(0);
    expect(await caseRepo.listByConversation(conversation.id)).toHaveLength(0);

    const updatedConv = await conversationRepo.findById(conversation.id);
    expect(updatedConv?.status).toBe("closed");

    // También debe aplicar a campañas de otros flujos (ej. soporte o ventas) sin arrastrar su intent
    const convSupport = conversationRepo.createOpen({ status: "closed" });
    await messageRepo.insertOutbound({
      conversationId: convSupport.id,
      author: "agent",
      body: "Aviso técnico: realizaremos mantenimiento programado en tu sector esta madrugada.",
      caption: "template:aviso_mantenimiento",
      status: "sent",
    });

    const supportCampaignProvider = new QueuedInterpretationProvider([
      {
        type: "CANCEL",
        intent: "support.internet",
        entities: { isClosing: true, isThankYou: true, isCourtesy: true },
        confidence: 0.95,
      },
    ]);

    const useCaseSupport = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: supportCampaignProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const ackSupport = messageRepo.seedText(convSupport.id, "Enterado, gracias por avisar");
    await useCaseSupport.execute({
      conversationId: convSupport.id,
      correlationId: "corr-post-campaign-support-ack",
      messages: [ackSupport],
    });

    expect(whatsappSender.sent).toHaveLength(0);
    expect(await caseRepo.listByConversation(convSupport.id)).toHaveLength(0);
    expect((await conversationRepo.findById(convSupport.id))?.status).toBe("closed");
  });

  it("si el cliente plantea una nueva consulta real en una conversación cerrada, la reabre a 'open' al activar el caso", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "closed" });

    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "Estimado/a cliente, su servicio presenta una factura pendiente.",
      caption: "template:aviso_suspension",
      status: "sent",
    });

    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "NEW_INTENT",
        intent: "support.internet",
        entities: {},
        confidence: 0.95,
      },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const msg = messageRepo.seedText(conversation.id, "No tengo internet desde ayer");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-reopen-closed-real-query",
      messages: [msg],
    });

    expect(whatsappSender.sent).toHaveLength(1);
    const updatedConv = await conversationRepo.findById(conversation.id);
    expect(updatedConv?.status).toBe("open");
    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("SUPPORT_INTERNET");
  });

  it("diferencia [unsupported] de texto del cliente, usa contexto para catalogar (Facturación) y escala sin pedir reenvío", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentRepo,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const billingDept = await departmentRepo.findBySlug("billing");
    const conversation = conversationRepo.createOpen();

    messageRepo.seedText(conversation.id, "Ok. Gracias");
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "¡Buenos días! Quedamos pendientes del depósito para el lunes, por favor.",
      status: "sent",
    });

    let triageInput: {
      conversationId: string;
      reason: string;
      departmentId?: string | null;
      workflowType?: string;
    } | null = null;

    const escalationService = {
      sendToTriage: async (input: {
        conversationId: string;
        reason: string;
        departmentId?: string | null;
        workflowType?: string;
      }) => {
        triageInput = input;
        return {
          case: {} as never,
          escalation: {} as never,
          customerMessage:
            "¡Recibido, gracias! 🙌 Un asesor de nuestro equipo está revisando tu mensaje y te atenderá por aquí mismo en breve.",
        };
      },
      escalateExistingCase: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    let capturedAiInput: InterpretMessageInput | null = null;
    const interpretationProvider: InterpretationPort = {
      interpretMessage: async (input) => {
        capturedAiInput = input;
        return {
          type: "REQUEST_HUMAN",
          intent: "billing.record_payment",
          entities: {},
          confidence: 0.9,
        };
      },
    };

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      escalationService,
      logger: silentLogger,
    });

    const msgThanks = messageRepo.seedText(conversation.id, "Gracias");
    const msgUnsupported = messageRepo.seedText(conversation.id, "[unsupported]", {
      type: "unsupported",
      caption: "Mensaje temporalmente no sincronizado",
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-unsupp-context-billing",
      messages: [msgThanks, msgUnsupported],
    });

    expect(capturedAiInput).not.toBeNull();
    expect(capturedAiInput!.text).toContain("Gracias");
    expect(capturedAiInput!.text).toContain(
      "[El cliente envió un archivo o imagen en WhatsApp no visible aquí]",
    );
    expect(capturedAiInput!.text).not.toContain("[Unsupported message]");
    expect(triageInput).not.toBeNull();
    expect(triageInput!.departmentId).toBe(billingDept!.id);
    expect(triageInput!.workflowType).toBe("BILLING_BALANCE");
    expect(triageInput!.reason).toContain("MEDIA_UNAVAILABLE");
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).not.toMatch(/reenví|ver una vez|zernio/i);
  });

  it("si tras revisar el contexto la intención con [unsupported] sigue ambigua, deriva a departamento General", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    let triageInput: {
      conversationId: string;
      reason: string;
      departmentId?: string | null;
      workflowType?: string;
    } | null = null;

    const escalationService = {
      sendToTriage: async (input: {
        conversationId: string;
        reason: string;
        departmentId?: string | null;
        workflowType?: string;
      }) => {
        triageInput = input;
        return {
          case: {} as never,
          escalation: {} as never,
          customerMessage:
            "¡Recibido, gracias! 🙌 Un asesor de nuestro equipo está revisando tu mensaje y te atenderá por aquí mismo en breve.",
        };
      },
      escalateExistingCase: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "UNCLEAR", intent: "unknown", entities: {}, confidence: 0.2 },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      escalationService,
      logger: silentLogger,
    });

    const msgUnsupported = messageRepo.seedText(conversation.id, "[unsupported]", {
      type: "unsupported",
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-unsupp-ambiguous-general",
      messages: [msgUnsupported],
    });

    expect(triageInput).not.toBeNull();
    expect(triageInput!.departmentId).toBeNull();
    expect(triageInput!.workflowType).toBeUndefined();
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).not.toMatch(/reenví|no entend/i);
  });

  it("si llega un [unsupported] suelto en conversación resuelta con historial viejo de Facturación, pide contexto sin derivar y permite procesar el siguiente mensaje de Soporte", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    await conversationRepo.setStatus(conversation.id, "resolved");
    messageRepo.seedText(conversation.id, "Adjunto el comprobante de pago de mi factura");

    let triageCalled = false;
    const escalationService = {
      sendToTriage: async () => {
        triageCalled = true;
        return { case: {} as never, escalation: {} as never, customerMessage: "" };
      },
      escalateExistingCase: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const interpretationProvider = new QueuedInterpretationProvider([
      { type: "CANCEL", intent: "general.inquiry", entities: {}, confidence: 0.95 },
      { type: "NEW_INTENT", intent: "support.internet", entities: { issue: "sin internet" }, confidence: 0.98 },
    ]);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      escalationService,
      logger: silentLogger,
    });

    const msgUnsupported = messageRepo.seedText(conversation.id, "[unsupported]", {
      type: "unsupported",
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-unsupp-closed-1",
      messages: [msgUnsupported],
    });

    expect(triageCalled).toBe(false);
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¿Nos ayudas escribiéndonos brevemente en qué te podemos ayudar?");

    const msgSupport = messageRepo.seedText(conversation.id, "Buen día estamos sin internet");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-unsupp-closed-2",
      messages: [msgSupport],
    });

    const createdCases = await caseRepo.listByConversation(conversation.id);
    expect(createdCases).toHaveLength(1);
    expect(createdCases[0]!.workflowType).toBe("SUPPORT_INTERNET");
    const supportDept = await departmentResolver.resolveDepartmentId("SUPPORT_INTERNET");
    expect(createdCases[0]!.departmentId).toBe(supportDept);
  });

  it("si llega un stub unsupported en el mismo lote junto con una imagen real válida, ignora el stub y procesa la imagen", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    let aiText = "";
    const interpretationProvider: InterpretationPort = {
      interpretMessage: async (input) => {
        aiText = input.text;
        return {
          type: "NEW_INTENT",
          intent: "billing.record_payment",
          entities: {},
          confidence: 0.95,
        };
      },
    };
    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: true,
      description: "comprobante válido de Banco Pichincha",
    });

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      logger: silentLogger,
    });

    const stubMsg = messageRepo.seedText(conversation.id, "[unsupported]", { type: "unsupported" });
    const validImg = messageRepo.seedText(conversation.id, "", {
      type: "image",
      mediaId: "media-valid-1",
      mimeType: "image/jpeg",
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-unsupp-with-valid-media",
      messages: [stubMsg, validImg],
    });

    expect(aiText).not.toContain("no visible aquí");
    expect(aiText).toContain("comprobante válido de Banco Pichincha");
  });

  it("comprobante visual completo en conversación RESUELTA (incluso si el LLM marca isClosing/isThankYou) reabre la conversación y deriva a Facturación sin auto-registrar ni enviar CLOSING_ACKNOWLEDGMENT", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentRepo,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      gateway,
    } = scenario;

    const billingDept = (await departmentRepo.findBySlug("billing"))!;
    const conversation = conversationRepo.createOpen({ status: "resolved", activeCaseId: null });

    // Caso previo resuelto el mes pasado
    await messageRepo.insertOutbound({
      conversationId: conversation.id,
      author: "agent",
      body: "¡Hola Jacqueline! Tu pago ha sido registrado correctamente. ¡Muchas gracias!",
      status: "sent",
    });

    const escalatedCalls: Array<{ caseId: string; reason: string }> = [];
    const escalationServiceMock = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedCalls.push(input);
        return {
          case: {} as never,
          escalation: {} as never,
          customerMessage: "¡Recibido!",
        };
      },
      sendToTriage: async () => {
        throw new Error("no esperado");
      },
    };

    // Incluso si el LLM devuelve flags de cortesía/cierre por el historial resuelto
    const interpretationProvider = new QueuedInterpretationProvider([
      {
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isClosing: true, isThankYou: true, isCourtesy: true },
        confidence: 0.9,
      },
    ]);

    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: true,
      amount: 17.5,
      reference: "45397019",
      date: "2026-12-01",
      description: "comprobante transferencia Banco Pichincha $17.50",
    });

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService: escalationServiceMock as never,
      logger: silentLogger,
    });

    const receiptImg = messageRepo.seedText(
      conversation.id,
      "Jacqueline Fernanda Orellana Bustos 1714017066",
      {
        type: "image",
        mediaId: "media-receipt-dic",
        mimeType: "image/jpeg",
        caption: "Jacqueline Fernanda Orellana Bustos 1714017066",
      },
    );

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-receipt-resolved-conv",
      messages: [receiptImg],
    });

    const convAfter = await conversationRepo.findById(conversation.id);
    expect(convAfter?.status).toBe("open");

    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases).toHaveLength(1);
    expect(cases[0]!.workflowType).toBe("BILLING_BALANCE");
    expect(cases[0]!.departmentId).toBe(billingDept.id);
    expect(cases[0]!.context.workflowType).toBe("BILLING_BALANCE");
    if (cases[0]!.context.workflowType === "BILLING_BALANCE") {
      expect(cases[0]!.context.data.payment?.amount).toBe(17.5);
      expect(cases[0]!.context.data.payment?.reference).toBe("45397019");
      expect(cases[0]!.context.data.payment?.status).toBe("PENDING");
      expect(cases[0]!.context.data.client?.nationalId).toBe("1714017066");
    }

    expect(gateway.actionsCalledFor("RECORD_PAYMENT")).toBe(0);
    expect(escalatedCalls).toHaveLength(1);
    expect(escalatedCalls[0]?.caseId).toBe(cases[0]!.id);
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("Estamos verificando tu comprobante de pago de $17,50");
    expect(whatsappSender.sent[0]!.body).not.toContain("ha sido registrado correctamente");
  });

  it("comprobante visual completo en caso activo WAITING_USER_RECEIPT también deriva a Facturación sin llamar RECORD_PAYMENT (Opción A)", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentRepo,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      gateway,
    } = scenario;

    const billingDept = departmentRepo.seed({ slug: "facturacion", name: "Facturación" });
    const conversation = conversationRepo.createOpen({ status: "open" });
    const { case: existingCase, workflowInstance } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: billingDept.id,
      context: {
        workflowType: "BILLING_BALANCE",
        data: { purpose: "record_payment", client: { nationalId: "1714017066", fullName: "Jacqueline" } },
      },
      initialState: "WAITING_USER_RECEIPT",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await caseRepo.applyTransition({
      caseId: existingCase.id,
      expectedCaseVersion: existingCase.version,
      expectedWorkflowVersion: workflowInstance.version,
      status: "WAITING_USER",
      context: existingCase.context,
      currentState: "WAITING_USER_RECEIPT",
      expiresAt: existingCase.expiresAt,
    });
    await conversationRepo.setActiveCaseId(conversation.id, existingCase.id);

    const escalatedCalls: Array<{ caseId: string; reason: string }> = [];
    const escalationServiceMock = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedCalls.push(input);
        return { case: {} as never, escalation: {} as never, customerMessage: "¡Recibido!" };
      },
      sendToTriage: async () => {
        throw new Error("no esperado");
      },
    };

    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: true,
      amount: 17.5,
      reference: "45397019",
      date: "2026-12-01",
    });

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        {
          type: "ANSWER",
          intent: "billing.record_payment",
          entities: {},
          confidence: 0.95,
        },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService: escalationServiceMock as never,
      logger: silentLogger,
    });

    const receiptImg = messageRepo.seedText(conversation.id, "", {
      type: "image",
      mediaId: "media-receipt-active",
      mimeType: "image/jpeg",
    });

    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-receipt-active-case",
      messages: [receiptImg],
    });

    expect(gateway.actionsCalledFor("RECORD_PAYMENT")).toBe(0);
    expect(escalatedCalls).toHaveLength(1);
    expect(escalatedCalls[0]?.caseId).toBe(existingCase.id);
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("Estamos verificando tu comprobante de pago de $17,50");
  });

  it("saludo de apertura ('Buenos días') en conversación resuelta recientemente reabre la conversación aunque el NLU marque isCourtesy/CANCEL", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "resolved" });
    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        {
          type: "CANCEL",
          intent: "general.inquiry",
          entities: { isClosing: true, isCourtesy: true },
          confidence: 0.9,
        },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const greetingMsg = messageRepo.seedText(conversation.id, "Buenos días");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-greeting-reopens-recent-close",
      messages: [greetingMsg],
    });

    const updatedConv = await conversationRepo.findById(conversation.id);
    expect(updatedConv?.status).toBe("open");
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).not.toContain("¡Con mucho gusto!");
  });

  it("reporte de envío de pago con 'gracias' en conversación resuelta reabre y solicita comprobante sin confirmar pago", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "resolved" });
    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        {
          type: "CANCEL",
          intent: "general.inquiry",
          entities: { isClosing: true, isThankYou: true, isCourtesy: true },
          confidence: 0.95,
        },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const msg = messageRepo.seedText(
      conversation.id,
      "Buenos días ahí le envío el pago del internet gracias",
    );
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-payment-intent-with-thanks",
      messages: [msg],
    });

    const updatedConv = await conversationRepo.findById(conversation.id);
    expect(updatedConv?.status).toBe("open");
    const cases = await caseRepo.listByConversation(conversation.id);
    const activeBilling = cases.find((c) => c.status === "WAITING_USER");
    expect(activeBilling).toBeDefined();
    expect(activeBilling?.workflowType).toBe("BILLING_BALANCE");
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("comprobante");
    expect(whatsappSender.sent[0]!.body).not.toContain("pago ha sido registrado");
  });

  it("'bueno gracias' tras cierre reciente mantiene la conversación resuelta, envía despedida y limpia no leídos", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen({ status: "resolved" });
    await conversationRepo.incrementUnreadCount(conversation.id);
    const { case: prevCase } = await caseRepo.create({
      conversationId: conversation.id,
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: prevCase.id,
      expectedCaseVersion: prevCase.version,
      expectedWorkflowVersion: 1,
      status: "COMPLETED",
      context: { ...prevCase.context, closeReason: "RESOLVED" },
      currentState: "COMPLETED",
      expiresAt: null,
    });
    await conversationRepo.setActiveCaseId(conversation.id, null);

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        {
          type: "CANCEL",
          intent: "general.inquiry",
          entities: { isClosing: true, isThankYou: true, isCourtesy: true },
          confidence: 0.95,
        },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      logger: silentLogger,
    });

    const msg = messageRepo.seedText(conversation.id, "bueno gracias");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-bueno-gracias-recent-close",
      messages: [msg],
    });

    const updatedConv = await conversationRepo.findById(conversation.id);
    expect(updatedConv?.status).toBe("resolved");
    expect(updatedConv?.unreadCount).toBe(0);
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).toContain("¡Con mucho gusto!");
    expect(await caseRepo.listByConversation(conversation.id)).toHaveLength(1);
  });

  it("no clasifica como comprobante de pago una foto de router con luz roja seguida de un audio (aunque falle la transcripción o sea consulta general)", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      advanceCase,
      departmentResolver,
      arbitrationService,
      engine,
      composeReply,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    let escalatedReason: string | null = null;
    const escalationService = {
      escalateExistingCase: async (input: { caseId: string; reason: string }) => {
        escalatedReason = input.reason;
        return { customerMessage: "" };
      },
      sendToTriage: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const fakeAi = new FakeAIProvider();
    fakeAi.extractReceiptImpl = async () => ({
      isReceipt: false,
      description: "router con luz roja LOS parpadeando",
    });
    fakeAi.transcribeAudio = async () => {
      throw new Error("audio download timeout");
    };

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        {
          type: "NEW_INTENT",
          intent: "support.internet",
          entities: {},
          confidence: 0.9,
        },
        {
          type: "UNCLEAR",
          intent: "general.inquiry",
          entities: {},
          confidence: 0.4,
        },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio: new TranscribeAudioUseCase(fakeAi),
      extractReceiptData: new ExtractReceiptDataUseCase(fakeAi),
      escalationService,
      logger: silentLogger,
    });

    // 1. Cliente envía foto del router con foco rojo
    const routerImg = messageRepo.seedText(conversation.id, "", {
      type: "image",
      mediaId: "router-red-light-1",
    });
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-router-img",
      messages: [routerImg],
    });

    // 2. Cliente envía audio explicando el problema (simula fallo de transcripción)
    const audioMsg = messageRepo.seedText(conversation.id, "", {
      type: "audio",
      mediaId: "audio-red-light-1",
      mimeType: "audio/ogg",
    });
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-router-audio",
      messages: [audioMsg],
    });

    const cases = await caseRepo.listByConversation(conversation.id);
    expect(cases.every((c) => c.workflowType !== "BILLING_BALANCE")).toBe(true);
    expect(escalatedReason ?? "").not.toContain("Comprobante de pago adjunto");
    const sentBodies = whatsappSender.sent.map((m) => m.body).join("\n");
    expect(sentBodies).not.toContain("Estamos verificando tu comprobante de pago");
  });

  it("no hereda motivo human_direct del historial previo ante un saludo puro sin tokens útiles ('Buenas tardes')", async () => {
    const scenario = buildScenario();
    const {
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver,
      arbitrationService,
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
    } = scenario;

    const conversation = conversationRepo.createOpen();
    await messageRepo.insertInbound({
      conversationId: conversation.id,
      externalId: "hist-bank-1",
      body: "Hice un pago realizado en banco equivocado ayer",
    });

    let contextCatalogCalled = false;
    let escalated = false;
    const fakeDepartmentResolver = {
      resolveDepartmentId: (wf: string, intent?: string) =>
        departmentResolver.resolveDepartmentId(wf, intent),
      resolveBestRoutingForContext: async () => {
        contextCatalogCalled = true;
        return {
          id: "route-wrong-bank",
          departmentId: "dept-billing",
          intentKey: "billing.wrong_bank",
          label: "Pago realizado en banco equivocado",
          description: "Pago realizado en banco equivocado",
          workflowType: "GENERAL_INQUIRY",
          handlingMode: "human_direct" as const,
          active: true,
        };
      },
      getDepartmentName: () => "Facturación",
    } as unknown as typeof departmentResolver;

    const escalationService = {
      escalateExistingCase: async () => {
        escalated = true;
        return { customerMessage: "" };
      },
      sendToTriage: async () => ({ customerMessage: "" }),
    } as unknown as EscalationService;

    const useCase = new ProcessBufferedMessagesUseCase({
      caseRepo,
      conversationRepo,
      messageRepo,
      whatsappSender,
      departmentResolver: fakeDepartmentResolver,
      arbitrationService,
      interpretationProvider: new QueuedInterpretationProvider([
        {
          type: "UNCLEAR",
          intent: "general.inquiry",
          entities: {},
          confidence: 0.4,
        },
      ]),
      engine,
      advanceCase,
      composeReply,
      transcribeAudio,
      extractReceiptData,
      escalationService,
      logger: silentLogger,
    });

    const greeting = messageRepo.seedText(conversation.id, "Buenas tardes");
    await useCase.execute({
      conversationId: conversation.id,
      correlationId: "corr-pure-greeting-no-inherit",
      messages: [greeting],
    });

    expect(contextCatalogCalled).toBe(false);
    expect(escalated).toBe(false);
    expect(whatsappSender.sent).toHaveLength(1);
    expect(whatsappSender.sent[0]!.body).not.toContain("derivamos al área");
  });
});