import { describe, expect, it, vi } from "vitest";
import {
  SessionLifecycleService,
  hashSessionToken,
} from "../../src/core/modules/auth/application/services/session-lifecycle.service";
import { UpdateAgentAvailabilityUseCase } from "../../src/core/modules/auth/application/use-cases/update-agent-availability.use-case";
import type { AgentSessionRecord } from "../../src/core/modules/auth/domain/agent-session.entity";
import type { Agent } from "../../src/core/modules/departments/domain/agent.entity";

function makeLogger() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: vi.fn(),
  } as unknown as Parameters<typeof SessionLifecycleService["prototype"]["start"]> extends never
    ? never
    : ConstructorParameters<typeof SessionLifecycleService>[0]["logger"];
}

function makeAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: "agent-1",
    name: "Ana Soporte",
    email: "ana@isp.local",
    role: "agent",
    primaryDepartmentId: "dept-1",
    departmentIds: ["dept-1", "dept-2"],
    activeDepartmentIds: ["dept-1"],
    active: true,
    mustChangePassword: false,
    autoAssignEnabled: false,
    availabilityStatus: "offline",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function makeSessionRecord(overrides: Partial<AgentSessionRecord> = {}): AgentSessionRecord {
  return {
    id: "sess-1",
    agentId: "agent-1",
    tokenHash: hashSessionToken("tok-1"),
    loggedInAt: new Date("2026-11-30T10:00:00Z"),
    lastActivityAt: new Date("2026-11-30T10:00:00Z"),
    loggedOutAt: null,
    logoutReason: null,
    durationSeconds: 0,
    ipAddress: "127.0.0.1",
    userAgent: "Vitest",
    ...overrides,
  };
}

describe("SessionLifecycleService", () => {
  it("openSession persiste la sesión, marca presencia available y garantiza autoAssignEnabled en false", async () => {
    const sessionRepo = {
      create: vi.fn().mockResolvedValue(makeSessionRecord()),
      findByTokenHash: vi.fn(),
      findOpenByTokenHash: vi.fn(),
      touchActivity: vi.fn(),
      closeByTokenHash: vi.fn(),
      closeOpenById: vi.fn(),
      listExpiredOpenSessions: vi.fn(),
      countOpenSessionsByAgent: vi.fn(),
      list: vi.fn(),
      getStats: vi.fn(),
    };
    const sessionStore = {
      create: vi.fn(),
      get: vi.fn(),
      touch: vi.fn(),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    const agentRepo = {
      findById: vi.fn().mockResolvedValue(makeAgent({ autoAssignEnabled: true })),
      update: vi.fn().mockResolvedValue(
        makeAgent({ availabilityStatus: "available", autoAssignEnabled: false }),
      ),
    } as unknown as ConstructorParameters<typeof SessionLifecycleService>[0]["agentRepo"];

    const service = new SessionLifecycleService({
      sessionRepo,
      sessionStore,
      agentRepo,
      logger: makeLogger(),
    });

    await service.openSession({
      agentId: "agent-1",
      token: "tok-1",
      ipAddress: "10.0.0.1",
      userAgent: "Chrome",
    });

    expect(sessionRepo.create).toHaveBeenCalledWith({
      agentId: "agent-1",
      tokenHash: hashSessionToken("tok-1"),
      ipAddress: "10.0.0.1",
      userAgent: "Chrome",
    });
    expect(agentRepo.update).toHaveBeenCalledWith("agent-1", {
      availabilityStatus: "available",
      autoAssignEnabled: false,
    });
  });

  it("revoca sesión expirada por inactividad real y desactiva autoAssignEnabled", async () => {
    const loggedInAt = new Date("2026-11-30T08:00:00Z");
    const lastActivityAt = new Date("2026-11-30T08:00:00Z");
    const now = new Date("2026-11-30T10:05:00Z"); // 125 min (> 120 min)

    const closedRecord = makeSessionRecord({
      loggedInAt,
      lastActivityAt,
      loggedOutAt: now,
      logoutReason: "inactivity_timeout",
      durationSeconds: 7500,
    });

    const sessionRepo = {
      create: vi.fn(),
      findByTokenHash: vi.fn().mockResolvedValue(makeSessionRecord({ loggedInAt, lastActivityAt })),
      findOpenByTokenHash: vi.fn().mockResolvedValue(makeSessionRecord({ loggedInAt, lastActivityAt })),
      touchActivity: vi.fn(),
      closeByTokenHash: vi.fn().mockResolvedValue(closedRecord),
      closeOpenById: vi.fn(),
      listExpiredOpenSessions: vi.fn(),
      countOpenSessionsByAgent: vi.fn().mockResolvedValue(0),
      list: vi.fn(),
      getStats: vi.fn(),
    };
    const sessionStore = {
      create: vi.fn(),
      get: vi.fn(),
      touch: vi.fn(),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    const agentRepo = {
      findById: vi.fn().mockResolvedValue(makeAgent()),
      update: vi.fn().mockResolvedValue(makeAgent({ availabilityStatus: "offline", autoAssignEnabled: false })),
    } as unknown as ConstructorParameters<typeof SessionLifecycleService>[0]["agentRepo"];
    const auditRepo = {
      record: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<ConstructorParameters<typeof SessionLifecycleService>[0]["auditRepo"]>;

    const service = new SessionLifecycleService({
      sessionRepo,
      sessionStore,
      agentRepo,
      settingsService: {
        getSessionSettings: vi.fn().mockResolvedValue({
          inactivityTimeoutMinutes: 120,
          tabCloseGraceSeconds: 25,
        }),
      },
      auditRepo,
      logger: makeLogger(),
    });

    const isExpired = await service.isTokenExpiredByInactivity("tok-1", now);

    expect(isExpired).toBe(true);
    expect(sessionStore.destroy).toHaveBeenCalledWith("tok-1");
    expect(sessionRepo.closeByTokenHash).toHaveBeenCalledWith(
      hashSessionToken("tok-1"),
      "inactivity_timeout",
      now,
    );
    expect(agentRepo.update).toHaveBeenCalledWith("agent-1", {
      availabilityStatus: "offline",
      autoAssignEnabled: false,
    });
    expect(auditRepo.record).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "AGENT_SESSION_EXPIRED_INACTIVITY",
        category: "security",
        resourceId: "agent-1",
      }),
    );
  });

  it("rechaza un token cuya sesión ya fue cerrada en BD (ej. tras reinicio del servidor)", async () => {
    const alreadyClosed = makeSessionRecord({
      loggedOutAt: new Date("2026-11-30T11:00:00Z"),
      logoutReason: "inactivity_timeout",
    });

    const sessionRepo = {
      create: vi.fn(),
      findByTokenHash: vi.fn().mockResolvedValue(alreadyClosed),
      findOpenByTokenHash: vi.fn().mockResolvedValue(null),
      touchActivity: vi.fn(),
      closeByTokenHash: vi.fn(),
      closeOpenById: vi.fn(),
      listExpiredOpenSessions: vi.fn(),
      countOpenSessionsByAgent: vi.fn(),
      list: vi.fn(),
      getStats: vi.fn(),
    };
    const sessionStore = {
      create: vi.fn(),
      get: vi.fn(),
      touch: vi.fn(),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    const agentRepo = {
      findById: vi.fn(),
      update: vi.fn(),
    } as unknown as ConstructorParameters<typeof SessionLifecycleService>[0]["agentRepo"];

    const service = new SessionLifecycleService({
      sessionRepo,
      sessionStore,
      agentRepo,
      logger: makeLogger(),
    });

    const result = await service.recordRealActivity("tok-1", new Date("2026-11-30T11:05:00Z"));
    expect(result.expired).toBe(true);
    expect(sessionStore.destroy).toHaveBeenCalledWith("tok-1");
    expect(sessionRepo.touchActivity).not.toHaveBeenCalled();
  });

  it("expireInactiveSessions cierra sesiones vencidas en lote y marca agente offline", async () => {
    const now = new Date("2026-11-30T12:00:00Z");
    const expiredSession = makeSessionRecord({
      lastActivityAt: new Date("2026-11-30T09:00:00Z"),
    });
    const closedSession = makeSessionRecord({
      lastActivityAt: new Date("2026-11-30T09:00:00Z"),
      loggedOutAt: now,
      logoutReason: "inactivity_timeout",
      durationSeconds: 7200,
    });

    const sessionRepo = {
      create: vi.fn(),
      findByTokenHash: vi.fn(),
      findOpenByTokenHash: vi.fn(),
      touchActivity: vi.fn(),
      closeByTokenHash: vi.fn(),
      closeOpenById: vi.fn().mockResolvedValue(closedSession),
      listExpiredOpenSessions: vi.fn().mockResolvedValue([expiredSession]),
      countOpenSessionsByAgent: vi.fn().mockResolvedValue(0),
      list: vi.fn(),
      getStats: vi.fn(),
    };
    const sessionStore = {
      create: vi.fn(),
      get: vi.fn(),
      touch: vi.fn(),
      destroy: vi.fn().mockResolvedValue(undefined),
    };
    const agentRepo = {
      findById: vi.fn().mockResolvedValue(makeAgent()),
      update: vi.fn().mockResolvedValue(makeAgent({ availabilityStatus: "offline", autoAssignEnabled: false })),
    } as unknown as ConstructorParameters<typeof SessionLifecycleService>[0]["agentRepo"];

    const service = new SessionLifecycleService({
      sessionRepo,
      sessionStore,
      agentRepo,
      settingsService: {
        getSessionSettings: vi.fn().mockResolvedValue({
          inactivityTimeoutMinutes: 60,
          tabCloseGraceSeconds: 25,
        }),
      },
      logger: makeLogger(),
    });

    const closedCount = await service.expireInactiveSessions(now);

    expect(closedCount).toBe(1);
    expect(sessionRepo.closeOpenById).toHaveBeenCalledWith("sess-1", "inactivity_timeout", now);
    expect(agentRepo.update).toHaveBeenCalledWith("agent-1", {
      availabilityStatus: "offline",
      autoAssignEnabled: false,
    });
  });
});

describe("UpdateAgentAvailabilityUseCase (Presencia vs Asignación Automática)", () => {
  it("pasar presencia a paused apaga automáticamente autoAssignEnabled", async () => {
    const current = makeAgent({ availabilityStatus: "available", autoAssignEnabled: true });
    const updated = makeAgent({ availabilityStatus: "paused", autoAssignEnabled: false });

    const agentRepo = {
      findById: vi.fn().mockResolvedValue(current),
      update: vi.fn().mockResolvedValue(updated),
    } as unknown as ConstructorParameters<typeof UpdateAgentAvailabilityUseCase>[0]["agentRepo"];
    const drainQueue = {
      drainQueueForAgent: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<
      ConstructorParameters<typeof UpdateAgentAvailabilityUseCase>[0]["drainQueue"]
    >;

    const useCase = new UpdateAgentAvailabilityUseCase({
      agentRepo,
      drainQueue,
      logger: makeLogger(),
    });

    const res = await useCase.execute({
      agentId: "agent-1",
      availabilityStatus: "paused",
      autoAssignEnabled: true, // aunque intente dejarlo true, paused prevalece
    });

    expect(agentRepo.update).toHaveBeenCalledWith("agent-1", {
      availabilityStatus: "paused",
      autoAssignEnabled: false,
    });
    expect(res.autoAssignEnabled).toBe(false);
    expect(drainQueue.drainQueueForAgent).not.toHaveBeenCalled();
  });

  it("pasar presencia a available mantiene autoAssignEnabled independiente si estaba apagado", async () => {
    const current = makeAgent({ availabilityStatus: "paused", autoAssignEnabled: false });
    const updated = makeAgent({ availabilityStatus: "available", autoAssignEnabled: false });

    const agentRepo = {
      findById: vi.fn().mockResolvedValue(current),
      update: vi.fn().mockResolvedValue(updated),
    } as unknown as ConstructorParameters<typeof UpdateAgentAvailabilityUseCase>[0]["agentRepo"];

    const useCase = new UpdateAgentAvailabilityUseCase({
      agentRepo,
      logger: makeLogger(),
    });

    const res = await useCase.execute({
      agentId: "agent-1",
      availabilityStatus: "available",
    });

    expect(agentRepo.update).toHaveBeenCalledWith("agent-1", {
      availabilityStatus: "available",
    });
    expect(res.availabilityStatus).toBe("available");
    expect(res.autoAssignEnabled).toBe(false);
  });

  it("activar autoAssignEnabled pasa presencia a available y dispara drainQueueForAgent", async () => {
    const current = makeAgent({ availabilityStatus: "paused", autoAssignEnabled: false });
    const updated = makeAgent({ availabilityStatus: "available", autoAssignEnabled: true });

    const agentRepo = {
      findById: vi.fn().mockResolvedValue(current),
      update: vi.fn().mockResolvedValue(updated),
    } as unknown as ConstructorParameters<typeof UpdateAgentAvailabilityUseCase>[0]["agentRepo"];
    const drainQueue = {
      drainQueueForAgent: vi.fn().mockResolvedValue(undefined),
    } as unknown as NonNullable<
      ConstructorParameters<typeof UpdateAgentAvailabilityUseCase>[0]["drainQueue"]
    >;

    const useCase = new UpdateAgentAvailabilityUseCase({
      agentRepo,
      drainQueue,
      logger: makeLogger(),
    });

    await useCase.execute({
      agentId: "agent-1",
      autoAssignEnabled: true,
    });

    expect(agentRepo.update).toHaveBeenCalledWith("agent-1", {
      availabilityStatus: "available",
      autoAssignEnabled: true,
    });
    expect(drainQueue.drainQueueForAgent).toHaveBeenCalledWith("agent-1");
  });
});
