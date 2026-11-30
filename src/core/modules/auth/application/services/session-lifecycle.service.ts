import { createHash } from "node:crypto";
import type { Logger } from "../../../../../shared/logging/logger";
import type { AuditRepositoryPort } from "../../../audit/application/ports/audit.repository.port";
import type { AgentRepositoryPort } from "../../../departments/application/ports/agent.repository.port";
import type { RealtimeBroadcaster } from "../../../realtime/application/realtime-broadcaster";
import type { SystemSettingsService } from "../../../settings/application/services/system-settings.service";
import type {
  AgentSessionRecord,
  SessionLogoutReason,
} from "../../domain/agent-session.entity";
import type { AgentSessionRepositoryPort } from "../ports/agent-session.repository.port";
import type { SessionStorePort } from "../ports/session-store.port";

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type SessionLifecycleDeps = {
  sessionRepo: AgentSessionRepositoryPort;
  sessionStore: SessionStorePort;
  agentRepo: AgentRepositoryPort;
  settingsService?: Pick<SystemSettingsService, "getSessionSettings">;
  broadcaster?: Pick<RealtimeBroadcaster, "isUserConnected">;
  auditRepo?: AuditRepositoryPort;
  logger: Logger;
  checkIntervalMs?: number;
};

/**
 * Gestiona el ciclo de vida real de sesiones de agentes:
 * - Persistencia de entrada, última actividad real, salida y duración en `agent_session`.
 * - Cierre automático al cerrar la pestaña tras una ventana de gracia (sin romper F5).
 * - Expiración automática por inactividad real según `inactivityTimeoutMinutes`.
 */
export class SessionLifecycleService {
  private readonly lastTouchCache = new Map<string, number>();
  private readonly pendingTabCloseTimers = new Map<string, NodeJS.Timeout>();
  private readonly activeTokensByAgent = new Map<string, Set<string>>();
  private watcherTimer: NodeJS.Timeout | null = null;
  private isSweeping = false;

  constructor(private readonly deps: SessionLifecycleDeps) {}

  start(): void {
    if (this.watcherTimer) return;
    const interval = this.deps.checkIntervalMs ?? 60_000;
    this.watcherTimer = setInterval(() => {
      void this.expireInactiveSessions().catch((err) => {
        this.deps.logger.error({ err }, "error en watcher de expiración de sesiones inactivas");
      });
    }, interval);
  }

  stop(): void {
    if (this.watcherTimer) {
      clearInterval(this.watcherTimer);
      this.watcherTimer = null;
    }
    for (const timer of this.pendingTabCloseTimers.values()) {
      clearTimeout(timer);
    }
    this.pendingTabCloseTimers.clear();
  }

  async getPolicy(): Promise<{ inactivityTimeoutMinutes: number; tabCloseGraceSeconds: number }> {
    if (!this.deps.settingsService) {
      return { inactivityTimeoutMinutes: 120, tabCloseGraceSeconds: 25 };
    }
    return this.deps.settingsService.getSessionSettings();
  }

  async openSession(input: {
    agentId: string;
    token: string;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<AgentSessionRecord> {
    this.cancelTabClose(input.agentId);

    const tokenHash = hashSessionToken(input.token);
    const record = await this.deps.sessionRepo.create({
      agentId: input.agentId,
      tokenHash,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
    });

    const tokenSet = this.activeTokensByAgent.get(input.agentId) ?? new Set<string>();
    tokenSet.add(input.token);
    this.activeTokensByAgent.set(input.agentId, tokenSet);
    this.lastTouchCache.set(tokenHash, Date.now());

    // Al iniciar una sesión nueva (login explícito), el agente entra en presencia "available"
    // pero siempre con autoAssignEnabled en false para evitar asignaciones sorpresa al loguearse.
    // (Las recargas F5 no ejecutan openSession, por lo que conservan su elección en turno.)
    try {
      await this.deps.agentRepo.update(input.agentId, {
        availabilityStatus: "available",
        autoAssignEnabled: false,
      });
    } catch {
      // No bloquea el login si falla el update de presencia
    }

    return record;
  }

  async recordRealActivity(token: string, now: Date = new Date()): Promise<{ expired: boolean }> {
    const tokenHash = hashSessionToken(token);
    const policy = await this.getPolicy();
    const record = this.deps.sessionRepo.findByTokenHash
      ? await this.deps.sessionRepo.findByTokenHash(tokenHash)
      : await this.deps.sessionRepo.findOpenByTokenHash(tokenHash);

    if (record?.loggedOutAt) {
      await this.deps.sessionStore.destroy(token).catch(() => undefined);
      this.lastTouchCache.delete(tokenHash);
      return { expired: true };
    }

    if (record) {
      const inactiveMs = now.getTime() - record.lastActivityAt.getTime();
      if (inactiveMs >= policy.inactivityTimeoutMinutes * 60_000) {
        await this.closeSessionByToken(token, "inactivity_timeout", now);
        return { expired: true };
      }
    }

    const lastWrite = this.lastTouchCache.get(tokenHash) ?? 0;
    if (now.getTime() - lastWrite >= 30_000) {
      this.lastTouchCache.set(tokenHash, now.getTime());
      await this.deps.sessionRepo.touchActivity(tokenHash, now);
    }

    return { expired: false };
  }

  async isTokenExpiredByInactivity(token: string, now: Date = new Date()): Promise<boolean> {
    const tokenHash = hashSessionToken(token);
    const record = this.deps.sessionRepo.findByTokenHash
      ? await this.deps.sessionRepo.findByTokenHash(tokenHash)
      : await this.deps.sessionRepo.findOpenByTokenHash(tokenHash);
    if (!record) return false;

    if (record.loggedOutAt) {
      await this.deps.sessionStore.destroy(token).catch(() => undefined);
      this.lastTouchCache.delete(tokenHash);
      return true;
    }

    const policy = await this.getPolicy();
    const inactiveMs = now.getTime() - record.lastActivityAt.getTime();
    if (inactiveMs >= policy.inactivityTimeoutMinutes * 60_000) {
      await this.closeSessionByToken(token, "inactivity_timeout", now);
      return true;
    }
    return false;
  }

  async closeSessionByToken(
    token: string,
    reason: SessionLogoutReason,
    now: Date = new Date(),
  ): Promise<AgentSessionRecord | null> {
    const tokenHash = hashSessionToken(token);
    this.lastTouchCache.delete(tokenHash);

    await this.deps.sessionStore.destroy(token).catch(() => undefined);
    const closed = await this.deps.sessionRepo.closeByTokenHash(tokenHash, reason, now);

    if (closed) {
      const set = this.activeTokensByAgent.get(closed.agentId);
      set?.delete(token);
      if (set && set.size === 0) {
        this.activeTokensByAgent.delete(closed.agentId);
      }
      await this.syncAgentOfflineIfNoOpenSessions(closed, reason);
    }

    return closed;
  }

  scheduleTabClose(agentId: string, token?: string | null): void {
    this.cancelTabClose(agentId);

    void this.getPolicy()
      .then((policy) => {
        const delayMs = policy.tabCloseGraceSeconds * 1000;
        const timer = setTimeout(() => {
          this.pendingTabCloseTimers.delete(agentId);
          if (this.deps.broadcaster?.isUserConnected(agentId)) {
            return;
          }
          void this.handleConfirmedTabClose(agentId, token).catch((err) => {
            this.deps.logger.warn({ err, agentId }, "error cerrando sesión tras cierre de pestaña");
          });
        }, delayMs);
        this.pendingTabCloseTimers.set(agentId, timer);
      })
      .catch(() => undefined);
  }

  cancelTabClose(agentId: string): void {
    const existing = this.pendingTabCloseTimers.get(agentId);
    if (existing) {
      clearTimeout(existing);
      this.pendingTabCloseTimers.delete(agentId);
    }
  }

  async expireInactiveSessions(now: Date = new Date()): Promise<number> {
    if (this.isSweeping) return 0;
    this.isSweeping = true;
    try {
      const policy = await this.getPolicy();
      const cutoff = new Date(now.getTime() - policy.inactivityTimeoutMinutes * 60_000);
      const expired = await this.deps.sessionRepo.listExpiredOpenSessions(cutoff, 50);

      let closedCount = 0;
      for (const session of expired) {
        const closed = await this.deps.sessionRepo.closeOpenById(
          session.id,
          "inactivity_timeout",
          now,
        );
        if (!closed) continue;

        // Revocar cualquier token en memoria asociado al hash para que Redis lo rechace de inmediato
        const tokens = this.activeTokensByAgent.get(session.agentId);
        if (tokens) {
          for (const tk of [...tokens]) {
            if (hashSessionToken(tk) === session.tokenHash) {
              await this.deps.sessionStore.destroy(tk).catch(() => undefined);
              tokens.delete(tk);
            }
          }
        }

        await this.syncAgentOfflineIfNoOpenSessions(closed, "inactivity_timeout");
        closedCount += 1;
      }

      return closedCount;
    } finally {
      this.isSweeping = false;
    }
  }

  private async handleConfirmedTabClose(agentId: string, token?: string | null): Promise<void> {
    if (token) {
      await this.closeSessionByToken(token, "tab_closed");
      return;
    }
    const knownTokens = this.activeTokensByAgent.get(agentId);
    if (knownTokens && knownTokens.size > 0) {
      for (const tk of [...knownTokens]) {
        await this.closeSessionByToken(tk, "tab_closed");
      }
      return;
    }
    await this.deps.agentRepo.update(agentId, {
      availabilityStatus: "offline",
      autoAssignEnabled: false,
    });
  }

  private async syncAgentOfflineIfNoOpenSessions(
    closed: AgentSessionRecord,
    reason: SessionLogoutReason,
  ): Promise<void> {
    const remaining = await this.deps.sessionRepo.countOpenSessionsByAgent(closed.agentId);
    if (remaining === 0) {
      await this.deps.agentRepo
        .update(closed.agentId, {
          availabilityStatus: "offline",
          autoAssignEnabled: false,
        })
        .catch(() => undefined);
    }

    if (this.deps.auditRepo && reason !== "manual") {
      const action =
        reason === "inactivity_timeout"
          ? "AGENT_SESSION_EXPIRED_INACTIVITY"
          : "AGENT_SESSION_CLOSED_TAB";
      const agent = await this.deps.agentRepo.findById(closed.agentId).catch(() => null);
      await this.deps.auditRepo
        .record({
          action,
          category: "security",
          resourceType: "auth",
          resourceId: closed.agentId,
          actorType: "system",
          actorId: closed.agentId,
          departmentId: agent?.primaryDepartmentId ?? null,
          metadata: {
            sessionId: closed.id,
            logoutReason: reason,
            loggedInAt: closed.loggedInAt.toISOString(),
            loggedOutAt: closed.loggedOutAt?.toISOString() ?? null,
            durationSeconds: closed.durationSeconds ?? 0,
            email: agent?.email ?? null,
          },
        })
        .catch(() => undefined);
    }
  }
}
