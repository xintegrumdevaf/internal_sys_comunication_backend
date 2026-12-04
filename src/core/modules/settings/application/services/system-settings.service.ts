import type { Env } from "../../../../../shared/config/env";
import type { Logger } from "../../../../../shared/logging/logger";
import type { SystemSettingsRepositoryPort } from "../ports/system-settings.repository.port";
import type { DepartmentRepositoryPort } from "../../../departments/application/ports/department.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import { DomainError } from "../../../../../shared/errors/domain-errors";
import {
  type WhatsAppChannelSettings,
  type AiProviderSettings,
  type SystemSetupStatus,
  type TestConnectionResult,
  type AiModelInfo,
  type ListAiModelsResult,
  type AiModelTier,
  WhatsAppChannelSettingsSchema,
  AiProviderSettingsSchema,
  SessionSecuritySettingsSchema,
  type SessionSecuritySettings,
  SettingsAccessPolicySchema,
  type SettingsAccessPolicy,
  maskSecret,
  mergeSecret,
  isMaskedValue,
} from "../../domain/system-settings.entity";
import {
  TelegramSettingsSchema,
  type TelegramSettings,
  maskTelegramToken,
  mergeTelegramToken,
  DEFAULT_TELEGRAM_TOPICS,
  DEFAULT_TELEGRAM_ALERT_RULES,
} from "../../../telegram/domain/telegram-config.entity";
import { DEFAULT_TELEGRAM_DRIVE_MONITOR } from "../../../telegram/domain/drive-file-sync.entity";

const CHANNEL_SETTINGS_KEY = "channels.whatsapp";
const AI_SETTINGS_KEY = "ai.provider";
const NETWORK_TOPOLOGY_KEY = "network.topology";
const TELEGRAM_SETTINGS_KEY = "telegram.alerts";
const SESSION_SETTINGS_KEY = "security.session";
const SETTINGS_ACCESS_POLICY_KEY = "settings.access_policy";

export class SystemSettingsService {
  private cache = new Map<string, { value: unknown; cachedAt: number }>();
  private readonly CACHE_TTL_MS = 60_000; // 1 minuto de caché en memoria

  constructor(
    private readonly repo: SystemSettingsRepositoryPort,
    private readonly env: Env,
    private readonly logger: Logger,
    private readonly departmentRepo?: DepartmentRepositoryPort,
    private readonly agentRepo?: AgentRepositoryPort,
  ) {}

  public invalidateCache(key?: string): void {
    if (key) {
      this.cache.delete(key);
    } else {
      this.cache.clear();
    }
  }

  async getChannelSettings(): Promise<WhatsAppChannelSettings> {
    const cached = this.cache.get(CHANNEL_SETTINGS_KEY);
    if (cached && Date.now() - cached.cachedAt < this.CACHE_TTL_MS) {
      return cached.value as WhatsAppChannelSettings;
    }

    try {
      const dbValue = await this.repo.get<Partial<WhatsAppChannelSettings>>(CHANNEL_SETTINGS_KEY);
      const fallback: WhatsAppChannelSettings = {
        provider: this.env.WHATSAPP_PROVIDER,
        phoneNumberId: this.env.WHATSAPP_PHONE_NUMBER_ID || "",
        wabaId: this.env.META_WABA_ID || "",
        accessToken: this.env.WHATSAPP_ACCESS_TOKEN || "",
        appSecret: this.env.WHATSAPP_APP_SECRET || "",
        verifyToken: this.env.WHATSAPP_VERIFY_TOKEN || "",
        zernioApiKey: this.env.ZERNIO_API_KEY || "",
        zernioAccountId: this.env.ZERNIO_ACCOUNT_ID || "",
        zernioWebhookSecret: this.env.ZERNIO_WEBHOOK_SECRET || "",
        zernioBaseUrl: this.env.ZERNIO_BASE_URL || "https://zernio.com/api/v1",
        messageDebounceMs: this.env.MESSAGE_DEBOUNCE_MS ?? 4500,
      };

      const resolved = WhatsAppChannelSettingsSchema.parse({
        ...fallback,
        ...(dbValue || {}),
      });

      this.cache.set(CHANNEL_SETTINGS_KEY, { value: resolved, cachedAt: Date.now() });
      return resolved;
    } catch (err) {
      this.logger.error({ err }, "Error al resolver configuración de canales; usando fallback de entorno");
      return {
        provider: this.env.WHATSAPP_PROVIDER,
        phoneNumberId: this.env.WHATSAPP_PHONE_NUMBER_ID || "",
        wabaId: this.env.META_WABA_ID || "",
        accessToken: this.env.WHATSAPP_ACCESS_TOKEN || "",
        appSecret: this.env.WHATSAPP_APP_SECRET || "",
        verifyToken: this.env.WHATSAPP_VERIFY_TOKEN || "",
        zernioApiKey: this.env.ZERNIO_API_KEY || "",
        zernioAccountId: this.env.ZERNIO_ACCOUNT_ID || "",
        zernioWebhookSecret: this.env.ZERNIO_WEBHOOK_SECRET || "",
        zernioBaseUrl: this.env.ZERNIO_BASE_URL || "https://zernio.com/api/v1",
        messageDebounceMs: this.env.MESSAGE_DEBOUNCE_MS ?? 4500,
      };
    }
  }

  async getAiSettings(): Promise<AiProviderSettings> {
    const cached = this.cache.get(AI_SETTINGS_KEY);
    if (cached && Date.now() - cached.cachedAt < this.CACHE_TTL_MS) {
      return cached.value as AiProviderSettings;
    }

    try {
      const dbValue = await this.repo.get<Partial<AiProviderSettings>>(AI_SETTINGS_KEY);
      const fallback: AiProviderSettings = {
        provider: this.env.AI_PROVIDER,
        geminiApiKey: this.env.GEMINI_API_KEY || "",
        geminiModel: this.env.GEMINI_MODEL || "gemini-2.5-flash",
        geminiEmbeddingModel: this.env.GEMINI_EMBEDDING_MODEL || "text-embedding-004",
        geminiEmbeddingDimension: this.env.GEMINI_EMBEDDING_DIMENSION || 768,
        ollamaBaseUrl: this.env.OLLAMA_BASE_URL || "http://localhost:11434",
        ollamaModel: this.env.OLLAMA_MODEL || "qwen3.5:4b",
        ollamaEmbeddingModel: this.env.OLLAMA_EMBEDDING_MODEL || "qwen3-embedding:4b",
        ollamaEmbeddingDimension: this.env.OLLAMA_EMBEDDING_DIMENSION || 2560,
        aiCallTimeoutMs: this.env.AI_CALL_TIMEOUT_MS || 45000,
        aiQualityTimeoutMs: this.env.AI_QUALITY_TIMEOUT_MS || 600000,
        aiWaitingRescueMinutes: 45,
        aiStuckRescueMinutes: 5,
        queueOverflowMinutes: 15,
      };

      const resolved = AiProviderSettingsSchema.parse({
        ...fallback,
        ...(dbValue || {}),
      });

      this.cache.set(AI_SETTINGS_KEY, { value: resolved, cachedAt: Date.now() });
      return resolved;
    } catch (err) {
      this.logger.error({ err }, "Error al resolver configuración de IA; usando fallback de entorno");
      return {
        provider: this.env.AI_PROVIDER,
        geminiApiKey: this.env.GEMINI_API_KEY || "",
        geminiModel: this.env.GEMINI_MODEL || "gemini-2.5-flash",
        geminiEmbeddingModel: this.env.GEMINI_EMBEDDING_MODEL || "gemini-embedding-2",
        geminiEmbeddingDimension: this.env.GEMINI_EMBEDDING_DIMENSION || 768,
        ollamaBaseUrl: this.env.OLLAMA_BASE_URL || "http://localhost:11434",
        ollamaModel: this.env.OLLAMA_MODEL || "qwen3.5:4b",
        ollamaEmbeddingModel: this.env.OLLAMA_EMBEDDING_MODEL || "qwen3-embedding:4b",
        ollamaEmbeddingDimension: this.env.OLLAMA_EMBEDDING_DIMENSION || 2560,
        aiCallTimeoutMs: this.env.AI_CALL_TIMEOUT_MS || 45000,
        aiQualityTimeoutMs: this.env.AI_QUALITY_TIMEOUT_MS || 600000,
        aiWaitingRescueMinutes: 45,
        aiStuckRescueMinutes: 5,
        queueOverflowMinutes: 15,
      };
    }
  }

  async getMaskedChannelSettings(): Promise<WhatsAppChannelSettings> {
    const raw = await this.getChannelSettings();
    return {
      ...raw,
      accessToken: maskSecret(raw.accessToken),
      appSecret: maskSecret(raw.appSecret),
      verifyToken: maskSecret(raw.verifyToken),
      zernioApiKey: maskSecret(raw.zernioApiKey),
      zernioWebhookSecret: maskSecret(raw.zernioWebhookSecret),
      messageDebounceMs: raw.messageDebounceMs ?? this.env.MESSAGE_DEBOUNCE_MS ?? 4500,
    };
  }

  /**
   * Resuelve el tiempo dinámico de debounce del buffer para procesamiento de mensajes entrantes.
   */
  async getMessageDebounceMs(): Promise<number> {
    try {
      const s = await this.getChannelSettings();
      return typeof s.messageDebounceMs === "number" && s.messageDebounceMs > 0
        ? s.messageDebounceMs
        : this.env.MESSAGE_DEBOUNCE_MS ?? 4500;
    } catch {
      return this.env.MESSAGE_DEBOUNCE_MS ?? 4500;
    }
  }

  async getMaskedAiSettings(): Promise<AiProviderSettings> {
    const raw = await this.getAiSettings();
    return {
      ...raw,
      geminiApiKey: maskSecret(raw.geminiApiKey),
    };
  }

  /**
   * Umbrales en minutos para rescatar casos estancados en atención con IA
   * y desbordar colas de departamentos sin asesores conectados.
   */
  async getAiRescueThresholds(): Promise<{
    waitingMinutes: number;
    stuckMinutes: number;
    queueOverflowMinutes: number;
  }> {
    try {
      const s = await this.getAiSettings();
      return {
        waitingMinutes: s.aiWaitingRescueMinutes ?? 15,
        stuckMinutes: s.aiStuckRescueMinutes ?? 5,
        queueOverflowMinutes: s.queueOverflowMinutes ?? 15,
      };
    } catch {
      return { waitingMinutes: 15, stuckMinutes: 5, queueOverflowMinutes: 15 };
    }
  }

  async getSessionSettings(): Promise<SessionSecuritySettings> {
    const cached = this.cache.get(SESSION_SETTINGS_KEY);
    if (cached && Date.now() - cached.cachedAt < this.CACHE_TTL_MS) {
      return cached.value as SessionSecuritySettings;
    }

    try {
      const dbValue = await this.repo.get<Partial<SessionSecuritySettings>>(SESSION_SETTINGS_KEY);
      const parsed = SessionSecuritySettingsSchema.parse(dbValue ?? {});
      this.cache.set(SESSION_SETTINGS_KEY, { value: parsed, cachedAt: Date.now() });
      return parsed;
    } catch {
      return SessionSecuritySettingsSchema.parse({});
    }
  }

  async updateSessionSettings(
    input: Partial<SessionSecuritySettings>,
    updatedBy?: string,
  ): Promise<SessionSecuritySettings> {
    const current = await this.getSessionSettings();
    const validated = SessionSecuritySettingsSchema.parse({
      inactivityTimeoutMinutes:
        input.inactivityTimeoutMinutes ?? current.inactivityTimeoutMinutes,
      tabCloseGraceSeconds: input.tabCloseGraceSeconds ?? current.tabCloseGraceSeconds,
    });
    await this.repo.set(SESSION_SETTINGS_KEY, validated, updatedBy);
    this.invalidateCache(SESSION_SETTINGS_KEY);
    this.cache.set(SESSION_SETTINGS_KEY, { value: validated, cachedAt: Date.now() });
    return validated;
  }

  async getSettingsAccessPolicy(): Promise<SettingsAccessPolicy> {
    const cached = this.cache.get(SETTINGS_ACCESS_POLICY_KEY);
    if (cached && Date.now() - cached.cachedAt < this.CACHE_TTL_MS) {
      return cached.value as SettingsAccessPolicy;
    }
    try {
      const dbValue = await this.repo.get<Partial<SettingsAccessPolicy>>(SETTINGS_ACCESS_POLICY_KEY);
      const parsed = SettingsAccessPolicySchema.parse(dbValue ?? {});
      this.cache.set(SETTINGS_ACCESS_POLICY_KEY, { value: parsed, cachedAt: Date.now() });
      return parsed;
    } catch {
      return SettingsAccessPolicySchema.parse({});
    }
  }

  async updateSettingsAccessPolicy(
    input: Partial<SettingsAccessPolicy>,
    updatedBy?: string,
  ): Promise<SettingsAccessPolicy> {
    const current = await this.getSettingsAccessPolicy();
    const validated = SettingsAccessPolicySchema.parse({
      tabDepartments: {
        ...current.tabDepartments,
        ...(input.tabDepartments ?? {}),
      },
    });
    await this.repo.set(SETTINGS_ACCESS_POLICY_KEY, validated, updatedBy);
    this.invalidateCache(SETTINGS_ACCESS_POLICY_KEY);
    this.cache.set(SETTINGS_ACCESS_POLICY_KEY, { value: validated, cachedAt: Date.now() });
    return validated;
  }

  async updateChannelSettings(
    input: Partial<WhatsAppChannelSettings>,
    updatedBy?: string,
  ): Promise<WhatsAppChannelSettings> {
    const current = await this.getChannelSettings();

    const merged = {
      provider: input.provider ?? current.provider,
      phoneNumberId: input.phoneNumberId !== undefined ? input.phoneNumberId.trim() : current.phoneNumberId,
      wabaId: input.wabaId !== undefined ? input.wabaId.trim() : current.wabaId,
      accessToken: mergeSecret(input.accessToken, current.accessToken),
      appSecret: mergeSecret(input.appSecret, current.appSecret),
      verifyToken: mergeSecret(input.verifyToken, current.verifyToken),
      zernioApiKey: mergeSecret(input.zernioApiKey, current.zernioApiKey),
      zernioAccountId: input.zernioAccountId !== undefined ? input.zernioAccountId.trim() : current.zernioAccountId,
      zernioWebhookSecret: mergeSecret(input.zernioWebhookSecret, current.zernioWebhookSecret),
      zernioBaseUrl: input.zernioBaseUrl !== undefined ? input.zernioBaseUrl.trim() : current.zernioBaseUrl,
      messageDebounceMs:
        typeof input.messageDebounceMs === "number" && !Number.isNaN(input.messageDebounceMs)
          ? input.messageDebounceMs
          : current.messageDebounceMs,
    };

    const validated = WhatsAppChannelSettingsSchema.parse(merged);
    await this.repo.set(CHANNEL_SETTINGS_KEY, validated, "Configuración de canales de WhatsApp/Zernio", updatedBy);
    this.invalidateCache(CHANNEL_SETTINGS_KEY);
    this.logger.info({ provider: validated.provider }, "Configuración de canales de WhatsApp actualizada exitosamente");

    return this.getMaskedChannelSettings();
  }

  async updateAiSettings(
    input: Partial<AiProviderSettings>,
    updatedBy?: string,
  ): Promise<AiProviderSettings> {
    const current = await this.getAiSettings();

    const merged = {
      provider: input.provider ?? current.provider,
      geminiApiKey: mergeSecret(input.geminiApiKey, current.geminiApiKey),
      geminiModel: input.geminiModel !== undefined ? input.geminiModel.trim() : current.geminiModel,
      geminiEmbeddingModel: input.geminiEmbeddingModel !== undefined ? input.geminiEmbeddingModel.trim() : current.geminiEmbeddingModel,
      geminiEmbeddingDimension: input.geminiEmbeddingDimension ?? current.geminiEmbeddingDimension,
      ollamaBaseUrl: input.ollamaBaseUrl !== undefined ? input.ollamaBaseUrl.trim() : current.ollamaBaseUrl,
      ollamaModel: input.ollamaModel !== undefined ? input.ollamaModel.trim() : current.ollamaModel,
      ollamaEmbeddingModel: input.ollamaEmbeddingModel !== undefined ? input.ollamaEmbeddingModel.trim() : current.ollamaEmbeddingModel,
      ollamaEmbeddingDimension: input.ollamaEmbeddingDimension ?? current.ollamaEmbeddingDimension,
      aiCallTimeoutMs: input.aiCallTimeoutMs ?? current.aiCallTimeoutMs,
      aiQualityTimeoutMs: input.aiQualityTimeoutMs ?? current.aiQualityTimeoutMs,
      aiWaitingRescueMinutes: input.aiWaitingRescueMinutes ?? current.aiWaitingRescueMinutes,
      aiStuckRescueMinutes: input.aiStuckRescueMinutes ?? current.aiStuckRescueMinutes,
      queueOverflowMinutes: input.queueOverflowMinutes ?? current.queueOverflowMinutes,
    };

    const validated = AiProviderSettingsSchema.parse(merged);
    await this.repo.set(AI_SETTINGS_KEY, validated, "Configuración de proveedores de IA y modelos", updatedBy);
    this.invalidateCache(AI_SETTINGS_KEY);
    this.logger.info({ provider: validated.provider, geminiModel: validated.geminiModel, ollamaModel: validated.ollamaModel }, "Configuración de IA actualizada exitosamente");

    return this.getMaskedAiSettings();
  }

  async getTelegramSettings(): Promise<TelegramSettings> {
    const cached = this.cache.get(TELEGRAM_SETTINGS_KEY);
    if (cached && Date.now() - cached.cachedAt < this.CACHE_TTL_MS) {
      return cached.value as TelegramSettings;
    }

    try {
      const dbValue = await this.repo.get<Partial<TelegramSettings>>(TELEGRAM_SETTINGS_KEY);
      const fallback: TelegramSettings = {
        enabled: Boolean(this.env.TELEGRAM_BOT_TOKEN && this.env.TELEGRAM_DEFAULT_CHAT_ID),
        botToken: this.env.TELEGRAM_BOT_TOKEN || "",
        defaultChatId: this.env.TELEGRAM_DEFAULT_CHAT_ID || "",
        topicsEnabled: false,
        topics: DEFAULT_TELEGRAM_TOPICS,
        slaTopicId: null,
        infraTopicId: null,
        digestsTopicId: null,
        digestsEnabled: true,
        digestHours: ["09:00", "14:00", "19:00"],
        timeZone: "America/Guayaquil",
        alertRules: DEFAULT_TELEGRAM_ALERT_RULES,
        slaThresholdMinutes: 15,
        infraAlertMinCases: 3,
        queueSaturationThreshold: 10,
        webhookSecret: "",
        commandsEnabled: true,
        aiCopilotEnabled: false,
        driveMonitor: DEFAULT_TELEGRAM_DRIVE_MONITOR,
      };

      const resolved = TelegramSettingsSchema.parse({
        ...fallback,
        ...(dbValue || {}),
      });

      this.cache.set(TELEGRAM_SETTINGS_KEY, { value: resolved, cachedAt: Date.now() });
      return resolved;
    } catch (err) {
      this.logger.error({ err }, "Error al resolver configuración de Telegram; usando fallback");
      return {
        enabled: false,
        botToken: this.env.TELEGRAM_BOT_TOKEN || "",
        defaultChatId: this.env.TELEGRAM_DEFAULT_CHAT_ID || "",
        topicsEnabled: false,
        topics: DEFAULT_TELEGRAM_TOPICS,
        slaTopicId: null,
        infraTopicId: null,
        digestsTopicId: null,
        digestsEnabled: true,
        digestHours: ["09:00", "14:00", "19:00"],
        timeZone: "America/Guayaquil",
        alertRules: DEFAULT_TELEGRAM_ALERT_RULES,
        slaThresholdMinutes: 15,
        infraAlertMinCases: 3,
        queueSaturationThreshold: 10,
        webhookSecret: "",
        commandsEnabled: true,
        aiCopilotEnabled: false,
        driveMonitor: DEFAULT_TELEGRAM_DRIVE_MONITOR,
      };
    }
  }

  async getMaskedTelegramSettings(): Promise<TelegramSettings> {
    const raw = await this.getTelegramSettings();
    return {
      ...raw,
      botToken: maskTelegramToken(raw.botToken),
      webhookSecret: raw.webhookSecret ? "••••••••••••" : "",
    };
  }

  async updateTelegramSettings(
    input: Partial<TelegramSettings>,
    updatedBy?: string,
  ): Promise<TelegramSettings> {
    const current = await this.getTelegramSettings();

    const merged = {
      enabled: input.enabled !== undefined ? input.enabled : current.enabled,
      botToken: mergeTelegramToken(input.botToken, current.botToken),
      defaultChatId: input.defaultChatId !== undefined ? input.defaultChatId.trim() : current.defaultChatId,
      topicsEnabled: input.topicsEnabled !== undefined ? input.topicsEnabled : (current.topicsEnabled ?? false),
      topics: input.topics !== undefined ? input.topics : current.topics,
      slaTopicId: input.slaTopicId !== undefined ? input.slaTopicId : current.slaTopicId,
      infraTopicId: input.infraTopicId !== undefined ? input.infraTopicId : current.infraTopicId,
      digestsTopicId: input.digestsTopicId !== undefined ? input.digestsTopicId : current.digestsTopicId,
      digestsEnabled: input.digestsEnabled !== undefined ? input.digestsEnabled : current.digestsEnabled,
      digestHours: input.digestHours !== undefined ? input.digestHours : current.digestHours,
      timeZone: input.timeZone !== undefined ? input.timeZone.trim() : current.timeZone,
      alertRules: input.alertRules !== undefined ? input.alertRules : current.alertRules,
      slaThresholdMinutes: input.slaThresholdMinutes ?? current.slaThresholdMinutes,
      infraAlertMinCases: input.infraAlertMinCases ?? current.infraAlertMinCases,
      queueSaturationThreshold: input.queueSaturationThreshold ?? current.queueSaturationThreshold,
      webhookSecret:
        input.webhookSecret !== undefined && !isMaskedValue(input.webhookSecret)
          ? input.webhookSecret.trim()
          : current.webhookSecret,
      commandsEnabled: input.commandsEnabled !== undefined ? input.commandsEnabled : current.commandsEnabled,
      aiCopilotEnabled: input.aiCopilotEnabled !== undefined ? input.aiCopilotEnabled : current.aiCopilotEnabled,
      driveMonitor: input.driveMonitor !== undefined ? input.driveMonitor : current.driveMonitor,
    };

    const validated = TelegramSettingsSchema.parse(merged);
    await this.repo.set(TELEGRAM_SETTINGS_KEY, validated, "Configuración de integración con Telegram", updatedBy);
    this.invalidateCache(TELEGRAM_SETTINGS_KEY);
    this.logger.info({ enabled: validated.enabled, defaultChatId: validated.defaultChatId }, "Configuración de Telegram actualizada exitosamente");

    return this.getMaskedTelegramSettings();
  }

  async getSetupStatus(): Promise<SystemSetupStatus> {
    const channels = await this.getChannelSettings();
    const ai = await this.getAiSettings();

    const isMetaConfigured = Boolean(channels.phoneNumberId.trim() && channels.accessToken.trim());
    const isZernioConfigured = Boolean(channels.zernioAccountId.trim() && channels.zernioApiKey.trim());
    const isChannelConfigured = channels.provider === "meta" ? isMetaConfigured : isZernioConfigured;

    const isGeminiConfigured = Boolean(ai.geminiApiKey.trim());
    const isOllamaConfigured = Boolean(ai.ollamaBaseUrl.trim() && ai.ollamaModel.trim());
    const isAiConfigured = ai.provider === "gemini" ? isGeminiConfigured : isOllamaConfigured;

    let hasDepartments = false;
    if (this.departmentRepo) {
      try {
        const depts = await this.departmentRepo.list();
        hasDepartments = depts.length > 0;
      } catch {
        hasDepartments = false;
      }
    }

    let hasAgents = false;
    if (this.agentRepo) {
      try {
        const agents = await this.agentRepo.list();
        hasAgents = agents.length > 0;
      } catch {
        hasAgents = false;
      }
    }

    return {
      isChannelConfigured,
      isAiConfigured,
      hasDepartments,
      hasAgents,
      isInitialSetupComplete: isChannelConfigured && isAiConfigured && hasDepartments && hasAgents,
      activeChannelProvider: channels.provider,
      activeAiProvider: ai.provider,
    };
  }

  /**
   * Prueba en vivo la conexión con el proveedor de IA (Gemini u Ollama).
   */
  async testAiConnection(input?: Partial<AiProviderSettings>): Promise<TestConnectionResult> {
    const current = await this.getAiSettings();
    const provider = input?.provider ?? current.provider;
    const start = Date.now();

    if (provider === "gemini") {
      const apiKey = mergeSecret(input?.geminiApiKey, current.geminiApiKey);
      const model = input?.geminiModel || current.geminiModel || "gemini-2.5-flash";

      if (!apiKey || apiKey.trim() === "") {
        return {
          ok: false,
          latencyMs: 0,
          message: "API Key de Gemini no configurada",
        };
      }

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
        const res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ parts: [{ text: "ping" }] }],
            generationConfig: { maxOutputTokens: 2 },
          }),
        }).finally(() => clearTimeout(timer));

        const latencyMs = Date.now() - start;

        if (!res.ok) {
          const errData = await res.json().catch(() => null) as { error?: { message?: string } } | null;
          const msg = errData?.error?.message || `HTTP ${res.status}`;
          return {
            ok: false,
            latencyMs,
            message: `Error en Gemini (${model}): ${msg}`,
          };
        }

        return {
          ok: true,
          latencyMs,
          message: `Conexión exitosa con Gemini (${model})`,
          details: { model, provider: "gemini" },
        };
      } catch (err: unknown) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `Error al conectar con Gemini: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    } else {
      // Ollama
      const baseUrl = (input?.ollamaBaseUrl || current.ollamaBaseUrl || "http://localhost:11434").replace(/\/$/, "");
      const model = input?.ollamaModel || current.ollamaModel || "qwen3.5:4b";

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 7000);
        const url = `${baseUrl}/api/tags`;
        const res = await fetch(url, {
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));

        const latencyMs = Date.now() - start;

        if (!res.ok) {
          return {
            ok: false,
            latencyMs,
            message: `Ollama HTTP ${res.status}`,
          };
        }

        const data = await res.json().catch(() => null) as { models?: Array<{ name: string }> } | null;
        const availableModels = data?.models?.map((m) => m.name) || [];
        const hasModel = availableModels.some((m) => m === model || m.startsWith(`${model}:`));

        if (!hasModel) {
          return {
            ok: true,
            warning: true,
            latencyMs,
            message: `Ollama conectado, pero el modelo '${model}' no figura descargado (ejecutá: ollama pull ${model})`,
            details: { baseUrl, model, availableModels },
          };
        }

        return {
          ok: true,
          latencyMs,
          message: `Conexión exitosa con Ollama. Modelo '${model}' listo.`,
          details: { baseUrl, model, availableModels },
        };
      } catch (err: unknown) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `Error al conectar con Ollama en ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  /**
   * Prueba en vivo las credenciales del canal de mensajería (Meta Cloud API o Zernio).
   */
  async testChannelConnection(input?: Partial<WhatsAppChannelSettings>): Promise<TestConnectionResult> {
    const current = await this.getChannelSettings();
    const provider = input?.provider ?? current.provider;
    const start = Date.now();

    if (provider === "meta") {
      const phoneNumberId = input?.phoneNumberId?.trim() || current.phoneNumberId;
      const accessToken = mergeSecret(input?.accessToken, current.accessToken);

      if (!phoneNumberId) {
        return {
          ok: false,
          latencyMs: 0,
          message: "Falta configurar Phone Number ID de Meta",
        };
      }
      if (!accessToken) {
        return {
          ok: false,
          latencyMs: 0,
          message: "Falta configurar Access Token de Meta",
        };
      }

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const url = `https://graph.facebook.com/v21.0/${phoneNumberId}?fields=display_phone_number,verified_name,quality_rating`;
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
          },
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));

        const latencyMs = Date.now() - start;

        if (!res.ok) {
          const errData = await res.json().catch(() => null) as { error?: { message?: string } } | null;
          const msg = errData?.error?.message || `HTTP ${res.status}`;
          return {
            ok: false,
            latencyMs,
            message: `Error Meta Graph API: ${msg}`,
          };
        }

        const data = (await res.json()) as {
          display_phone_number?: string;
          verified_name?: string;
          quality_rating?: string;
          id?: string;
        };

        return {
          ok: true,
          latencyMs,
          message: `Conexión exitosa con Meta Cloud API (${data.display_phone_number || phoneNumberId})`,
          details: {
            phoneNumberId,
            displayPhoneNumber: data.display_phone_number,
            verifiedName: data.verified_name,
            qualityRating: data.quality_rating,
          },
        };
      } catch (err: unknown) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `Error al conectar con Meta Cloud API: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    } else {
      // Zernio
      const apiKey = mergeSecret(input?.zernioApiKey, current.zernioApiKey);
      const accountId = input?.zernioAccountId?.trim() || current.zernioAccountId;
      const baseUrl = (input?.zernioBaseUrl || current.zernioBaseUrl || "https://zernio.com/api/v1").replace(/\/$/, "");

      if (!apiKey) {
        return {
          ok: false,
          latencyMs: 0,
          message: "Falta configurar Zernio API Key",
        };
      }

      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10000);
        const url = `${baseUrl}/accounts`;
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
          },
          signal: controller.signal,
        }).finally(() => clearTimeout(timer));

        const latencyMs = Date.now() - start;

        if (!res.ok) {
          const errText = await res.text().catch(() => "");
          return {
            ok: false,
            latencyMs,
            message: `Error Zernio API (${res.status}): ${errText.slice(0, 150)}`,
          };
        }

        const data = (await res.json().catch(() => null)) as {
          accounts?: Array<{
            _id: string;
            platform: string;
            metadata?: { wabaId?: string; phoneNumberId?: string };
          }>;
        } | null;

        const accounts = data?.accounts || [];
        const matched = accountId ? accounts.find((a) => a._id === accountId) : accounts[0];

        if (accountId && !matched) {
          return {
            ok: true,
            warning: true,
            latencyMs,
            message: `Zernio API Key válida, pero la cuenta '${accountId}' no figura entre las cuentas accesibles`,
            details: { availableAccountsCount: accounts.length },
          };
        }

        return {
          ok: true,
          latencyMs,
          message: `Conexión exitosa con Zernio API (${accounts.length} cuenta(s) disponible(s))`,
          details: {
            accountsCount: accounts.length,
            targetAccountId: accountId || matched?._id,
            accountId: accountId || matched?._id,
            platform: matched?.platform || "whatsapp",
          },
        };
      } catch (err: unknown) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: `Error al conectar con Zernio API: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }

  /**
   * Consulta dinámicamente los modelos compatibles directamente desde la API del proveedor
   * (Google Gemini o Ollama), categorizados por costo, potencia y tipo (inferencia o embeddings).
   * Resguarda secretos: nunca expone la API key en texto plano ni requiere reenviarla si ya existe.
   */
  async listCompatibleAiModels(input?: {
    provider?: "gemini" | "ollama";
    apiKey?: string;
    baseUrl?: string;
  }): Promise<ListAiModelsResult> {
    const current = await this.getAiSettings();
    const provider = input?.provider ?? current.provider;

    if (provider === "gemini") {
      const apiKey = mergeSecret(input?.apiKey, current.geminiApiKey);
      if (!apiKey || apiKey.trim() === "") {
        throw new DomainError("VALIDATION_ERROR", "API Key de Gemini no configurada");
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12000);
      try {
        interface RawGeminiModel {
          name: string;
          displayName?: string;
          description?: string;
          supportedGenerationMethods?: string[];
          inputTokenLimit?: number;
          outputTokenLimit?: number;
        }

        const rawList: RawGeminiModel[] = [];
        let nextPageToken: string | undefined = undefined;

        // Paginación completa para devolver el 100% de los modelos accesibles por la API Key
        do {
          const pageParam: string = nextPageToken ? `&pageToken=${encodeURIComponent(nextPageToken)}` : "";
          const url: string = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}&pageSize=100${pageParam}`;
          const res = await fetch(url, { signal: controller.signal });

          if (!res.ok) {
            const errData = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
            const msg = errData?.error?.message || `HTTP ${res.status}`;
            throw new DomainError("AI_ERROR", `Error de Gemini API: ${msg}`);
          }

          const data = (await res.json()) as { models?: RawGeminiModel[]; nextPageToken?: string };
          if (data.models && Array.isArray(data.models)) {
            rawList.push(...data.models);
          }
          nextPageToken = data.nextPageToken;
        } while (nextPageToken);

        clearTimeout(timer);

        const inferenceModels: AiModelInfo[] = [];
        const embeddingModels: AiModelInfo[] = [];

        for (const m of rawList) {
          const id = m.name.replace(/^models\//, "");
          const lowerId = id.toLowerCase();
          const lowerDesc = (m.description || "").toLowerCase();
          const lowerDisplay = (m.displayName || "").toLowerCase();
          const methods = m.supportedGenerationMethods || [];

          // Excluir modelos deprecados u obsoletos
          const isDeprecated =
            lowerDesc.includes("deprecated") ||
            lowerDisplay.includes("deprecated") ||
            lowerId.includes("gemini-1.0") ||
            lowerId.includes("gemini-pro-vision");

          if (isDeprecated) {
            continue;
          }

          // Clasificación de Inferencia
          if (methods.includes("generateContent")) {
            let tier: AiModelTier = "balanced";
            let tierLabel = "Equilibrado";
            let costTier: 1 | 2 | 3 = 2;
            let recommended = false;

            const fullText = `${id} ${m.displayName || ""} ${m.description || ""}`.toLowerCase();

            const isImage =
              fullText.includes("image") ||
              fullText.includes("banana") ||
              fullText.includes("imagen") ||
              fullText.includes("picture") ||
              fullText.includes("diffusion");

            const isAudio =
              fullText.includes("tts") ||
              fullText.includes("audio") ||
              fullText.includes("voice") ||
              fullText.includes("speech") ||
              fullText.includes("sound");

            if (isImage) {
              tier = "specialized";
              tierLabel = "Generación de Imágenes (Multimedia)";
              costTier = 3;
            } else if (isAudio) {
              tier = "specialized";
              tierLabel = "Audio y Voz / TTS";
              costTier = 2;
            } else if (lowerId.includes("flash-lite") || lowerId.includes("8b")) {
              tier = "economy";
              tierLabel = "Ultra Ligero y Económico (Flash-Lite)";
              costTier = 1;
            } else if (lowerId.includes("pro") || lowerId.includes("ultra")) {
              tier = "performance";
              tierLabel = "Máxima Potencia / Razonamiento Avanzado (Pro)";
              costTier = 3;
            } else if (lowerId.includes("2.5-flash") || lowerId.includes("2.0-flash")) {
              tier = "balanced";
              tierLabel = "Recomendado (Rápido y Óptimo)";
              costTier = 2;
              recommended = true;
            } else if (lowerId.includes("flash")) {
              tier = "balanced";
              tierLabel = "Rápido y Equilibrado (Flash)";
              costTier = 2;
            }

            inferenceModels.push({
              id,
              name: m.displayName || id,
              provider: "gemini",
              type: "inference",
              tier,
              tierLabel,
              description: m.description,
              recommended,
              costTier,
              contextWindow: m.inputTokenLimit,
            });
          }

          // Clasificación de Embeddings
          if (methods.includes("embedContent") || methods.includes("batchEmbedContents")) {
            const isDefault = id === "text-embedding-004";
            embeddingModels.push({
              id,
              name: m.displayName || id,
              provider: "gemini",
              type: "embedding",
              tier: isDefault ? "balanced" : "specialized",
              tierLabel: isDefault ? "Estándar Google (768 dims, Recomendado)" : "Embeddings Google (768 dims)",
              description: m.description,
              recommended: isDefault,
              costTier: 1,
              defaultDimension: 768,
            });
          }
        }

        inferenceModels.sort((a, b) => {
          if (a.recommended && !b.recommended) return -1;
          if (!a.recommended && b.recommended) return 1;
          const tierPriority: Record<AiModelTier, number> = {
            balanced: 1,
            performance: 2,
            economy: 3,
            specialized: 4,
          };
          const pA = tierPriority[a.tier] || 99;
          const pB = tierPriority[b.tier] || 99;
          if (pA !== pB) return pA - pB;
          return a.name.localeCompare(b.name);
        });

        embeddingModels.sort((a, b) => {
          if (a.recommended && !b.recommended) return -1;
          if (!a.recommended && b.recommended) return 1;
          return 0;
        });

        return {
          provider: "gemini",
          inferenceModels,
          embeddingModels,
        };
      } catch (err: unknown) {
        if (err instanceof DomainError) throw err;
        throw new DomainError(
          "AI_ERROR",
          `No se pudieron obtener modelos de Gemini: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      // Ollama
      const baseUrl = (input?.baseUrl || current.ollamaBaseUrl || "http://localhost:11434").replace(/\/$/, "");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);

      try {
        const url = `${baseUrl}/api/tags`;
        const res = await fetch(url, { signal: controller.signal }).finally(() => clearTimeout(timer));

        if (!res.ok) {
          throw new DomainError("AI_ERROR", `Ollama respondió HTTP ${res.status}`);
        }

        interface RawOllamaModel {
          name: string;
          model?: string;
          details?: {
            parameter_size?: string;
            family?: string;
            quantization_level?: string;
          };
        }

        const data = (await res.json()) as { models?: RawOllamaModel[] };
        const rawList = data.models || [];

        const inferenceModels: AiModelInfo[] = [];
        const embeddingModels: AiModelInfo[] = [];

        for (const m of rawList) {
          const id = m.name;
          const lower = id.toLowerCase();
          const paramSize = m.details?.parameter_size || "";

          if (lower.includes("embed") || lower.includes("bge") || lower.includes("minilm")) {
            let dim = 768;
            if (lower.includes("qwen")) dim = 2560;
            else if (lower.includes("bge-m3")) dim = 1024;
            else if (lower.includes("minilm")) dim = 384;

            embeddingModels.push({
              id,
              name: id,
              provider: "ollama",
              type: "embedding",
              tier: "balanced",
              tierLabel: `Embeddings Local (${dim} dims)`,
              costTier: 1,
              recommended: lower.includes("qwen3-embedding") || lower.includes("bge-m3"),
              defaultDimension: dim,
            });
          } else {
            const match = paramSize.match(/^(\d+(?:\.\d+)?)/);
            const paramValue = match?.[1];
            const numParams = paramValue ? parseFloat(paramValue) : 0;

            const isVision = lower.includes("vl") || lower.includes("vision") || lower.includes("llava");

            let tier: AiModelTier = "balanced";
            let tierLabel = `Equilibrado (${paramSize || "Estándar"})`;
            let costTier: 1 | 2 | 3 = 2;
            let recommended = false;

            if (isVision) {
              tier = "specialized";
              tierLabel = `Multimodal / Visión (${paramSize || "Imágenes + Texto"})`;
              costTier = 2;
            } else if (numParams > 0 && numParams <= 5) {
              tier = "economy";
              tierLabel = `Ligero (${paramSize}) / Bajo consumo VRAM`;
              costTier = 1;
              if (lower.includes("qwen3.5:4b") || lower.includes("qwen2.5:3b")) recommended = true;
            } else if (numParams > 16) {
              tier = "performance";
              tierLabel = `Alta Potencia (${paramSize}) / Requiere GPU dedicada`;
              costTier = 3;
            } else {
              tier = "balanced";
              tierLabel = `Equilibrado (${paramSize || "7B-14B"})`;
              costTier = 2;
              if (lower.includes("qwen3.5:9b") || lower.includes("gemma4") || lower.includes("qwen2.5:7b")) {
                recommended = true;
              }
            }

            inferenceModels.push({
              id,
              name: id,
              provider: "ollama",
              type: "inference",
              tier,
              tierLabel,
              recommended,
              costTier,
            });
          }
        }

        inferenceModels.sort((a, b) => {
          if (a.recommended && !b.recommended) return -1;
          if (!a.recommended && b.recommended) return 1;
          return a.costTier - b.costTier;
        });

        return {
          provider: "ollama",
          inferenceModels,
          embeddingModels,
        };
      } catch (err: unknown) {
        if (err instanceof DomainError) throw err;
        throw new DomainError(
          "AI_ERROR",
          `No se pudieron obtener modelos de Ollama (${baseUrl}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Obtiene la topología de infraestructura de red (Routers MikroTik y OLTs) persistida en BD.
   */
  async getNetworkTopology(): Promise<Record<string, any>[]> {
    const cached = this.cache.get(NETWORK_TOPOLOGY_KEY);
    if (cached && Date.now() - cached.cachedAt < this.CACHE_TTL_MS) {
      return cached.value as Record<string, any>[];
    }

    try {
      const dbValue = await this.repo.get<unknown>(NETWORK_TOPOLOGY_KEY);
      const routers = Array.isArray(dbValue)
        ? (dbValue as Record<string, any>[])
        : dbValue && typeof dbValue === "object" && Array.isArray((dbValue as { routers?: unknown }).routers)
          ? (dbValue as { routers: Record<string, any>[] }).routers
          : [];

      this.cache.set(NETWORK_TOPOLOGY_KEY, { value: routers, cachedAt: Date.now() });
      return routers;
    } catch (err) {
      this.logger.error({ err }, "Error al leer topología de red desde BD; retornando lista vacía");
      return [];
    }
  }

  /**
   * Persiste la topología de infraestructura de red (Routers MikroTik y OLTs) en BD.
   */
  async saveNetworkTopology(
    routers: Record<string, any>[],
    updatedBy?: string,
  ): Promise<void> {
    const clean = Array.isArray(routers) ? routers : [];
    await this.repo.set(
      NETWORK_TOPOLOGY_KEY,
      clean,
      "Topología de infraestructura de red (Routers MikroTik y OLTs)",
      updatedBy,
    );
    this.cache.set(NETWORK_TOPOLOGY_KEY, { value: clean, cachedAt: Date.now() });
  }
}

