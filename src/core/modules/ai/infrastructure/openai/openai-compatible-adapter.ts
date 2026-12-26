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
import type { AiProviderType } from "../../../settings/domain/system-settings.entity";
import type { Logger } from "../../../../../shared/logging/logger";

type OpenAiCompatibleKind = Extract<AiProviderType, "openai" | "openrouter" | "groq" | "deepseek" | "local_openai">;

function stripJsonFence(raw: string): string {
  return raw
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
}

export class OpenAiCompatibleAdapter implements AIProviderPort {
  constructor(
    private readonly kind: OpenAiCompatibleKind,
    private readonly settingsService: SystemSettingsService,
    private readonly logger: Logger,
  ) {}

  private async resolveConfig(): Promise<{
    baseUrl: string;
    apiKey: string;
    model: string;
    timeoutMs: number;
    qualityTimeoutMs: number;
  }> {
    const s = await this.settingsService.getAiSettings();
    const timeoutMs = s.aiCallTimeoutMs || 45000;
    const qualityTimeoutMs = s.aiQualityTimeoutMs || 600000;

    if (this.kind === "openai") {
      return {
        baseUrl: "https://api.openai.com/v1",
        apiKey: s.openaiApiKey,
        model: s.openaiModel || "gpt-4o-mini",
        timeoutMs,
        qualityTimeoutMs,
      };
    }
    if (this.kind === "openrouter") {
      return {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: s.openrouterApiKey,
        model: s.openrouterModel || "openai/gpt-4o-mini",
        timeoutMs,
        qualityTimeoutMs,
      };
    }
    if (this.kind === "groq") {
      return {
        baseUrl: "https://api.groq.com/openai/v1",
        apiKey: s.groqApiKey,
        model: s.groqModel || "llama-3.3-70b-versatile",
        timeoutMs,
        qualityTimeoutMs,
      };
    }
    if (this.kind === "deepseek") {
      return {
        baseUrl: "https://api.deepseek.com/v1",
        apiKey: s.deepseekApiKey,
        model: s.deepseekModel || "deepseek-chat",
        timeoutMs,
        qualityTimeoutMs,
      };
    }
    return {
      baseUrl: (s.localOpenaiBaseUrl || "http://localhost:1234/v1").replace(/\/+$/, ""),
      apiKey: s.localOpenaiApiKey || "",
      model: s.localOpenaiModel || "",
      timeoutMs,
      qualityTimeoutMs,
    };
  }

  private async chatCompletion(params: {
    system: string;
    user: string;
    jsonMode?: boolean;
    timeoutMs?: number;
  }): Promise<string> {
    const cfg = await this.resolveConfig();
    if (!cfg.model) {
      throw new Error(`Modelo no configurado para proveedor ${this.kind}`);
    }
    if (this.kind !== "local_openai" && !cfg.apiKey.trim()) {
      throw new Error(`API Key no configurada para proveedor ${this.kind}`);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs ?? cfg.timeoutMs);

    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (cfg.apiKey.trim()) {
        headers["Authorization"] = `Bearer ${cfg.apiKey.trim()}`;
      }
      if (this.kind === "openrouter") {
        headers["X-Title"] = "ISP Customer Service API";
      }

      const body: Record<string, unknown> = {
        model: cfg.model,
        messages: [
          { role: "system", content: params.system },
          { role: "user", content: params.user },
        ],
        temperature: 0.1,
      };
      if (params.jsonMode) {
        body.response_format = { type: "json_object" };
      }

      const res = await fetch(`${cfg.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        this.logger.warn({ status: res.status, provider: this.kind, errText }, "error en proveedor OpenAI-compatible");
        throw new Error(`Error ${res.status} en ${this.kind}: ${errText.slice(0, 200)}`);
      }

      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content ?? "";
    } finally {
      clearTimeout(timer);
    }
  }

  async interpretMessage(input: InterpretMessageInput): Promise<Interpretation> {
    const prompt = buildInterpretMessagePrompt(input);
    const raw = await this.chatCompletion({
      system: prompt.system,
      user: prompt.user,
      jsonMode: true,
    });
    const parsed = JSON.parse(stripJsonFence(raw)) as Interpretation;
    return parsed;
  }

  async composeReply(input: ComposeReplyInput): Promise<string> {
    const prompt = buildComposeReplyPrompt(input);
    const raw = await this.chatCompletion({
      system: prompt.system,
      user: prompt.user,
      jsonMode: false,
    });
    return raw.trim();
  }

  async transcribeAudio(_mediaUrl: string, _mimeType: string): Promise<{ transcript: string }> {
    throw new Error(`Transcripción de audio directa no implementada en ${this.kind}`);
  }

  async extractReceiptData(_mediaUrl: string, _mimeType: string): Promise<ReceiptData> {
    throw new Error(`OCR de comprobantes directo no implementado en ${this.kind}`);
  }

  async analyzeAgentConversation(input: AnalyzeAgentConversationInput): Promise<QualityAnalysis> {
    const cfg = await this.resolveConfig();
    const prompt = buildAnalyzeAgentConversationPrompt(input);
    const raw = await this.chatCompletion({
      system: prompt.system,
      user: prompt.user,
      jsonMode: true,
      timeoutMs: cfg.qualityTimeoutMs,
    });
    return JSON.parse(stripJsonFence(raw)) as QualityAnalysis;
  }

  async refineTextTone(input: RefineTextToneInput): Promise<RefineTextToneOutput> {
    const prompt = buildRefineQuickReplyTonePrompt(input);
    const raw = await this.chatCompletion({
      system: prompt.system,
      user: prompt.user,
      jsonMode: true,
    });
    return JSON.parse(stripJsonFence(raw)) as RefineTextToneOutput;
  }
}
