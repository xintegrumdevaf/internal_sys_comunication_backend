import type {
  AIProviderPort,
  AnalyzeAgentConversationInput,
  ComposeReplyInput,
  InterpretMessageInput,
  Interpretation,
  QualityAnalysis,
  ReceiptData,
  RefineTextToneInput,
  RefineTextToneOutput,
} from "../../application/ports/ai-provider.port";
import { buildInterpretMessagePrompt } from "../../application/prompts/interpret-message.prompt";
import { buildComposeReplyPrompt } from "../../application/prompts/compose-reply.prompt";
import { buildAnalyzeAgentConversationPrompt } from "../../application/prompts/analyze-agent-conversation.prompt";
import { buildRefineQuickReplyTonePrompt } from "../../application/prompts/refine-quick-reply-tone.prompt";
import type { SystemSettingsService } from "../../../settings/application/services/system-settings.service";
import type { Logger } from "../../../../../shared/logging/logger";

function stripJsonFence(raw: string): string {
  return raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
}

export class AnthropicAdapter implements AIProviderPort {
  constructor(
    private readonly settingsService: SystemSettingsService,
    private readonly logger: Logger,
  ) {}

  private async callMessages(params: {
    system: string;
    user: string;
    timeoutMs?: number;
  }): Promise<string> {
    const s = await this.settingsService.getAiSettings();
    const apiKey = s.anthropicApiKey.trim();
    const model = s.anthropicModel || "claude-3-5-haiku-latest";
    if (!apiKey) {
      throw new Error("API Key de Anthropic no configurada");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? s.aiCallTimeoutMs ?? 45000);

    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 2048,
          system: params.system,
          messages: [{ role: "user", content: params.user }],
          temperature: 0.1,
        }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        this.logger.warn({ status: res.status, errText }, "error en Anthropic");
        throw new Error(`Error ${res.status} en Anthropic: ${errText.slice(0, 200)}`);
      }

      const data = (await res.json()) as {
        content?: Array<{ type?: string; text?: string }>;
      };
      return data.content?.find((c) => c.type === "text")?.text ?? "";
    } finally {
      clearTimeout(timer);
    }
  }

  async interpretMessage(input: InterpretMessageInput): Promise<Interpretation> {
    const prompt = buildInterpretMessagePrompt(input);
    const raw = await this.callMessages({ system: prompt.system, user: prompt.user });
    return JSON.parse(stripJsonFence(raw)) as Interpretation;
  }

  async composeReply(input: ComposeReplyInput): Promise<string> {
    const prompt = buildComposeReplyPrompt(input);
    const raw = await this.callMessages({ system: prompt.system, user: prompt.user });
    return raw.trim();
  }

  async transcribeAudio(_mediaUrl: string, _mimeType: string): Promise<{ transcript: string }> {
    throw new Error("Transcripción de audio directa no implementada en Anthropic");
  }

  async extractReceiptData(_mediaUrl: string, _mimeType: string): Promise<ReceiptData> {
    throw new Error("OCR de comprobantes directo no implementado en Anthropic");
  }

  async analyzeAgentConversation(input: AnalyzeAgentConversationInput): Promise<QualityAnalysis> {
    const s = await this.settingsService.getAiSettings();
    const prompt = buildAnalyzeAgentConversationPrompt(input);
    const raw = await this.callMessages({
      system: prompt.system,
      user: prompt.user,
      timeoutMs: s.aiQualityTimeoutMs || 600000,
    });
    return JSON.parse(stripJsonFence(raw)) as QualityAnalysis;
  }

  async refineTextTone(input: RefineTextToneInput): Promise<RefineTextToneOutput> {
    const prompt = buildRefineQuickReplyTonePrompt(input);
    const raw = await this.callMessages({ system: prompt.system, user: prompt.user });
    return JSON.parse(stripJsonFence(raw)) as RefineTextToneOutput;
  }
}
