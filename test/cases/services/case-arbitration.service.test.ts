import { describe, expect, it } from "vitest";
import { CaseArbitrationService } from "../../../src/core/modules/cases/application/services/case-arbitration.service";
import type { Interpretation } from "../../../src/core/modules/cases/application/ports/interpretation.port";
import { CaseRepositoryFake } from "../fakes";
import { silentLogger } from "../../support/silent-logger";

function interpretation(overrides: Partial<Interpretation>): Interpretation {
  return { type: "NEW_INTENT", intent: "support.internet", entities: {}, confidence: 0.9, ...overrides };
}

describe("CaseArbitrationService (docs/spec/02_STATE_MACHINE.md §4)", () => {
  it("sin caso activo, intencion clara y de alta confianza -> ACTIVATE sin nada que pausar", async () => {
    const caseRepo = new CaseRepositoryFake();
    const service = new CaseArbitrationService(caseRepo, silentLogger);

    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ intent: "support.internet", confidence: 0.9 }),
    });

    expect(decision).toEqual({
      action: "ACTIVATE",
      workflowType: "SUPPORT_INTERNET",
      resumeCaseId: null,
      pauseCaseId: null,
    });
  });

  it("UNCLEAR siempre resulta en CLARIFY, incluso con un caso activo", async () => {
    const caseRepo = new CaseRepositoryFake();
    const service = new CaseArbitrationService(caseRepo, silentLogger);
    await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ type: "UNCLEAR", confidence: 0.1 }),
    });

    expect(decision).toEqual({ action: "CLARIFY" });
  });

  it("CONTINUE/ANSWER/CONFIRM sobre un caso activo nunca crea uno nuevo", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: active } = await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: active.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const service = new CaseArbitrationService(caseRepo, silentLogger);

    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ type: "ANSWER", intent: "support.internet", confidence: 0.4 }),
    });

    expect(decision).toEqual({ action: "CONTINUE_ACTIVE", caseId: active.id });
  });

  it("cambio de tema con alta confianza pausa el caso activo y activa uno nuevo del otro tipo", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: active } = await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: active.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const service = new CaseArbitrationService(caseRepo, silentLogger);

    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ type: "CHANGE_TOPIC", intent: "billing.balance", confidence: 0.85 }),
    });

    expect(decision).toEqual({
      action: "ACTIVATE",
      workflowType: "BILLING_BALANCE",
      resumeCaseId: null,
      pauseCaseId: active.id,
    });
  });

  it("baja confianza con caso activo continua ese caso (02_STATE_MACHINE §7)", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: active } = await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: active.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const service = new CaseArbitrationService(caseRepo, silentLogger);

    // billing.* exige 0.8; 0.7 no alcanza → no pausa, CONTINUA el caso activo.
    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ type: "NEW_INTENT", intent: "billing.balance", confidence: 0.7 }),
    });

    expect(decision).toEqual({ action: "CONTINUE_ACTIVE", caseId: active.id });
  });

  it("REQUEST_HUMAN escala directo con el caseId activo si existe", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: active } = await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: active.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    const service = new CaseArbitrationService(caseRepo, silentLogger);

    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ type: "REQUEST_HUMAN", intent: "unknown", confidence: 0.95 }),
    });

    expect(decision).toEqual({ action: "REQUEST_HUMAN", caseId: active.id });
  });

  it("reanuda un caso PAUSED no expirado del workflow_type destino en vez de crear uno nuevo", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: pausedBilling } = await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "BILLING_BALANCE",
      departmentId: null,
      context: { workflowType: "BILLING_BALANCE", data: {} },
      initialState: "SOME_STATE",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    await caseRepo.applyTransition({
      caseId: pausedBilling.id,
      expectedCaseVersion: pausedBilling.version,
      expectedWorkflowVersion: 1,
      status: "PAUSED",
      context: pausedBilling.context,
      currentState: "SOME_STATE",
      expiresAt: pausedBilling.expiresAt,
    });

    const { case: active } = await caseRepo.create({
      conversationId: "conv-1",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "VALIDATE_CLIENT",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "ACTIVE",
      context: active.context,
      currentState: "VALIDATE_CLIENT",
      expiresAt: null,
    });

    const service = new CaseArbitrationService(caseRepo, silentLogger);
    const decision = await service.decide({
      conversationId: "conv-1",
      interpretation: interpretation({ type: "CHANGE_TOPIC", intent: "billing.balance", confidence: 0.9 }),
    });

    expect(decision).toEqual({
      action: "ACTIVATE",
      workflowType: "BILLING_BALANCE",
      resumeCaseId: pausedBilling.id,
      pauseCaseId: active.id,
    });
  });

  it("intención sin workflowType asignado (ej: support.service_cancellation) deriva directo a REQUEST_HUMAN en vez de CLARIFY", async () => {
    const caseRepo = new CaseRepositoryFake();
    const service = new CaseArbitrationService(caseRepo, silentLogger);

    const decision = await service.decide({
      conversationId: "conv-cancellation",
      interpretation: interpretation({
        intent: "support.service_cancellation",
        confidence: 0.95,
      }),
    });

    expect(decision).toEqual({
      action: "REQUEST_HUMAN",
      caseId: null,
      reason: "support.service_cancellation",
    });
  });

  it("intención con handlingMode human_direct en enrutamiento dinámico deriva a REQUEST_HUMAN con departmentId", async () => {
    const caseRepo = new CaseRepositoryFake();
    const routingServiceFake = {
      resolveByIntent: async (intent: string) => {
        if (intent === "audit.complaint") {
          return {
            id: "route-1",
            intentKey: "audit.complaint",
            label: "Auditoría de Reclamos",
            description: "Reclamos graves",
            handlingMode: "human_direct" as const,
            workflowType: "GENERAL_INQUIRY",
            departmentId: "dept-auditoria-uuid",
            active: true,
          };
        }
        return null;
      },
    } as any;

    const service = new CaseArbitrationService(caseRepo, silentLogger, routingServiceFake);

    const decision = await service.decide({
      conversationId: "conv-audit",
      interpretation: interpretation({
        intent: "audit.complaint",
        confidence: 0.9,
      }),
    });

    expect(decision).toEqual({
      action: "REQUEST_HUMAN",
      caseId: null,
      departmentId: "dept-auditoria-uuid",
      reason: "Auditoría de Reclamos",
    });
  });

  it("CANCEL sobre un caso activo devuelve CANCEL_ACTIVE en vez de escalar a humano", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: active } = await caseRepo.create({
      conversationId: "conv-cancel-active",
      workflowType: "SUPPORT_INTERNET",
      departmentId: null,
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "WAITING_USER_DIAGNOSTIC",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: active.context,
      currentState: "WAITING_USER_DIAGNOSTIC",
      expiresAt: null,
    });

    const service = new CaseArbitrationService(caseRepo, silentLogger);
    const decision = await service.decide({
      conversationId: "conv-cancel-active",
      interpretation: interpretation({
        type: "CANCEL",
        intent: "general.inquiry",
        entities: { isClosing: true, isThankYou: true },
        confidence: 0.95,
      }),
    });

    expect(decision).toEqual({ action: "CANCEL_ACTIVE", caseId: active.id });
  });

  it("DENY en pasos de confirmación (WAITING_USER_UPGRADE / WAITING_USER_SPECIALIST) continúa el flujo para cerrar limpiamente", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: active } = await caseRepo.create({
      conversationId: "conv-deny-upgrade",
      workflowType: "SALES",
      departmentId: null,
      context: { workflowType: "SALES", data: { purpose: "upgrade" } },
      initialState: "WAITING_USER_UPGRADE",
      expiresAt: null,
    });
    await caseRepo.applyTransition({
      caseId: active.id,
      expectedCaseVersion: active.version,
      expectedWorkflowVersion: 1,
      status: "WAITING_USER",
      context: active.context,
      currentState: "WAITING_USER_UPGRADE",
      expiresAt: null,
    });

    const service = new CaseArbitrationService(caseRepo, silentLogger);
    const decision = await service.decide({
      conversationId: "conv-deny-upgrade",
      interpretation: interpretation({
        type: "DENY",
        intent: "general.inquiry",
        confidence: 0.92,
      }),
    });

    expect(decision).toEqual({ action: "CONTINUE_ACTIVE", caseId: active.id });
  });

  it("billing.plan_change (ej. cancelar servicio de TV) deriva directo a REQUEST_HUMAN en Facturación y nunca activa BILLING_BALANCE", async () => {
    const caseRepo = new CaseRepositoryFake();
    const routingServiceFake = {
      resolveByIntent: async () => null,
      resolveDepartmentId: async (workflow: string) =>
        workflow === "BILLING_BALANCE" ? "dept-facturacion-uuid" : null,
    } as any;

    const service = new CaseArbitrationService(caseRepo, silentLogger, routingServiceFake);

    const decisionHuman = await service.decide({
      conversationId: "conv-tv-cancel-1",
      interpretation: interpretation({
        type: "REQUEST_HUMAN",
        intent: "billing.plan_change",
        entities: { service: "televisión", action: "cancel_addon" },
        confidence: 0.95,
      }),
    });
    expect(decisionHuman).toEqual({
      action: "REQUEST_HUMAN",
      caseId: null,
      departmentId: "dept-facturacion-uuid",
    });

    const decisionNewIntent = await service.decide({
      conversationId: "conv-tv-cancel-2",
      interpretation: interpretation({
        type: "NEW_INTENT",
        intent: "billing.plan_change",
        entities: { service: "televisión", action: "cancel_addon" },
        confidence: 0.92,
      }),
    });
    expect(decisionNewIntent).toEqual({
      action: "REQUEST_HUMAN",
      caseId: null,
      departmentId: "dept-facturacion-uuid",
      reason: "billing.plan_change",
    });
  });

  it("reutiliza el caso HUMAN_ACTIVE o ESCALATED existente en REQUEST_HUMAN y human_direct para no crear casos paralelos", async () => {
    const caseRepo = new CaseRepositoryFake();
    const { case: existingHuman } = await caseRepo.create({
      conversationId: "conv-existing-human",
      workflowType: "SUPPORT_INTERNET",
      departmentId: "dept-support",
      context: { workflowType: "SUPPORT_INTERNET", data: {} },
      initialState: "HUMAN_ACTIVE",
      expiresAt: null,
    });
    await caseRepo.setAssignedAgent(existingHuman.id, "agent-1");

    const routingServiceFake = {
      resolveByIntent: async () => ({
        id: "route-1",
        intentKey: "billing.plan_change",
        label: "Cambio de plan",
        departmentId: "dept-billing",
        handlingMode: "human_direct",
        workflowType: null,
      }),
      resolveDepartmentId: async () => "dept-billing",
    } as any;

    const service = new CaseArbitrationService(caseRepo, silentLogger, routingServiceFake);

    const decisionReqHuman = await service.decide({
      conversationId: "conv-existing-human",
      interpretation: interpretation({
        type: "REQUEST_HUMAN",
        intent: "billing.plan_change",
        confidence: 0.95,
      }),
    });
    expect(decisionReqHuman.action).toBe("REQUEST_HUMAN");
    if (decisionReqHuman.action === "REQUEST_HUMAN") {
      expect(decisionReqHuman.caseId).toBe(existingHuman.id);
    }

    const decisionDirect = await service.decide({
      conversationId: "conv-existing-human",
      interpretation: interpretation({
        type: "NEW_INTENT",
        intent: "billing.plan_change",
        confidence: 0.95,
      }),
    });
    expect(decisionDirect.action).toBe("REQUEST_HUMAN");
    if (decisionDirect.action === "REQUEST_HUMAN") {
      expect(decisionDirect.caseId).toBe(existingHuman.id);
    }
  });
});
