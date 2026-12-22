import { describe, expect, it } from "vitest";
import { buildInterpretMessagePrompt } from "../../src/core/modules/ai/application/prompts/interpret-message.prompt";

describe("buildInterpretMessagePrompt - disputas de cobro y quejas formales", () => {
  it("incluye reglas de precedencia de billing.dispute y general.complaint sobre billing.balance", () => {
    const dynamicIntents = [
      { intent: "billing.balance", description: "Consulta de saldo" },
      { intent: "support.internet", description: "Soporte técnico" },
    ];

    const result = buildInterpretMessagePrompt(
      {
        correlationId: "corr-dispute-1",
        conversationId: "conv-dispute-1",
        messageId: "msg-dispute-1",
        text: "me cortaron y no consumí todo el mes, ya no quiero el servicio porque su calidad es muy mala",
        conversationSnapshot: {
          recentMessages: [
            {
              author: "system_notification",
              body: "[Notificación/Campaña automática enviada al cliente]: La desconexión del servicio por falta de pago no significa que su contrato haya terminado.",
            },
          ],
          lastOutboundWasTemplate: true,
        },
      },
      dynamicIntents,
    );

    expect(result.system).toContain("billing.dispute");
    expect(result.system).toContain("general.complaint");
    expect(result.system).toContain("PRECEDENCIA SOBRE billing.balance");
    expect(result.system).toContain('NUNCA clasificar como billing.balance');
    expect(result.system).toContain("QUEJAS FORMALES POR MALA CALIDAD DE SERVICIO O MALA ATENCIÓN");
    expect(result.system).toContain('"intent":"billing.dispute"');
    expect(result.system).toContain('"intent":"general.complaint"');
  });

  it("incluye regla y ejemplo para avisos de envío inminente de transferencia o comprobante como billing.record_payment", () => {
    const result = buildInterpretMessagePrompt({
      correlationId: "corr-transfer-1",
      conversationId: "conv-transfer-1",
      messageId: "msg-transfer-1",
      text: "Ya le envío la transferencia",
      conversationSnapshot: {
        recentMessages: [],
      },
    });

    expect(result.system).toContain("AVISO DE ENVÍO INMINENTE DE COMPROBANTE, DEPÓSITO O TRANSFERENCIA");
    expect(result.system).toContain("Ya le envío la transferencia");
    expect(result.system).toContain('"intent":"billing.record_payment"');
  });

  it("incluye billing.plan_change con desambiguación de 'cancelar servicio de televisión' hacia Facturación", () => {
    const result = buildInterpretMessagePrompt({
      correlationId: "corr-plan-change-1",
      conversationId: "conv-plan-change-1",
      messageId: "msg-plan-change-1",
      text: "Y no sw puede cancelar el servicio de televisión ya que no utilizo?",
      conversationSnapshot: {
        recentMessages: [],
      },
    });

    expect(result.system).toContain("billing.plan_change");
    expect(result.system).toContain("CANCELACIÓN DE SERVICIOS ADICIONALES (TV/TELEVISIÓN)");
    expect(result.system).toContain('"intent":"billing.plan_change"');
  });

  it("incluye regla y ejemplo para priorizar support.internet cuando justifica no pago por falla técnica", () => {
    const result = buildInterpretMessagePrompt({
      correlationId: "corr-fault-nonpay-1",
      conversationId: "conv-fault-nonpay-1",
      messageId: "msg-fault-nonpay-1",
      text: "No he pagado porque el internet está malo",
      conversationSnapshot: {
        recentMessages: [],
      },
    });

    expect(result.system).toContain("JUSTIFICACIÓN DE NO PAGO POR FALLA TÉCNICA");
    expect(result.system).toContain("No he pagado porque el internet está malo");
    expect(result.system).toContain("No he pagado porque no he querido");
    expect(result.system).toContain('"intent":"support.internet"');
  });
});
