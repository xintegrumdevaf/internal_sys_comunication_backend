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
import type { SystemSettingsService } from "../../../settings/application/services/system-settings.service";
import type { AiProviderType } from "../../../settings/domain/system-settings.entity";

/**
 * Proveedor de IA dinámico que delega la ejecución al proveedor activo configurado
 * en base de datos (Gemini, Ollama, OpenAI, Anthropic, OpenRouter, Groq o Local OpenAI-Compatible)
 * sin requerir redespliegue ni reinicio.
 */
export class DynamicAiProvider implements AIProviderPort {
  constructor(
    private readonly settingsService: SystemSettingsService,
    private readonly geminiProvider: AIProviderPort,
    private readonly ollamaProvider: AIProviderPort,
    private readonly extraProviders: Partial<Record<AiProviderType, AIProviderPort>> = {},
  ) {}

  private async getActiveProvider(): Promise<AIProviderPort> {
    try {
      const settings = await this.settingsService.getAiSettings();
      if (settings.provider === "ollama") {
        return this.ollamaProvider;
      }
      if (settings.provider === "gemini") {
        return this.geminiProvider;
      }
      return this.extraProviders[settings.provider] ?? this.geminiProvider;
    } catch {
      return this.geminiProvider;
    }
  }

  async interpretMessage(input: InterpretMessageInput): Promise<Interpretation> {
    const provider = await this.getActiveProvider();
    return provider.interpretMessage(input);
  }

  async composeReply(input: ComposeReplyInput): Promise<string> {
    const provider = await this.getActiveProvider();
    return provider.composeReply(input);
  }

  async transcribeAudio(mediaUrl: string, mimeType: string): Promise<{ transcript: string }> {
    const provider = await this.getActiveProvider();
    try {
      return await provider.transcribeAudio(mediaUrl, mimeType);
    } catch (error) {
      if (provider !== this.geminiProvider) {
        return this.geminiProvider.transcribeAudio(mediaUrl, mimeType);
      }
      throw error;
    }
  }

  async extractReceiptData(mediaUrl: string, mimeType: string): Promise<ReceiptData> {
    const provider = await this.getActiveProvider();
    try {
      return await provider.extractReceiptData(mediaUrl, mimeType);
    } catch (error) {
      if (provider !== this.geminiProvider) {
        return this.geminiProvider.extractReceiptData(mediaUrl, mimeType);
      }
      throw error;
    }
  }

  async analyzeAgentConversation(input: AnalyzeAgentConversationInput): Promise<QualityAnalysis> {
    const provider = await this.getActiveProvider();
    return provider.analyzeAgentConversation(input);
  }

  async refineTextTone(input: RefineTextToneInput): Promise<RefineTextToneOutput> {
    const provider = await this.getActiveProvider();
    return provider.refineTextTone(input);
  }
}
