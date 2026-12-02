import { describe, expect, it } from "vitest";
import { ComposeCustomerReplyUseCase } from "../../src/core/modules/ai/application/use-cases/compose-customer-reply.use-case";
import { FakeAIProvider } from "../../src/core/modules/ai/infrastructure/fake/fake-ai.provider";

describe("ComposeCustomerReplyUseCase — guardrail anti-confirmación en despedidas", () => {
  it("descarta respuestas del LLM que confirmen pagos en CLOSING_ACKNOWLEDGMENT y usa despedida segura", async () => {
    const provider = new FakeAIProvider();
    provider.composeReply = async () =>
      "¡Excelente noticia, Talia! Te confirmo que tu pago ha sido registrado correctamente en nuestro sistema. Muchas gracias por ponerte al día con tu servicio.";

    const useCase = new ComposeCustomerReplyUseCase(provider);
    const reply = await useCase.execute({
      caseId: "case-1",
      workflowType: "GENERAL_INQUIRY",
      stepOutcome: {
        action: "CLOSING_ACKNOWLEDGMENT",
        status: "COMPLETED",
        result: { serviceConfirmed: false, customerSentSticker: false },
      },
      customerText: "bueno gracias",
    });

    expect(reply).toBe("¡Con mucho gusto! Quedamos a tu disposición si necesitas algo más.");
  });

  it("permite una despedida natural limpia sin confirmaciones de pago ni servicio", async () => {
    const provider = new FakeAIProvider();
    provider.composeReply = async () => "¡Con mucho gusto! Que tengas una excelente tarde.";

    const useCase = new ComposeCustomerReplyUseCase(provider);
    const reply = await useCase.execute({
      caseId: "case-2",
      workflowType: "GENERAL_INQUIRY",
      stepOutcome: {
        action: "CLOSING_ACKNOWLEDGMENT",
        status: "COMPLETED",
        result: { serviceConfirmed: false, customerSentSticker: false },
      },
      customerText: "bueno gracias",
    });

    expect(reply).toBe("¡Con mucho gusto! Que tengas una excelente tarde.");
  });
});
