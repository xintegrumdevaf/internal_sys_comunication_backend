import { Router, type Request } from "express";
import { randomUUID } from "node:crypto";
import net from "node:net";
import multer from "multer";
import { requireRole, requireAuth } from "../../../../shared/http/require-auth";
import { authorizationError, notFound, validationError, businessError } from "../../../../shared/errors/domain-errors";
import type { SystemSettingsService } from "../application/services/system-settings.service";
import type { DepartmentRepositoryPort } from "../../departments/application/ports/department.repository.port";
import type { AgentRepositoryPort } from "../../departments/application/ports/agent.repository.port";
import type { Agent } from "../../departments/domain/agent.entity";
import type { Logger } from "../../../../shared/logging/logger";
import type { TestTelegramConnectionUseCase } from "../../telegram/application/use-cases/test-telegram-connection.use-case";
import type { CheckSystemAlertsUseCase } from "../../telegram/application/use-cases/check-system-alerts.use-case";
import type { SendTelegramDigestUseCase } from "../../telegram/application/use-cases/send-telegram-digest.use-case";
import type { SendTelegramAlertUseCase } from "../../telegram/application/use-cases/send-telegram-alert.use-case";
import type { TelegramGatewayPort } from "../../telegram/application/ports/telegram-gateway.port";
import type { DriveFileSyncStorePort } from "../../telegram/application/ports/drive-file-sync.store.port";
import type { AuditRepositoryPort } from "../../audit/application/ports/audit.repository.port";
import {
  DEFAULT_TELEGRAM_DRIVE_MONITOR,
  computeDriveFileStaleness,
  formatDriveTimestamp,
  formatElapsedHoursLabel,
} from "../../telegram/domain/drive-file-sync.entity";

const uploadTopology = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

export interface SettingsRouterDeps {
  settingsService: SystemSettingsService;
  logger: Logger;
  departmentRepo?: DepartmentRepositoryPort;
  agentRepo?: AgentRepositoryPort;
  testTelegramConnection?: TestTelegramConnectionUseCase;
  checkSystemAlerts?: CheckSystemAlertsUseCase;
  sendTelegramDigest?: SendTelegramDigestUseCase;
  sendTelegramAlert?: SendTelegramAlertUseCase;
  telegramGateway?: TelegramGatewayPort;
  driveFileSyncStore?: DriveFileSyncStorePort;
  auditRepo?: AuditRepositoryPort;
  appPublicUrl?: string;
}

function resolveEffectiveBotToken(incomingToken: unknown, storedToken?: string): string | undefined {
  if (typeof incomingToken === "string") {
    const trimmed = incomingToken.trim();
    if (trimmed !== "" && !trimmed.includes("•") && !trimmed.includes("*")) {
      return trimmed;
    }
  }
  return storedToken && storedToken.trim() !== "" ? storedToken.trim() : undefined;
}

export function createSettingsRouter(deps: SettingsRouterDeps): Router {
  const router = Router();
  const {
    settingsService,
    logger,
    departmentRepo,
    agentRepo,
    testTelegramConnection,
    checkSystemAlerts,
    sendTelegramDigest,
    sendTelegramAlert,
    telegramGateway,
    driveFileSyncStore,
    appPublicUrl,
  } = deps;

  /**
   * GET /api/admin/settings
   * Consulta las configuraciones activas del sistema (con secretos enmascarados).
   * Exclusivo para administradores.
   */
  router.get("/api/admin/settings", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      const [channels, ai, telegram] = await Promise.all([
        settingsService.getMaskedChannelSettings(),
        settingsService.getMaskedAiSettings(),
        settingsService.getMaskedTelegramSettings(),
      ]);
      res.json({
        success: true,
        data: {
          channels,
          ai,
          telegram,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * PUT /api/admin/settings/channels
   * Actualiza la configuración de canales (WhatsApp Cloud / Zernio).
   * Exclusivo para administradores.
   */
  router.put("/api/admin/settings/channels", async (req, res, next) => {
    try {
      const agent = requireRole(req, ["admin"]);
      const updated = await settingsService.updateChannelSettings(req.body, agent.id);
      logger.info({ agentId: agent.id }, "Canales de mensajería actualizados por admin");
      res.json({
        success: true,
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * PUT /api/admin/settings/ai
   * Actualiza la configuración del proveedor de IA (Gemini / Ollama) y modelos.
   * Exclusivo para administradores.
   */
  router.put("/api/admin/settings/ai", async (req, res, next) => {
    try {
      const agent = requireRole(req, ["admin"]);
      const updated = await settingsService.updateAiSettings(req.body, agent.id);
      logger.info({ agentId: agent.id }, "Configuración de IA actualizada por admin");
      res.json({
        success: true,
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/admin/settings/telegram
   * Consulta la configuración de Telegram (token enmascarado).
   * Exclusivo para administradores.
   */
  router.get("/api/admin/settings/telegram", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      const telegram = await settingsService.getMaskedTelegramSettings();
      res.json({
        success: true,
        data: telegram,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * PUT /api/admin/settings/telegram
   * Actualiza la configuración de integración y alertas con Telegram.
   * Exclusivo para administradores.
   */
  router.put("/api/admin/settings/telegram", async (req, res, next) => {
    try {
      const agent = requireRole(req, ["admin"]);
      const updated = await settingsService.updateTelegramSettings(req.body, agent.id);
      logger.info({ agentId: agent.id }, "Configuración de Telegram actualizada por admin");
      res.json({
        success: true,
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/test
   * Valida las credenciales del bot con getMe y opcionalmente envía un mensaje de prueba al chat/topic.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/telegram/test", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      if (!testTelegramConnection) {
        throw validationError("Servicio de prueba de Telegram no disponible");
      }
      const settings = await settingsService.getTelegramSettings();
      const botToken = resolveEffectiveBotToken(req.body?.botToken, settings.botToken);
      const result = await testTelegramConnection.execute({
        ...req.body,
        botToken,
      });
      if (result.migratedToChatId) {
        try {
          await settingsService.updateTelegramSettings({
            defaultChatId: result.migratedToChatId,
          });
        } catch (err) {
          deps.logger.warn({ err }, "no se pudo auto-persistir migratedToChatId en test");
        }
      }
      res.json({
        success: result.ok,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/check-alerts
   * Dispara una evaluación manual inmediata de brechas de SLA y alertas de infraestructura.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/telegram/check-alerts", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      if (!checkSystemAlerts) {
        throw validationError("Servicio centinela de alertas de Telegram no disponible");
      }
      const result = await checkSystemAlerts.execute();
      res.json({
        success: true,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/send-digest
   * Dispara un envío manual inmediato del pulso operativo ejecutivo a Telegram.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/telegram/send-digest", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      if (!sendTelegramDigest) {
        throw businessError("Servicio de pulso operativo (digest) de Telegram no disponible");
      }
      const settings = await settingsService.getTelegramSettings();
      const chatId =
        typeof req.body?.chatId === "string" && req.body.chatId.trim() !== ""
          ? req.body.chatId.trim()
          : (settings.defaultChatId || undefined);
      const botToken = resolveEffectiveBotToken(req.body?.botToken, settings.botToken);

      const result = await sendTelegramDigest.execute({
        forced: true,
        timeLabel: "Manual",
        chatId,
        botToken,
      });

      if (result?.migratedToChatId) {
        try {
          await settingsService.updateTelegramSettings({
            defaultChatId: result.migratedToChatId,
          });
        } catch (err) {
          deps.logger.warn({ err }, "no se pudo auto-persistir migratedToChatId en send-digest");
        }
      }

      res.json({
        success: Boolean(result?.ok),
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/test-alert
   * Envía una alerta reactiva de prueba (SLA, Infraestructura o Saturación de Cola) a Telegram.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/telegram/test-alert", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      if (!sendTelegramAlert) {
        throw businessError("Servicio de alertas de Telegram no disponible");
      }

      const settings = await settingsService.getTelegramSettings();
      const category = (req.body?.category || "SLA") as "SLA" | "INFRASTRUCTURE" | "QUEUE" | "DRIVE_SYNC";
      const chatId =
        typeof req.body?.chatId === "string" && req.body.chatId.trim() !== ""
          ? req.body.chatId.trim()
          : (settings.defaultChatId || undefined);
      const botToken = resolveEffectiveBotToken(req.body?.botToken, settings.botToken);
      const messageThreadId = typeof req.body?.messageThreadId === "number" ? req.body.messageThreadId : undefined;

      let title = "🚨 ALERTA DE PRUEBA: SLA en Riesgo";
      let body = "Esta es una simulación de alerta reactiva enviada desde la configuración del Centinela.";
      const metadata: Record<string, string | number | boolean | null | undefined> = {
        "Entorno": "Prueba en Vivo",
        "Disparado por": "Administrador",
      };

      if (category === "INFRASTRUCTURE") {
        title = "⚡ ALERTA DE PRUEBA: Caída de OLT / Fibra";
        body = "Simulación de corte masivo detectado por concentración anómala de reclamos.";
        metadata["Zona / Sector"] = "Sector Norte - OLT-04";
        metadata["Reclamos simultáneos"] = "6 casos";
      } else if (category === "QUEUE") {
        title = "⚠️ ALERTA DE PRUEBA: Saturación de Cola";
        body = "Simulación de advertencia: clientes esperando superan el umbral con agentes libres insuficientes.";
        metadata["Departamento"] = "Soporte Técnico";
        metadata["En espera"] = "12 clientes";
      } else if (category === "DRIVE_SYNC") {
        title = "📁 ALERTA DE PRUEBA: Monitor de Archivos en Drive";
        body = "Simulación de control de actualización para archivos CONTRATOS / CARTERA en Google Drive.";
        metadata["Archivo"] = "CONTRATOS (ReporteContratos)";
        metadata["Modificado por"] = "Responsable Operativo (prueba@isp.local)";
        metadata["Temporizador"] = `${settings.driveMonitor?.staleThresholdHours ?? 24} h`;
      } else {
        metadata["Caso"] = "CASO-9999 (Juan Pérez)";
        metadata["Tiempo de espera"] = "18 min (Umbral: 15m)";
      }

      const result = await sendTelegramAlert.execute({
        category,
        severity: category === "QUEUE" || category === "DRIVE_SYNC" ? "WARNING" : "CRITICAL",
        title,
        body,
        metadata,
        chatId,
        botToken,
        messageThreadId,
        forced: true,
      });

      if (result?.migratedToChatId) {
        try {
          await settingsService.updateTelegramSettings({
            defaultChatId: result.migratedToChatId,
          });
        } catch (err) {
          deps.logger.warn({ err }, "no se pudo auto-persistir migratedToChatId en test-alert");
        }
      }

      res.json({
        success: Boolean(result?.ok),
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/test-topic
   * Envía un mensaje de prueba a un hilo/tema específico (message_thread_id) de un supergrupo.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/telegram/test-topic", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      if (!telegramGateway) {
        throw businessError("Gateway de Telegram no disponible");
      }

      const settings = await settingsService.getTelegramSettings();
      const chatId = typeof req.body?.chatId === "string" && req.body.chatId.trim() !== ""
        ? req.body.chatId.trim()
        : settings.defaultChatId;

      if (!chatId) {
        throw businessError("Chat ID no configurado ni provisto. Por favor detectá o guardá el Chat ID primero.");
      }

      const botToken = resolveEffectiveBotToken(req.body?.botToken, settings.botToken);

      const threadId = typeof req.body?.threadId === "number" ? req.body.threadId : undefined;
      const topicName = typeof req.body?.topicName === "string" ? req.body.topicName : "Tema";

      const text = [
        `💬 <b>Prueba de Hilo / Tema: ${topicName}</b>`,
        "",
        `Este es un mensaje de prueba para verificar que el <code>message_thread_id: ${threadId ?? "General"}</code> funciona correctamente en este supergrupo.`,
        "",
        `<i>Enviado con éxito desde el Centinela de Operaciones.</i>`,
      ].join("\n");

      const result = await telegramGateway.sendMessage(
        {
          chatId,
          messageThreadId: threadId ?? null,
          text,
          parseMode: "HTML",
        },
        botToken,
      );

      if (result?.migratedToChatId) {
        try {
          await settingsService.updateTelegramSettings({
            defaultChatId: result.migratedToChatId,
          });
        } catch (err) {
          deps.logger.warn({ err }, "no se pudo auto-persistir migratedToChatId en test-topic");
        }
      }

      res.json({
        success: Boolean(result?.ok),
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/set-webhook
   * Registra o actualiza la URL del webhook en api.telegram.org.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/telegram/set-webhook", async (req, res, next) => {
    try {
      const agent = requireRole(req, ["admin"]);
      if (!telegramGateway) {
        throw validationError("Gateway de Telegram no disponible");
      }
      const settings = await settingsService.getTelegramSettings();
      if (!settings.botToken) {
        throw validationError("Debe configurar el botToken de Telegram antes de registrar el webhook");
      }

      const webhookUrl =
        typeof req.body?.webhookUrl === "string" && req.body.webhookUrl.trim() !== ""
          ? req.body.webhookUrl.trim()
          : `${appPublicUrl || ""}/api/v1/telegram/webhook`;

      if (!webhookUrl.startsWith("https://") && !webhookUrl.startsWith("http://")) {
        throw validationError("La URL del webhook debe ser una URL válida (ej. https://tudominio.com/api/v1/telegram/webhook)");
      }

      const secretToken =
        settings.webhookSecret && settings.webhookSecret.trim() !== ""
          ? settings.webhookSecret.trim()
          : randomUUID().replace(/-/g, "");

      await telegramGateway.setWebhook(
        {
          url: webhookUrl,
          secretToken,
          dropPendingUpdates: Boolean(req.body?.dropPendingUpdates),
        },
        settings.botToken,
      );

      // Guardar el secretToken en la configuración del sistema
      await settingsService.updateTelegramSettings({ webhookSecret: secretToken }, agent.id);

      logger.info({ agentId: agent.id, webhookUrl }, "Webhook de Telegram registrado exitosamente");

      res.json({
        success: true,
        data: {
          webhookUrl,
          registered: true,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/telegram/detect-chat
   * Consulta las actualizaciones recientes del bot para detectar automáticamente grupos o supergrupos donde fue añadido.
   */
  router.post("/api/admin/settings/telegram/detect-chat", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);

      if (!telegramGateway || !telegramGateway.getRecentChats) {
        throw businessError("El gateway de Telegram no soporta detección automática de chats");
      }

      const settings = await settingsService.getTelegramSettings();
      const token = resolveEffectiveBotToken(req.body?.botToken, settings.botToken);

      const chats = await telegramGateway.getRecentChats(token);

      res.json({
        success: true,
        data: { chats },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/admin/settings/telegram/drive-files
   * Devuelve el estado actual de actualización de archivos supervisados en Google Drive (CONTRATOS / CARTERA).
   * Exclusivo para administradores.
   */
  router.get("/api/admin/settings/telegram/drive-files", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      const settings = await settingsService.getTelegramSettings();
      const driveSettings = settings.driveMonitor ?? DEFAULT_TELEGRAM_DRIVE_MONITOR;
      const syncState = driveFileSyncStore
        ? await driveFileSyncStore.getState()
        : { updatedAt: null, records: {} };
      const timeZone = settings.timeZone || "America/Guayaquil";

      const files = driveSettings.files.map((cfg) => {
        const record = syncState.records[cfg.key];
        const thresholdHours =
          cfg.staleThresholdHours ?? driveSettings.staleThresholdHours ?? 24;
        const { elapsedHours, isStale } = computeDriveFileStaleness(
          record?.lastModifiedTime,
          thresholdHours,
        );

        return {
          fileKey: cfg.key,
          label: cfg.label,
          expectedFileName: cfg.expectedFileName,
          expectedSheetName: cfg.expectedSheetName ?? null,
          enabled: cfg.enabled,
          thresholdHours,
          fileId: record?.fileId ?? cfg.fileId ?? null,
          fileName: record?.fileName ?? cfg.expectedFileName,
          lastModifiedTime: record?.lastModifiedTime ?? null,
          formattedModifiedTime: record?.lastModifiedTime
            ? formatDriveTimestamp(record.lastModifiedTime, timeZone)
            : null,
          previousModifiedTime: record?.previousModifiedTime ?? null,
          lastModifiedBy: record?.lastModifiedBy ?? null,
          lastModifiedByEmail: record?.lastModifiedByEmail ?? null,
          webViewLink: record?.webViewLink ?? null,
          version: record?.version ?? null,
          lastReportedAt: record?.lastReportedAt ?? null,
          elapsedHours,
          elapsedLabel: elapsedHours !== null ? formatElapsedHoursLabel(elapsedHours) : null,
          isStale,
        };
      });

      res.json({
        success: true,
        data: {
          enabled: driveSettings.enabled,
          staleThresholdHours: driveSettings.staleThresholdHours,
          updatedAt: syncState.updatedAt,
          timeZone,
          files,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/test-ai
   * Prueba en vivo la conexión con el proveedor de IA (Gemini u Ollama).
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/test-ai", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      const result = await settingsService.testAiConnection(req.body);
      res.json({
        success: result.ok,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * POST /api/admin/settings/ai/models
   * Consulta en tiempo real los modelos disponibles directamente desde la API del proveedor
   * (Google Gemini u Ollama) categorizados por costo, rendimiento y tipo.
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/ai/models", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      const result = await settingsService.listCompatibleAiModels(req.body);
      res.json({
        success: true,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });


  /**
   * POST /api/admin/settings/test-channels
   * Prueba en vivo las credenciales del canal de mensajería (Meta Cloud API o Zernio).
   * Exclusivo para administradores.
   */
  router.post("/api/admin/settings/test-channels", async (req, res, next) => {
    try {
      requireRole(req, ["admin"]);
      const result = await settingsService.testChannelConnection(req.body);
      res.json({
        success: result.ok,
        data: result,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/admin/settings/setup-status
   * Consulta el estado general de configuración del sistema (onboarding/wizard).
   */
  router.get("/api/admin/settings/setup-status", async (req, res, next) => {
    try {
      requireAuth(req);
      const status = await settingsService.getSetupStatus();
      res.json({
        success: true,
        data: status,
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * Helper para comunicarse con el microservicio de red MikroTik (internal_sys_api_mikrotik).
   */
  const mikrotikBaseUrl = (process.env.MIKROTIK_SERVICE_URL || "http://localhost:3001/api").replace(/\/+$/, "");

  async function proxyMikrotik(path: string, options: RequestInit = {}): Promise<any> {
    const url = `${mikrotikBaseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const res = await fetch(url, {
      ...options,
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {}),
      },
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, any>;
    if (!res.ok) {
      const msg = data?.message || data?.error?.message || `Error ${res.status} desde microservicio de red`;
      const err = new Error(msg);
      (err as any).statusCode = res.status;
      throw err;
    }
    return data;
  }

  async function agentBelongsToAnyDepartment(agent: Agent, targetDeptIds: string[]): Promise<boolean> {
    if (targetDeptIds.length === 0) return false;
    const directIds = new Set<string>();
    if (agent.primaryDepartmentId) directIds.add(agent.primaryDepartmentId);
    if (agent.departmentIds) agent.departmentIds.forEach((id) => directIds.add(id));
    for (const id of targetDeptIds) {
      if (directIds.has(id)) return true;
      if (agentRepo && (await agentRepo.belongsToDepartment(agent.id, id))) return true;
    }
    return false;
  }

  async function resolveAllowedTabsForAgent(agent: Agent): Promise<Array<"channels" | "ai" | "network" | "coverage">> {
    if (agent.role === "admin") {
      return ["channels", "ai", "network", "coverage"];
    }
    const policy = await settingsService.getSettingsAccessPolicy();
    const tabs: Array<"channels" | "ai" | "network" | "coverage"> = [];
    for (const tab of ["channels", "ai", "network", "coverage"] as const) {
      const configuredIds = policy.tabDepartments[tab] ?? [];
      if (configuredIds.length > 0) {
        if (await agentBelongsToAnyDepartment(agent, configuredIds)) {
          tabs.push(tab);
        }
      } else if (tab === "network" && departmentRepo) {
        const allDepts = await departmentRepo.list();
        const supportIds = allDepts
          .filter((d) => {
            const slug = (d.slug || "").toLowerCase();
            const name = (d.name || "").toLowerCase();
            return (
              slug === "support" ||
              slug === "soporte" ||
              slug === "soporte-tecnico" ||
              slug === "tecnico" ||
              name.includes("soporte") ||
              name.includes("support")
            );
          })
          .map((d) => d.id);
        if (await agentBelongsToAnyDepartment(agent, supportIds)) {
          tabs.push("network");
        }
      }
    }
    return tabs;
  }

  /**
   * Valida acceso a infraestructura de red: permitido para Administradores
   * y usuarios de los departamentos autorizados en `settings.access_policy` (por defecto Soporte).
   */
  async function requireNetworkAccess(
    req: Request,
    options?: { allowAgent?: boolean },
  ): Promise<Agent> {
    const allowedRoles: Array<Agent["role"]> =
      options?.allowAgent === false ? ["admin", "manager"] : ["admin", "manager", "agent"];
    const agent = requireRole(req, allowedRoles);
    if (agent.role === "admin") {
      return agent;
    }

    const allowedTabs = await resolveAllowedTabsForAgent(agent);
    if (allowedTabs.includes("network")) {
      return agent;
    }

    throw authorizationError(
      "Se requiere rol de administrador o pertenecer a un departamento autorizado para gestionar la infraestructura de red",
    );
  }

  function sanitizeNetworkSnapshot(item: Record<string, any> | null | undefined): Record<string, unknown> | null {
    if (!item) return null;
    const copy: Record<string, unknown> = { ...item };
    if ("password" in copy && copy.password) {
      copy.password = "***";
    }
    if (Array.isArray(copy.olts)) {
      copy.olts = copy.olts.map((o: any) =>
        o && typeof o === "object"
          ? { ...o, ...(o.password ? { password: "***" } : {}) }
          : o,
      );
    }
    return copy;
  }

  async function recordNetworkAudit(input: {
    action: string;
    category?: "data_change" | "operational" | "security";
    resourceId: string;
    agent: Agent;
    beforeState?: Record<string, any> | null;
    afterState?: Record<string, any> | null;
    metadata?: Record<string, unknown>;
  }): Promise<void> {
    if (!deps.auditRepo) return;
    await deps.auditRepo.record({
      action: input.action,
      category: input.category ?? "data_change",
      resourceType: "network_infrastructure",
      resourceId: input.resourceId,
      actorType: "agent",
      actorId: input.agent.id,
      departmentId: input.agent.primaryDepartmentId,
      beforeState: sanitizeNetworkSnapshot(input.beforeState) ?? undefined,
      afterState: sanitizeNetworkSnapshot(input.afterState) ?? undefined,
      metadata: {
        actorName: input.agent.name,
        actorRole: input.agent.role,
        ...(input.metadata ?? {}),
      },
    });
  }

  // GET /api/admin/settings/network/routers
  router.get("/api/admin/settings/network/routers", async (req, res, next) => {
    try {
      await requireNetworkAccess(req);
      const localRouters = await settingsService.getNetworkTopology();
      try {
        const data = await proxyMikrotik("/v1/network/routers");
        const remoteRouters = (
          Array.isArray(data) ? data : data.routers || data.data || []
        ) as Record<string, any>[];
        if (remoteRouters.length > 0) {
          // Combinar contraseñas/metadatos locales con los routers remotos
          const merged: Record<string, any>[] = remoteRouters.map((rem): Record<string, any> => {
            const loc = localRouters.find(
              (l) =>
                l.id === rem.id ||
                String(l.name || "").toLowerCase() === String(rem.name || "").toLowerCase(),
            );
            return {
              ...loc,
              ...rem,
              ip: rem.ip || rem.host || loc?.ip || loc?.host || "",
              host: rem.host || rem.ip || loc?.host || loc?.ip || "",
              user: rem.user || rem.username || loc?.user || loc?.username || "admin",
              username: rem.username || rem.user || loc?.username || loc?.user || "admin",
              olts: Array.isArray(rem.olts) && rem.olts.length > 0 ? rem.olts : loc?.olts || [],
            };
          });
          for (const loc of localRouters) {
            const inMerged = merged.some(
              (m) =>
                m.id === loc.id ||
                String(m.name || "").toLowerCase() === String(loc.name || "").toLowerCase(),
            );
            if (!inMerged) {
              merged.push(loc);
            }
          }
          await settingsService.saveNetworkTopology(merged);
          res.json({ success: true, data: merged });
          return;
        }
      } catch (err) {
        logger.warn({ err }, "Microservicio de red no disponible en GET /routers; usando topología persistida en BD");
      }

      res.json({ success: true, data: localRouters });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/settings/network/routers
  router.post("/api/admin/settings/network/routers", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const body = req.body || {};
      const host = body.host || body.ip || "";
      if (!body.name || !host) {
        throw validationError("El router requiere al menos 'name' y 'host' (o 'ip')");
      }

      let remoteRouter: Record<string, any> | null = null;
      try {
        const data = await proxyMikrotik("/v1/network/routers", {
          method: "POST",
          body: JSON.stringify({
            ...body,
            displayName: body.displayName || body.sector || body.name,
            host,
            ip: host,
            port: body.port ?? 8728,
            username: body.username || body.user || "admin",
          }),
        });
        remoteRouter = data.router || data.data || null;
      } catch (err) {
        logger.warn({ err }, "Microservicio de red no disponible al crear router; guardando localmente en BD");
      }

      const localRouters = [...(await settingsService.getNetworkTopology())];
      const newRouter: Record<string, any> = {
        id: remoteRouter?.id || body.id || randomUUID(),
        name: body.name,
        displayName: body.displayName || body.sector || body.name,
        sector: body.sector || body.displayName || body.name,
        host,
        ip: host,
        port: Number(body.port ?? 8728),
        username: body.username || body.user || "admin",
        user: body.user || body.username || "admin",
        password: body.password || "",
        description: body.description || "",
        active: body.active ?? true,
        olts: Array.isArray(remoteRouter?.olts)
          ? remoteRouter.olts
          : Array.isArray(body.olts)
            ? body.olts
            : [],
        ...(remoteRouter || {}),
      };

      const existingIdx = localRouters.findIndex(
        (r) =>
          r.id === newRouter.id ||
          String(r.name || "").toLowerCase() === String(newRouter.name || "").toLowerCase(),
      );
      const previousRouter = existingIdx >= 0 ? localRouters[existingIdx]! : null;
      if (existingIdx >= 0) {
        localRouters[existingIdx] = newRouter;
      } else {
        localRouters.push(newRouter);
      }
      await settingsService.saveNetworkTopology(localRouters, agent.id);
      await recordNetworkAudit({
        action: previousRouter ? "NETWORK_ROUTER_UPDATED" : "NETWORK_ROUTER_CREATED",
        resourceId: String(newRouter.id),
        agent,
        beforeState: previousRouter,
        afterState: newRouter,
        metadata: { routerName: newRouter.name, host: newRouter.host },
      });

      res.status(201).json({ success: true, data: newRouter });
    } catch (err) {
      next(err);
    }
  });

  // PUT /api/admin/settings/network/routers/:id
  router.put("/api/admin/settings/network/routers/:id", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const routerId = String(req.params.id);
      const body = req.body || {};

      let remoteRouter: Record<string, any> | null = null;
      try {
        const data = await proxyMikrotik(`/v1/network/routers/${routerId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        remoteRouter = data.router || data.data || null;
      } catch (err) {
        logger.warn({ err, routerId }, "Microservicio de red no disponible al actualizar router; actualizando en BD");
      }

      const localRouters = [...(await settingsService.getNetworkTopology())];
      const idx = localRouters.findIndex((r) => String(r.id) === routerId);
      const current = idx >= 0 ? localRouters[idx]! : { id: routerId, olts: [] };
      const host = body.host || body.ip || current.host || current.ip || "";

      const updatedRouter: Record<string, any> = {
        ...current,
        ...body,
        ...(remoteRouter || {}),
        id: routerId,
        host,
        ip: host,
        username: body.username || body.user || current.username || current.user || "admin",
        user: body.user || body.username || current.user || current.username || "admin",
        password: body.password !== undefined && body.password !== "" ? body.password : current.password || "",
        olts: Array.isArray(remoteRouter?.olts)
          ? remoteRouter.olts
          : Array.isArray(body.olts)
            ? body.olts
            : current.olts || [],
      };

      if (idx >= 0) {
        localRouters[idx] = updatedRouter;
      } else {
        localRouters.push(updatedRouter);
      }
      await settingsService.saveNetworkTopology(localRouters, agent.id);
      await recordNetworkAudit({
        action: "NETWORK_ROUTER_UPDATED",
        resourceId: routerId,
        agent,
        beforeState: idx >= 0 ? current : null,
        afterState: updatedRouter,
        metadata: { routerName: updatedRouter.name, host: updatedRouter.host },
      });

      res.json({ success: true, data: updatedRouter });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/admin/settings/network/routers/:id
  router.delete("/api/admin/settings/network/routers/:id", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const routerId = String(req.params.id);
      try {
        await proxyMikrotik(`/v1/network/routers/${routerId}`, {
          method: "DELETE",
        });
      } catch (err) {
        logger.warn({ err, routerId }, "Microservicio de red no disponible al eliminar router; eliminando de BD");
      }

      const existingRouters = await settingsService.getNetworkTopology();
      const deletedRouter = existingRouters.find((r) => String(r.id) === routerId) ?? null;
      const localRouters = existingRouters.filter((r) => String(r.id) !== routerId);
      await settingsService.saveNetworkTopology(localRouters, agent.id);
      await recordNetworkAudit({
        action: "NETWORK_ROUTER_DELETED",
        resourceId: routerId,
        agent,
        beforeState: deletedRouter,
        metadata: { routerName: deletedRouter?.name ?? null },
      });

      res.json({ success: true, message: "Router eliminado" });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/admin/settings/network/routers/:id/password
  router.get("/api/admin/settings/network/routers/:id/password", async (req, res, next) => {
    try {
      await requireNetworkAccess(req);
      const routerId = String(req.params.id);
      try {
        const data = await proxyMikrotik(`/v1/network/routers/${routerId}/password`);
        if (data?.password !== undefined) {
          res.json({ success: true, password: data.password });
          return;
        }
      } catch {
        // Fallback a topología local en BD
      }
      const localRouters = await settingsService.getNetworkTopology();
      const found = localRouters.find((r) => String(r.id) === routerId);
      res.json({ success: true, password: found?.password || "" });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/settings/network/routers/:routerId/olts
  router.post("/api/admin/settings/network/routers/:routerId/olts", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const routerId = String(req.params.routerId);
      const body = req.body || {};
      const oltIp = body.ip || body.host || "";
      if (!body.name || !oltIp) {
        throw validationError("La OLT requiere al menos 'name' e 'ip'");
      }

      let remoteOlt: Record<string, any> | null = null;
      try {
        const data = await proxyMikrotik(`/v1/network/routers/${routerId}/olts`, {
          method: "POST",
          body: JSON.stringify({
            ...body,
            displayName: body.displayName || `OLT ${body.name}`,
            ip: oltIp,
            brand: (body.brand || "huawei").toLowerCase(),
            username: body.username || body.user || "admin",
          }),
        });
        remoteOlt = data.olt || data.data || null;
      } catch (err) {
        logger.warn({ err, routerId }, "Microservicio de red no disponible al crear OLT; guardando en BD");
      }

      const localRouters = [...(await settingsService.getNetworkTopology())];
      const rIdx = localRouters.findIndex((r) => String(r.id) === routerId);
      if (rIdx < 0 && !remoteOlt) {
        throw notFound(`No se encontró el router '${routerId}'`);
      }

      const newOlt: Record<string, any> = {
        id: remoteOlt?.id || body.id || randomUUID(),
        name: body.name,
        displayName: body.displayName || `OLT ${body.name}`,
        ip: oltIp,
        host: oltIp,
        brand: (body.brand || "huawei").toLowerCase(),
        model: body.model || "",
        port: Number(body.port ?? 23),
        username: body.username || body.user || "admin",
        user: body.user || body.username || "admin",
        password: body.password || "",
        slot: body.slot,
        ponPorts: Number(body.ponPorts ?? 8),
        ...(remoteOlt || {}),
      };

      if (rIdx >= 0) {
        const routerObj = { ...localRouters[rIdx]! };
        const olts = Array.isArray(routerObj.olts) ? [...routerObj.olts] : [];
        const existingOltIdx = olts.findIndex(
          (o: any) =>
            o.id === newOlt.id ||
            String(o.name || "").toLowerCase() === String(newOlt.name || "").toLowerCase(),
        );
        const previousOlt = existingOltIdx >= 0 ? olts[existingOltIdx]! : null;
        if (existingOltIdx >= 0) {
          olts[existingOltIdx] = newOlt;
        } else {
          olts.push(newOlt);
        }
        routerObj.olts = olts;
        localRouters[rIdx] = routerObj;
        await settingsService.saveNetworkTopology(localRouters, agent.id);
        await recordNetworkAudit({
          action: previousOlt ? "NETWORK_OLT_UPDATED" : "NETWORK_OLT_CREATED",
          resourceId: String(newOlt.id),
          agent,
          beforeState: previousOlt,
          afterState: newOlt,
          metadata: { routerId, oltName: newOlt.name, ip: newOlt.ip },
        });
      }

      res.status(201).json({ success: true, data: newOlt });
    } catch (err) {
      next(err);
    }
  });

  // PUT /api/admin/settings/network/routers/:routerId/olts/:oltId
  router.put("/api/admin/settings/network/routers/:routerId/olts/:oltId", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const routerId = String(req.params.routerId);
      const oltId = String(req.params.oltId);
      const body = req.body || {};

      let remoteOlt: Record<string, any> | null = null;
      try {
        const data = await proxyMikrotik(`/v1/network/routers/${routerId}/olts/${oltId}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
        remoteOlt = data.olt || data.data || null;
      } catch (err) {
        logger.warn({ err, routerId, oltId }, "Microservicio de red no disponible al actualizar OLT; actualizando en BD");
      }

      const localRouters = [...(await settingsService.getNetworkTopology())];
      const rIdx = localRouters.findIndex((r) => String(r.id) === routerId);
      let updatedOlt: Record<string, any> = { id: oltId, ...body, ...(remoteOlt || {}) };

      if (rIdx >= 0) {
        const routerObj = { ...localRouters[rIdx]! };
        const olts = Array.isArray(routerObj.olts) ? [...routerObj.olts] : [];
        const oIdx = olts.findIndex((o: any) => String(o.id) === oltId);
        const currentOlt = oIdx >= 0 ? olts[oIdx]! : { id: oltId };
        const oltIp = body.ip || body.host || currentOlt.ip || currentOlt.host || "";

        updatedOlt = {
          ...currentOlt,
          ...body,
          ...(remoteOlt || {}),
          id: oltId,
          ip: oltIp,
          host: oltIp,
          username: body.username || body.user || currentOlt.username || currentOlt.user || "admin",
          user: body.user || body.username || currentOlt.user || currentOlt.username || "admin",
          password:
            body.password !== undefined && body.password !== ""
              ? body.password
              : currentOlt.password || "",
        };

        if (oIdx >= 0) {
          olts[oIdx] = updatedOlt;
        } else {
          olts.push(updatedOlt);
        }
        routerObj.olts = olts;
        localRouters[rIdx] = routerObj;
        await settingsService.saveNetworkTopology(localRouters, agent.id);
        await recordNetworkAudit({
          action: "NETWORK_OLT_UPDATED",
          resourceId: oltId,
          agent,
          beforeState: oIdx >= 0 ? currentOlt : null,
          afterState: updatedOlt,
          metadata: { routerId, oltName: updatedOlt.name, ip: updatedOlt.ip },
        });
      }

      res.json({ success: true, data: updatedOlt });
    } catch (err) {
      next(err);
    }
  });

  // DELETE /api/admin/settings/network/routers/:routerId/olts/:oltId
  router.delete("/api/admin/settings/network/routers/:routerId/olts/:oltId", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const routerId = String(req.params.routerId);
      const oltId = String(req.params.oltId);
      try {
        await proxyMikrotik(`/v1/network/routers/${routerId}/olts/${oltId}`, {
          method: "DELETE",
        });
      } catch (err) {
        logger.warn({ err, routerId, oltId }, "Microservicio de red no disponible al eliminar OLT; eliminando de BD");
      }

      const localRouters = [...(await settingsService.getNetworkTopology())];
      const rIdx = localRouters.findIndex((r) => String(r.id) === routerId);
      if (rIdx >= 0) {
        const routerObj = { ...localRouters[rIdx]! };
        const existingOlts = Array.isArray(routerObj.olts) ? routerObj.olts : [];
        const deletedOlt = existingOlts.find((o: any) => String(o.id) === oltId) ?? null;
        routerObj.olts = existingOlts.filter((o: any) => String(o.id) !== oltId);
        localRouters[rIdx] = routerObj;
        await settingsService.saveNetworkTopology(localRouters, agent.id);
        await recordNetworkAudit({
          action: "NETWORK_OLT_DELETED",
          resourceId: oltId,
          agent,
          beforeState: deletedOlt,
          metadata: { routerId, oltName: deletedOlt?.name ?? null },
        });
      }

      res.json({ success: true, message: "OLT eliminada" });
    } catch (err) {
      next(err);
    }
  });

  // GET /api/admin/settings/network/routers/:routerId/olts/:oltId/password
  router.get("/api/admin/settings/network/routers/:routerId/olts/:oltId/password", async (req, res, next) => {
    try {
      await requireNetworkAccess(req);
      const routerId = String(req.params.routerId);
      const oltId = String(req.params.oltId);
      try {
        const data = await proxyMikrotik(`/v1/network/routers/${routerId}/olts/${oltId}/password`);
        if (data?.password !== undefined) {
          res.json({ success: true, password: data.password });
          return;
        }
      } catch {
        // Fallback a topología local en BD
      }

      const localRouters = await settingsService.getNetworkTopology();
      const routerObj = localRouters.find((r) => String(r.id) === routerId);
      const oltObj = (Array.isArray(routerObj?.olts) ? routerObj.olts : []).find(
        (o: any) => String(o.id) === oltId,
      );
      res.json({ success: true, password: oltObj?.password || "" });
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/settings/network/test-connection
  router.post("/api/admin/settings/network/test-connection", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req);
      const payload = { ...req.body };
      let parentRouterHost = "";
      let parentRouterPort = 8728;

      // 1. Hidratar datos de router/OLT desde microservicio o desde la topología local en BD
      const lookupRouterId = payload.routerId || payload.id;
      if (lookupRouterId) {
        let matchedRouter: Record<string, any> | undefined;
        try {
          const rData = await proxyMikrotik(`/v1/network/routers/${lookupRouterId}`);
          matchedRouter = rData.router || rData.data || undefined;
        } catch {
          // Fallback a topología persistida en BD local
        }

        const localRouters = await settingsService.getNetworkTopology();
        const localRouter = localRouters.find(
          (r) =>
            String(r.id) === String(lookupRouterId) ||
            String(r.name || "").toLowerCase() === String(lookupRouterId).toLowerCase() ||
            String(r.sector || "").toLowerCase() === String(lookupRouterId).toLowerCase(),
        );

        const combinedRouter = { ...(localRouter || {}), ...(matchedRouter || {}) };
        if (combinedRouter.host || combinedRouter.ip) {
          parentRouterHost = String(combinedRouter.host || combinedRouter.ip);
          parentRouterPort = Number(combinedRouter.port || 8728);
        }

        if (payload.oltId) {
          const oltsList = Array.isArray(combinedRouter.olts)
            ? combinedRouter.olts
            : Array.isArray(localRouter?.olts)
              ? localRouter.olts
              : [];
          const matchedOlt = oltsList.find(
            (o: any) =>
              String(o.id) === String(payload.oltId) ||
              String(o.name || "").toLowerCase() === String(payload.oltId).toLowerCase(),
          );
          if (matchedOlt) {
            payload.host = payload.host || payload.ip || matchedOlt.ip || matchedOlt.host;
            payload.ip = payload.ip || payload.host;
            payload.port = payload.port || matchedOlt.port || 23;
            payload.username = payload.username || matchedOlt.username || matchedOlt.user;
            payload.password = payload.password || matchedOlt.password;
            payload.brand = payload.brand || matchedOlt.brand;
          }
        } else if (!payload.host && !payload.ip && (combinedRouter.host || combinedRouter.ip)) {
          payload.host = combinedRouter.host || combinedRouter.ip;
          payload.ip = payload.host;
          payload.port = payload.port || combinedRouter.port;
          payload.username = payload.username || combinedRouter.username || combinedRouter.user;
          payload.password = payload.password || combinedRouter.password;
        }
      }

      // 2. Intentar prueba en el microservicio de red MikroTik
      try {
        const result = await proxyMikrotik("/v1/network/test-connection", {
          method: "POST",
          body: JSON.stringify(payload),
        });
        await recordNetworkAudit({
          action: "NETWORK_CONNECTION_TESTED",
          category: "operational",
          resourceId: String(payload.oltId || payload.routerId || payload.id || payload.host || payload.ip || "network"),
          agent,
          metadata: {
            routerId: payload.routerId ?? null,
            oltId: payload.oltId ?? null,
            host: payload.host ?? payload.ip ?? null,
            success: result.success ?? true,
          },
        });
        res.json({ success: result.success ?? true, data: result });
        return;
      } catch {
        // 3. Fallback: prueba de socket TCP directa desde el backend si el microservicio no está disponible o falla
        const host = String(payload.host || payload.ip || parentRouterHost || "").trim();
        const isOltTarget = Boolean(payload.oltId || payload.brand || payload.type === "olt");
        const port = Number(payload.port || (isOltTarget ? 23 : parentRouterPort || 8728));

        if (!host) {
          res.json({
            success: false,
            data: {
              success: false,
              latencyMs: 0,
              message: "Debe especificar 'host' o 'ip' para probar la conexión",
            },
          });
          return;
        }

        const probeTcp = (targetHost: string, targetPort: number, timeoutMs = 4500) =>
          new Promise<{ success: boolean; latencyMs: number; message: string }>((resolve) => {
            const start = Date.now();
            const socket = new net.Socket();
            socket.setTimeout(timeoutMs);
            socket.once("connect", () => {
              const latencyMs = Date.now() - start;
              socket.destroy();
              resolve({
                success: true,
                latencyMs,
                message: `Conexión TCP exitosa hacia ${targetHost}:${targetPort} (${latencyMs}ms)`,
              });
            });
            socket.once("timeout", () => {
              socket.destroy();
              resolve({
                success: false,
                latencyMs: Date.now() - start,
                message: `Timeout al conectar hacia ${targetHost}:${targetPort}`,
              });
            });
            socket.once("error", (err) => {
              socket.destroy();
              resolve({
                success: false,
                latencyMs: Date.now() - start,
                message: `No se pudo alcanzar ${targetHost}:${targetPort} (${err.message})`,
              });
            });
            socket.connect(targetPort, targetHost);
          });

        let tcpResult = await probeTcp(host, port);

        // Si es una OLT en red privada detrás de un router MikroTik y el salto directo no es alcanzable sin el microservicio,
        // verificamos conectividad hacia el router cabecera para informar con precisión
        if (!tcpResult.success && isOltTarget && parentRouterHost && parentRouterHost !== host) {
          const parentProbe = await probeTcp(parentRouterHost, parentRouterPort);
          if (parentProbe.success) {
            tcpResult = {
              success: true,
              latencyMs: parentProbe.latencyMs,
              message: `Router cabecera alcanzable en ${parentRouterHost}:${parentRouterPort} (${parentProbe.latencyMs}ms) para OLT ${host}`,
            };
          }
        }

        res.json({ success: tcpResult.success, data: tcpResult });
      }
    } catch (err) {
      next(err);
    }
  });

  // POST /api/admin/settings/network/import
  // Permite subir un archivo o payload JSON directamente desde el Frontend con la topología completa
  router.post(
    "/api/admin/settings/network/import",
    uploadTopology.any(),
    async (req, res, next) => {
      try {
        const agent = await requireNetworkAccess(req);

        let payload: any = req.body;
        const uploadedFile =
          req.file ?? (Array.isArray(req.files) && req.files.length > 0 ? req.files[0] : undefined);

        if (uploadedFile?.buffer) {
          try {
            payload = JSON.parse(uploadedFile.buffer.toString("utf-8"));
          } catch {
            throw validationError("El archivo adjunto no contiene un JSON válido");
          }
        } else if (typeof req.body?.json === "string") {
          try {
            payload = JSON.parse(req.body.json);
          } catch {
            throw validationError("El campo 'json' no contiene un JSON válido");
          }
        } else if (typeof req.body === "string") {
          try {
            payload = JSON.parse(req.body);
          } catch {
            throw validationError("El cuerpo de la petición no contiene un JSON válido");
          }
        }

        const extractRoutersArray = (source: any): any[] | null => {
          if (!source) return null;
          if (Array.isArray(source)) return source;
          if (Array.isArray(source.routers)) return source.routers;
          if (Array.isArray(source.data?.routers)) return source.data.routers;
          if (Array.isArray(source.data)) return source.data;
          if (Array.isArray(source.topology?.routers)) return source.topology.routers;
          if (typeof source === "object" && (source.name || source.sector) && (source.ip || source.host || source.address || source.mikrotik)) {
            return [source];
          }
          const candidateMap =
            source.routers && typeof source.routers === "object" && !Array.isArray(source.routers)
              ? source.routers
              : source.topology && typeof source.topology === "object" && !Array.isArray(source.topology)
                ? source.topology
                : typeof source === "object" && !Array.isArray(source)
                  ? source
                  : null;
          if (candidateMap) {
            const entries = Object.entries(candidateMap).filter(
              ([k, v]) =>
                k !== "exportedAt" &&
                k !== "version" &&
                v &&
                typeof v === "object" &&
                !Array.isArray(v) &&
                ((v as any).ip || (v as any).host || (v as any).address || (v as any).mikrotik || (v as any).olts),
            );
            if (entries.length > 0) {
              return entries.map(([key, val]) => ({
                name: (val as any).name || key,
                sector: (val as any).sector || key,
                ...(val as Record<string, any>),
              }));
            }
          }
          return null;
        };

        const rawRouters = extractRoutersArray(payload);

        if (!rawRouters || rawRouters.length === 0) {
          throw validationError("El cuerpo o archivo debe contener un arreglo de 'routers'");
        }

        // 1. Consultar routers existentes (microservicio si está activo + respaldo local en BD)
        const localRouters = [...(await settingsService.getNetworkTopology())];
        const listData = await proxyMikrotik("/v1/network/routers").catch(() => ({ routers: [] }));
        const remoteRouters = (
          Array.isArray(listData) ? listData : listData.routers || listData.data || []
        ) as Array<{
          id: string;
          name?: string;
          sector?: string;
          olts?: Array<{ id: string; name?: string }>;
        }>;

        const results: Array<{
          routerName: string;
          routerId: string;
          status: "created" | "existing";
          olts: Array<{ oltName: string; status: "created" | "existing" | "error" }>;
        }> = [];

        for (const rawItem of rawRouters) {
          if (!rawItem || typeof rawItem !== "object") continue;
          const mktSub = rawItem.mikrotik && typeof rawItem.mikrotik === "object" ? rawItem.mikrotik : {};
          const item = { ...mktSub, ...rawItem };
          const routerName = String(item.name || item.sector || item.displayName || "").trim();
          const routerHost = String(
            item.host || item.ip || item.address || mktSub.host || mktSub.ip || "",
          ).trim();
          if (!routerName || !routerHost) continue;

          const existingRemote = remoteRouters.find(
            (r) =>
              String(r.name || "").toLowerCase() === routerName.toLowerCase() ||
              (item.sector &&
                r.sector &&
                String(r.sector).toLowerCase() === String(item.sector).toLowerCase()) ||
              (item.displayName &&
                r.name &&
                String(r.name).toLowerCase() === String(item.displayName).toLowerCase()),
          );

          const existingLocalIdx = localRouters.findIndex(
            (r) =>
              String(r.name || "").toLowerCase() === routerName.toLowerCase() ||
              (item.sector &&
                r.sector &&
                String(r.sector).toLowerCase() === String(item.sector).toLowerCase()),
          );
          const existingLocal = existingLocalIdx >= 0 ? localRouters[existingLocalIdx] : undefined;

          let routerId = existingRemote?.id || existingLocal?.id || item.id || "";
          let status: "created" | "existing" = existingRemote || existingLocal ? "existing" : "created";

          if (!existingRemote) {
            try {
              const created = await proxyMikrotik("/v1/network/routers", {
                method: "POST",
                body: JSON.stringify({
                  name: routerName,
                  displayName: item.displayName || item.sector || routerName,
                  sector: item.sector || item.displayName || routerName,
                  host: routerHost,
                  ip: routerHost,
                  port: Number(item.port ?? mktSub.port ?? 8728),
                  username: item.username || item.user || mktSub.username || mktSub.user || "admin",
                  password: item.password || item.pass || mktSub.password || mktSub.pass || "",
                  description: item.description || "",
                }),
              });
              routerId =
                created.router?.id || created.data?.id || created.id || routerId || randomUUID();
              status = "created";
            } catch (err) {
              logger.warn(
                { err, routerName },
                "Microservicio de red no disponible o rechazó creación al importar router; guardando en BD local",
              );
              if (!routerId) {
                routerId = randomUUID();
              }
            }
          }

          const oltResults: Array<{ oltName: string; status: "created" | "existing" | "error" }> = [];
          const normalizedOlts: Record<string, any>[] = Array.isArray(existingLocal?.olts)
            ? [...existingLocal.olts]
            : [];

          const rawOltsList: any[] = Array.isArray(item.olts)
            ? item.olts
            : item.olts && typeof item.olts === "object"
              ? Object.entries(item.olts).map(([k, v]) =>
                v && typeof v === "object" ? { name: (v as any).name || k, ...(v as object) } : null,
              ).filter(Boolean)
              : [];

          if (routerId && rawOltsList.length > 0) {
            const currentRemoteOlts = Array.isArray(existingRemote?.olts) ? existingRemote.olts : [];
            for (const olt of rawOltsList) {
              if (!olt || typeof olt !== "object") continue;
              const oltName = String(olt.name || olt.id || "").trim();
              const oltIp = String(olt.ip || olt.host || olt.address || "").trim();
              if (!oltName || !oltIp) continue;

              const oltExistsRemote = currentRemoteOlts.some(
                (o) => String(o.name || "").toLowerCase() === oltName.toLowerCase(),
              );
              const existingOltLocalIdx = normalizedOlts.findIndex(
                (o) => String(o.name || "").toLowerCase() === oltName.toLowerCase(),
              );
              const existingOltLocal =
                existingOltLocalIdx >= 0 ? normalizedOlts[existingOltLocalIdx] : undefined;

              let oltId = existingOltLocal?.id || olt.id || randomUUID();

              if (oltExistsRemote) {
                oltResults.push({ oltName, status: "existing" });
              } else {
                try {
                  const createdOlt = await proxyMikrotik(`/v1/network/routers/${routerId}/olts`, {
                    method: "POST",
                    body: JSON.stringify({
                      name: oltName,
                      displayName: olt.displayName || `OLT ${oltName}`,
                      ip: oltIp,
                      brand: String(olt.brand || "huawei").toLowerCase(),
                      model: olt.model || "",
                      port: Number(olt.port ?? 23),
                      username: olt.username || olt.user || "admin",
                      password: olt.password || olt.pass || "",
                      slot: olt.slot,
                      ponPorts: Number(olt.ponPorts ?? 8),
                    }),
                  });
                  oltId = createdOlt.olt?.id || createdOlt.data?.id || createdOlt.id || oltId;
                  oltResults.push({ oltName, status: "created" });
                } catch {
                  // Aunque el microservicio esté apagado o devuelva conflicto, la OLT queda importada en la BD local
                  oltResults.push({
                    oltName,
                    status: existingOltLocal ? "existing" : "created",
                  });
                }
              }

              const oltRecord: Record<string, any> = {
                ...(existingOltLocal || {}),
                id: oltId,
                name: oltName,
                displayName: olt.displayName || `OLT ${oltName}`,
                ip: oltIp,
                host: oltIp,
                brand: String(olt.brand || "huawei").toLowerCase(),
                model: olt.model ?? existingOltLocal?.model ?? "",
                port: Number(olt.port ?? existingOltLocal?.port ?? 23),
                username: olt.username || olt.user || existingOltLocal?.username || "admin",
                user: olt.user || olt.username || existingOltLocal?.user || "admin",
                password: olt.password ?? olt.pass ?? existingOltLocal?.password ?? "",
                slot: olt.slot ?? existingOltLocal?.slot,
                ponPorts: Number(olt.ponPorts ?? existingOltLocal?.ponPorts ?? 8),
              };

              if (existingOltLocalIdx >= 0) {
                normalizedOlts[existingOltLocalIdx] = oltRecord;
              } else {
                normalizedOlts.push(oltRecord);
              }
            }
          }

          const routerRecord: Record<string, any> = {
            ...(existingLocal || {}),
            id: routerId,
            name: routerName,
            displayName: item.displayName || item.sector || routerName,
            sector: item.sector || existingLocal?.sector || item.displayName || routerName,
            host: routerHost,
            ip: routerHost,
            port: Number(item.port ?? mktSub.port ?? existingLocal?.port ?? 8728),
            username:
              item.username || item.user || mktSub.username || mktSub.user || existingLocal?.username || "admin",
            user:
              item.user || item.username || mktSub.user || mktSub.username || existingLocal?.user || "admin",
            password:
              item.password ?? item.pass ?? mktSub.password ?? mktSub.pass ?? existingLocal?.password ?? "",
            description: item.description ?? existingLocal?.description ?? "",
            active: item.active ?? true,
            olts: normalizedOlts,
          };

          if (existingLocalIdx >= 0) {
            localRouters[existingLocalIdx] = routerRecord;
          } else {
            localRouters.push(routerRecord);
          }

          results.push({
            routerName,
            routerId,
            status,
            olts: oltResults,
          });
        }

        await settingsService.saveNetworkTopology(localRouters, agent.id);
        await recordNetworkAudit({
          action: "NETWORK_TOPOLOGY_IMPORTED",
          resourceId: "network.topology",
          agent,
          metadata: { processedRouters: results.length },
        });

        res.status(200).json({
          success: true,
          message: `Importación completada: ${results.length} routers procesados`,
          data: results,
          routers: localRouters,
        });
      } catch (err) {
        next(err);
      }
    },
  );

  // GET /api/admin/settings/network/export
  // Exporta la topología actual completa con contraseñas descifradas para administradores autorizados
  router.get("/api/admin/settings/network/export", async (req, res, next) => {
    try {
      const agent = await requireNetworkAccess(req, { allowAgent: false });
      const localRouters = await settingsService.getNetworkTopology();
      let routers: any[] = localRouters;
      try {
        const data = await proxyMikrotik("/v1/network/routers");
        const remote = (data.routers || data.data || []) as any[];
        if (remote.length > 0) {
          routers = remote;
        }
      } catch {
        // Fallback a topología local persistida en BD
      }

      // Resolver contraseñas descifradas para que el archivo sea un backup completo e importable
      const fullRouters = await Promise.all(
        routers.map(async (router) => {
          const localMatch = localRouters.find(
            (l) =>
              l.id === router.id ||
              String(l.name || "").toLowerCase() === String(router.name || "").toLowerCase(),
          );
          let routerPassword = router.password || localMatch?.password || "";
          if (router.id) {
            try {
              const passData = await proxyMikrotik(`/v1/network/routers/${router.id}/password`);
              if (passData && passData.password) {
                routerPassword = passData.password;
              }
            } catch {
              // Mantener valor previo si falla
            }
          }

          const rawOlts =
            Array.isArray(router.olts) && router.olts.length > 0
              ? router.olts
              : Array.isArray(localMatch?.olts)
                ? localMatch.olts
                : [];

          const olts = await Promise.all(
            rawOlts.map(async (olt: any) => {
              const localOltMatch = (Array.isArray(localMatch?.olts) ? localMatch.olts : []).find(
                (lo: any) =>
                  lo.id === olt.id ||
                  String(lo.name || "").toLowerCase() === String(olt.name || "").toLowerCase(),
              );
              let oltPassword = olt.password || localOltMatch?.password || "";
              if (router.id && olt.id) {
                try {
                  const oltPassData = await proxyMikrotik(
                    `/v1/network/routers/${router.id}/olts/${olt.id}/password`,
                  );
                  if (oltPassData && oltPassData.password) {
                    oltPassword = oltPassData.password;
                  }
                } catch {
                  // Mantener valor previo si falla
                }
              }
              return {
                ...localOltMatch,
                ...olt,
                password: oltPassword,
              };
            }),
          );

          return {
            ...localMatch,
            ...router,
            password: routerPassword,
            olts,
          };
        }),
      );

      await recordNetworkAudit({
        action: "NETWORK_TOPOLOGY_EXPORTED",
        category: "security",
        resourceId: "network.topology",
        agent,
        metadata: { exportedRouters: fullRouters.length },
      });

      res.json({
        success: true,
        data: {
          exportedAt: new Date().toISOString(),
          routers: fullRouters,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/settings/ai-status
   * Estado resumido de conectividad de la IA (sin secretos), accesible a todos los roles autenticados.
   */
  router.get("/api/settings/ai-status", async (req, res, next) => {
    try {
      requireAuth(req);
      const status = await deps.settingsService.getPublicAiStatus();
      res.json({ data: status });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/settings/session-policy
   * Accesible a cualquier agente autenticado para conocer el tiempo de inactividad configurado.
   */
  router.get("/api/settings/session-policy", async (req, res, next) => {
    try {
      requireAuth(req);
      const policy = await deps.settingsService.getSessionSettings();
      res.json({ data: policy });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/settings/access-policy
   * Devuelve las pestañas de configuración habilitadas para el usuario actual.
   */
  router.get("/api/settings/access-policy", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      const [policy, allowedTabs] = await Promise.all([
        settingsService.getSettingsAccessPolicy(),
        resolveAllowedTabsForAgent(agent),
      ]);
      res.json({
        data: {
          allowedTabs,
          tabDepartments: agent.role === "admin" ? policy.tabDepartments : undefined,
        },
      });
    } catch (err) {
      next(err);
    }
  });

  /**
   * PUT /api/admin/settings/access-policy
   * Configura qué departamentos pueden acceder a cada pestaña de Configuración.
   */
  router.put("/api/admin/settings/access-policy", async (req, res, next) => {
    try {
      const admin = requireRole(req, ["admin"]);
      const before = await settingsService.getSettingsAccessPolicy();
      const updated = await settingsService.updateSettingsAccessPolicy(req.body ?? {}, admin.id);
      if (deps.auditRepo) {
        await deps.auditRepo.record({
          action: "SETTINGS_ACCESS_POLICY_UPDATED",
          category: "security",
          resourceType: "settings",
          resourceId: "settings.access_policy",
          actorType: "agent",
          actorId: admin.id,
          departmentId: admin.primaryDepartmentId,
          beforeState: before,
          afterState: updated,
          metadata: updated,
        });
      }
      res.json({ data: updated });
    } catch (err) {
      next(err);
    }
  });

  /**
   * GET /api/admin/settings/session
   */
  router.get("/api/admin/settings/session", async (req, res, next) => {
    try {
      requireRole(req, ["admin", "manager"]);
      const policy = await deps.settingsService.getSessionSettings();
      res.json({ data: policy });
    } catch (err) {
      next(err);
    }
  });

  /**
   * PUT /api/admin/settings/session
   */
  router.put("/api/admin/settings/session", async (req, res, next) => {
    try {
      const admin = requireRole(req, ["admin"]);
      const before = await deps.settingsService.getSessionSettings();
      const updated = await deps.settingsService.updateSessionSettings(req.body ?? {}, admin.id);
      if (deps.auditRepo) {
        await deps.auditRepo.record({
          action: "SESSION_POLICY_UPDATED",
          category: "security",
          resourceType: "settings",
          resourceId: "security.session",
          actorType: "agent",
          actorId: admin.id,
          departmentId: admin.primaryDepartmentId,
          beforeState: before,
          afterState: updated,
          metadata: updated,
        });
      }
      res.json({ data: updated });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
