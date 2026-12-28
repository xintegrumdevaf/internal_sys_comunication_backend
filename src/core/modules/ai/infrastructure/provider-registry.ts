import type { AiProviderSettings, AiProviderType } from "../../settings/domain/system-settings.entity";

export type ResolvedAiProviderTarget = {
  provider: AiProviderType;
  kind: "ollama" | "openai_compatible" | "anthropic";
  chatEndpoint: string;
  apiKey: string;
  model: string;
};

type ProviderSpec = {
  kind: "ollama" | "openai_compatible" | "anthropic";
  resolveEndpoint: (s: AiProviderSettings) => string;
  resolveApiKey: (s: AiProviderSettings) => string;
  resolveModel: (s: AiProviderSettings) => string;
};

const OPENAI_COMPAT_SPECS: Record<AiProviderType, ProviderSpec> = {
  ollama: {
    kind: "ollama",
    resolveEndpoint: (s) => `${(s.ollamaBaseUrl || "").replace(/\/+$/, "")}/api/chat`,
    resolveApiKey: () => "",
    resolveModel: (s) => s.ollamaModel,
  },
  gemini: {
    kind: "openai_compatible",
    resolveEndpoint: () => "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    resolveApiKey: (s) => s.geminiApiKey,
    resolveModel: (s) => s.geminiModel,
  },
  openai: {
    kind: "openai_compatible",
    resolveEndpoint: () => "https://api.openai.com/v1/chat/completions",
    resolveApiKey: (s) => s.openaiApiKey,
    resolveModel: (s) => s.openaiModel,
  },
  openrouter: {
    kind: "openai_compatible",
    resolveEndpoint: () => "https://openrouter.ai/api/v1/chat/completions",
    resolveApiKey: (s) => s.openrouterApiKey,
    resolveModel: (s) => s.openrouterModel,
  },
  groq: {
    kind: "openai_compatible",
    resolveEndpoint: () => "https://api.groq.com/openai/v1/chat/completions",
    resolveApiKey: (s) => s.groqApiKey,
    resolveModel: (s) => s.groqModel,
  },
  deepseek: {
    kind: "openai_compatible",
    resolveEndpoint: () => "https://api.deepseek.com/v1/chat/completions",
    resolveApiKey: (s) => s.deepseekApiKey,
    resolveModel: (s) => s.deepseekModel,
  },
  anthropic: {
    kind: "anthropic",
    resolveEndpoint: () => "https://api.anthropic.com/v1/messages",
    resolveApiKey: (s) => s.anthropicApiKey,
    resolveModel: (s) => s.anthropicModel,
  },
  local_openai: {
    kind: "openai_compatible",
    resolveEndpoint: (s) => `${(s.localOpenaiBaseUrl || "").replace(/\/+$/, "")}/chat/completions`,
    resolveApiKey: (s) => s.localOpenaiApiKey,
    resolveModel: (s) => s.localOpenaiModel,
  },
};

/**
 * Factory/Registry que resuelve endpoint, credencial y modelo activo para un proveedor
 * siguiendo el principio Open/Closed (agregar un proveedor es añadir una entrada a la tabla).
 */
export function resolveAiProviderTarget(settings: AiProviderSettings): ResolvedAiProviderTarget {
  const spec = OPENAI_COMPAT_SPECS[settings.provider];
  return {
    provider: settings.provider,
    kind: spec.kind,
    chatEndpoint: spec.resolveEndpoint(settings),
    apiKey: spec.resolveApiKey(settings),
    model: spec.resolveModel(settings),
  };
}
