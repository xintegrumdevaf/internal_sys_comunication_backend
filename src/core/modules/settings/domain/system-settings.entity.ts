import { z } from "zod";

/**
 * Enmascara valores confidenciales (tokens, api keys, secrets) para no exponerlos
 * en texto plano al frontend. Muestra solo los últimos 4 caracteres.
 */
export function maskSecret(value?: string | null): string {
  if (!value || typeof value !== "string" || value.trim() === "") {
    return "";
  }
  const clean = value.trim();
  if (clean.length <= 4) {
    return "••••••••";
  }
  const last4 = clean.slice(-4);
  return `••••••••••••${last4}`;
}

/**
 * Verifica si un valor enviado desde el frontend es un marcador enmascarado.
 */
export function isMaskedValue(value?: string | null): boolean {
  if (!value || typeof value !== "string") return false;
  return value.includes("••••") || value.includes("****");
}

/**
 * Combina un valor secreto nuevo con el preexistente:
 * Si el nuevo está vacío o enmascarado, preserva el secreto preexistente.
 */
export function mergeSecret(incoming?: string | null, existing?: string | null): string {
  if (!incoming || incoming.trim() === "" || isMaskedValue(incoming)) {
    return existing ?? "";
  }
  return incoming.trim();
}

/**
 * Esquema de configuración de canales de mensajería (WhatsApp Meta / Zernio).
 */
export const WhatsAppChannelSettingsSchema = z.object({
  provider: z.enum(["meta", "zernio"]).default("meta"),
  // Meta Cloud API
  phoneNumberId: z.string().default(""),
  wabaId: z.string().default(""),
  accessToken: z.string().default(""),
  appSecret: z.string().default(""),
  verifyToken: z.string().default(""),
  // Zernio API
  zernioApiKey: z.string().default(""),
  zernioAccountId: z.string().default(""),
  zernioWebhookSecret: z.string().default(""),
  zernioBaseUrl: z.string().default("https://zernio.com/api/v1"),
  // Parámetros de buffer y debounce
  messageDebounceMs: z.number().int().min(1000).max(60000).default(4500),
});

export type WhatsAppChannelSettings = z.infer<typeof WhatsAppChannelSettingsSchema>;

export const AiProviderTypeSchema = z.enum([
  "ollama",
  "gemini",
  "openai",
  "anthropic",
  "openrouter",
  "groq",
  "deepseek",
  "local_openai",
]);

export type AiProviderType = z.infer<typeof AiProviderTypeSchema>;

/**
 * Esquema de configuración de proveedores de IA y modelos dinámicos.
 */
export const AiProviderSettingsSchema = z.object({
  provider: AiProviderTypeSchema.default("gemini"),
  // Gemini
  geminiApiKey: z.string().default(""),
  geminiModel: z.string().default(""),
  geminiEmbeddingModel: z.string().default(""),
  geminiEmbeddingDimension: z.number().int().positive().default(768),
  // Ollama
  ollamaBaseUrl: z.string().default(""),
  ollamaModel: z.string().default(""),
  ollamaEmbeddingModel: z.string().default(""),
  ollamaEmbeddingDimension: z.number().int().positive().default(2560),
  // OpenAI
  openaiApiKey: z.string().default(""),
  openaiModel: z.string().default(""),
  openaiEmbeddingModel: z.string().default(""),
  openaiEmbeddingDimension: z.number().int().positive().default(1536),
  // Anthropic
  anthropicApiKey: z.string().default(""),
  anthropicModel: z.string().default(""),
  // OpenRouter
  openrouterApiKey: z.string().default(""),
  openrouterModel: z.string().default(""),
  // Groq
  groqApiKey: z.string().default(""),
  groqModel: z.string().default(""),
  // DeepSeek
  deepseekApiKey: z.string().default(""),
  deepseekModel: z.string().default(""),
  // Local OpenAI-Compatible (LM Studio, vLLM, LocalAI, llama.cpp)
  localOpenaiBaseUrl: z.string().default(""),
  localOpenaiApiKey: z.string().default(""),
  localOpenaiModel: z.string().default(""),
  localOpenaiEmbeddingModel: z.string().default(""),
  localOpenaiEmbeddingDimension: z.number().int().positive().default(768),
  // Parámetros operativos
  aiCallTimeoutMs: z.number().int().positive().default(45000),
  aiQualityTimeoutMs: z.number().int().positive().default(600000),
  // Rescate automático de casos estancados en atención con IA (minutos)
  aiWaitingRescueMinutes: z.number().int().min(5).max(1440).default(45),
  aiStuckRescueMinutes: z.number().int().min(1).max(120).default(5),
  // Desborde automático de colas escaladas cuando el departamento tiene 0 asesores conectados (minutos)
  queueOverflowMinutes: z.number().int().min(5).max(1440).default(15),
});

export type AiProviderSettings = z.infer<typeof AiProviderSettingsSchema>;

/**
 * Política configurable de sesiones e inactividad de agentes.
 */
export const SessionSecuritySettingsSchema = z.object({
  /** Tiempo máximo sin actividad real antes de cerrar sesión automáticamente (minutos). */
  inactivityTimeoutMinutes: z.number().int().min(5).max(720).default(120),
  /** Ventana de gracia tras cierre/desconexión SSE de la pestaña para distinguir F5 de cierre real (segundos). */
  tabCloseGraceSeconds: z.number().int().min(10).max(120).default(25),
});

export type SessionSecuritySettings = z.infer<typeof SessionSecuritySettingsSchema>;

export const SettingsTabKeySchema = z.enum(["channels", "ai", "network", "coverage"]);
export type SettingsTabKey = z.infer<typeof SettingsTabKeySchema>;

export const SettingsAccessPolicySchema = z.object({
  tabDepartments: z
    .object({
      channels: z.array(z.string().uuid()).default([]),
      ai: z.array(z.string().uuid()).default([]),
      network: z.array(z.string().uuid()).default([]),
      coverage: z.array(z.string().uuid()).default([]),
    })
    .default({ channels: [], ai: [], network: [], coverage: [] }),
});

export type SettingsAccessPolicy = z.infer<typeof SettingsAccessPolicySchema>;

/**
 * Estado general del setup para el onboarding inicial en frontend.
 */
export interface SystemSetupStatus {
  isChannelConfigured: boolean;
  isAiConfigured: boolean;
  hasDepartments: boolean;
  hasAgents: boolean;
  isInitialSetupComplete: boolean;
  activeChannelProvider: "meta" | "zernio";
  activeAiProvider: AiProviderType;
}

/**
 * Resultado de la prueba de conexión a proveedores de IA o mensajería.
 */
export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  warning?: boolean;
  details?: Record<string, unknown>;
}

/**
 * Clasificación y metadatos de modelos de IA compatibles para inferencia o embeddings.
 */
export type AiModelType = "inference" | "embedding";
export type AiModelTier = "economy" | "balanced" | "performance" | "specialized";

export interface AiModelInfo {
  id: string;
  name: string;
  provider: "gemini" | "ollama";
  type: AiModelType;
  tier: AiModelTier;
  tierLabel: string;
  description?: string;
  recommended?: boolean;
  costTier: 1 | 2 | 3;
  contextWindow?: number;
  defaultDimension?: number;
}

export interface ListAiModelsResult {
  provider: "gemini" | "ollama";
  inferenceModels: AiModelInfo[];
  embeddingModels: AiModelInfo[];
}

