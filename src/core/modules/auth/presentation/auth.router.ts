import { Router } from "express";
import { z } from "zod";
import { validationError } from "../../../../shared/errors/domain-errors";
import { env } from "../../../../shared/config/env";
import { SESSION_COOKIE_NAME, sessionCookieOptions } from "../../../../shared/http/cookies";
import { requireAuth } from "../../../../shared/http/require-auth";
import { toPublicAgentDto } from "../../departments/presentation/agent-dto.mapper";
import type { LoginUseCase } from "../application/use-cases/login.use-case";
import type { LogoutUseCase } from "../application/use-cases/logout.use-case";
import type { ChangePasswordUseCase } from "../application/use-cases/change-password.use-case";
import type { UpdateAgentAvailabilityUseCase } from "../application/use-cases/update-agent-availability.use-case";
import type { AuditRepositoryPort } from "../../audit/application/ports/audit.repository.port";
import type { AgentRepositoryPort } from "../../departments/application/ports/agent.repository.port";
import type { SessionStorePort } from "../application/ports/session-store.port";
import type { SessionLifecycleService } from "../application/services/session-lifecycle.service";
import type { SessionLogoutReason } from "../domain/agent-session.entity";
import { verifyErpSsoJwt } from "../application/erp-sso-jwt.verifier";

export type AuthRouterDeps = {
  login: LoginUseCase;
  logout: LogoutUseCase;
  changePassword: ChangePasswordUseCase;
  updateAvailability: UpdateAgentAvailabilityUseCase;
  sessionTtlSeconds: number;
  auditRepo?: AuditRepositoryPort;
  agentRepo?: AgentRepositoryPort;
  sessionStore?: SessionStorePort;
  sessionLifecycle?: SessionLifecycleService;
};

const loginBodySchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(8),
});

const availabilityBodySchema = z
  .object({
    availabilityStatus: z.enum(["available", "paused", "offline"]).optional(),
    autoAssignEnabled: z.boolean().optional(),
    activeDepartmentIds: z.array(z.string().uuid()).optional(),
  })
  .refine(
    (data) =>
      data.availabilityStatus !== undefined ||
      data.autoAssignEnabled !== undefined ||
      data.activeDepartmentIds !== undefined,
    { message: "Must provide availabilityStatus, autoAssignEnabled or activeDepartmentIds" },
  );

/**
 * docs/spec/06_BACKEND_GAPS.md §1.b — login con credenciales reales.
 * Estas 4 rutas son las UNICAS de todo el backend que no requieren sesion
 * previa via `requireAuth` (login obviamente no puede exigirla; logout y
 * me/change-password si la exigen, pero cada una lo hace explicito abajo).
 */
export function createAuthRouter(deps: AuthRouterDeps): Router {
  const router = Router();

  router.post("/api/auth/login", async (req, res, next) => {
    try {
      const parsed = loginBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw validationError(parsed.error.issues.map((issue) => issue.message).join(", "));
      }
      const { agent, session } = await deps.login.execute(parsed.data);

      const sessionRecord = deps.sessionLifecycle
        ? await deps.sessionLifecycle
            .openSession({
              agentId: agent.id,
              token: session.token,
              ipAddress: req.ip,
              userAgent: req.headers["user-agent"] as string,
            })
            .catch(() => null)
        : null;
      const policy = deps.sessionLifecycle ? await deps.sessionLifecycle.getPolicy() : null;

      if (deps.auditRepo) {
        void deps.auditRepo
          .record({
            action: "AGENT_LOGIN",
            category: "security",
            resourceType: "auth",
            resourceId: agent.id,
            actorType: "agent",
            actorId: agent.id,
            departmentId: agent.primaryDepartmentId,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] as string,
            correlationId: (req as unknown as { correlationId?: string }).correlationId,
            metadata: {
              email: agent.email,
              sessionId: sessionRecord?.id ?? null,
              loggedInAt: sessionRecord?.loggedInAt.toISOString() ?? new Date().toISOString(),
            },
          })
          .catch(() => undefined);
      }

      const freshAgent = deps.agentRepo ? ((await deps.agentRepo.findById(agent.id)) ?? agent) : agent;
      res.cookie(SESSION_COOKIE_NAME, session.token, sessionCookieOptions(env, deps.sessionTtlSeconds));
      res.json({
        data: toPublicAgentDto(freshAgent),
        token: session.token,
        ...(sessionRecord
          ? {
              session: {
                id: sessionRecord.id,
                loggedInAt: sessionRecord.loggedInAt.toISOString(),
                inactivityTimeoutMinutes: policy?.inactivityTimeoutMinutes ?? 120,
              },
            }
          : {}),
      });
    } catch (error) {
      if (deps.auditRepo && req.body?.email) {
        void deps.auditRepo
          .record({
            action: "AGENT_LOGIN_FAILED",
            category: "security",
            resourceType: "auth",
            resourceId: String(req.body.email),
            actorType: "agent",
            actorId: null,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] as string,
            correlationId: (req as unknown as { correlationId?: string }).correlationId,
            metadata: { email: req.body.email },
          })
          .catch(() => undefined);
      }
      next(error);
    }
  });

  router.post("/api/auth/sso-exchange", async (req, res, next) => {
    try {
      const erpToken =
        typeof req.body?.erpToken === "string" ? req.body.erpToken.trim() : "";
      if (!erpToken || !deps.agentRepo || !deps.sessionStore) {
        throw validationError("erpToken es requerido para intercambio SSO.");
      }

      const claims = verifyErpSsoJwt(erpToken);
      const agents = await deps.agentRepo.list();
      const activeAgents = agents.filter((a) => a.active);
      const matched =
        (claims.email
          ? activeAgents.find((a) => a.email.toLowerCase() === claims.email.toLowerCase())
          : undefined) ??
        activeAgents.find((a) => a.role === claims.role) ??
        (claims.role === "manager" ? activeAgents.find((a) => a.role === "admin") : undefined) ??
        activeAgents[0];

      if (!matched) {
        throw validationError("No hay agente ISP activo disponible para sesión SSO.");
      }

      const session = await deps.sessionStore.create(matched.id, deps.sessionTtlSeconds);
      if (deps.sessionLifecycle) {
        await deps.sessionLifecycle
          .openSession({
            agentId: matched.id,
            token: session.token,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] as string,
          })
          .catch(() => null);
      }
      res.cookie(SESSION_COOKIE_NAME, session.token, sessionCookieOptions(env, deps.sessionTtlSeconds));
      res.json({ data: { ...toPublicAgentDto(matched), mustChangePassword: false }, token: session.token });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/auth/logout", async (req, res, next) => {
    try {
      const rawReason = typeof req.body?.reason === "string" ? req.body.reason : "manual";
      const reason: SessionLogoutReason =
        rawReason === "inactivity_timeout" || rawReason === "tab_closed" ? rawReason : "manual";

      let closedSession = null;
      if (req.sessionToken && deps.sessionLifecycle) {
        closedSession = await deps.sessionLifecycle
          .closeSessionByToken(req.sessionToken, reason)
          .catch(() => null);
      } else {
        if (req.agent) {
          try {
            await deps.updateAvailability.execute({
              agentId: req.agent.id,
              availabilityStatus: "offline",
              autoAssignEnabled: false,
            });
          } catch {
            // No bloquea el logout si falla actualizar la disponibilidad
          }
        }
        if (req.sessionToken) {
          await deps.logout.execute(req.sessionToken);
        }
      }

      if (deps.auditRepo && req.agent && reason === "manual") {
        void deps.auditRepo
          .record({
            action: "AGENT_LOGOUT",
            category: "security",
            resourceType: "auth",
            resourceId: req.agent.id,
            actorType: "agent",
            actorId: req.agent.id,
            departmentId: req.agent.primaryDepartmentId,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] as string,
            correlationId: (req as unknown as { correlationId?: string }).correlationId,
            metadata: {
              email: req.agent.email,
              logoutReason: reason,
              sessionId: closedSession?.id ?? null,
              loggedInAt: closedSession?.loggedInAt.toISOString() ?? null,
              loggedOutAt: closedSession?.loggedOutAt?.toISOString() ?? new Date().toISOString(),
              durationSeconds: closedSession?.durationSeconds ?? null,
            },
          })
          .catch(() => undefined);
      }
      res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/auth/heartbeat", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      if (req.sessionToken && deps.sessionLifecycle) {
        const { expired } = await deps.sessionLifecycle.recordRealActivity(req.sessionToken);
        if (expired) {
          res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
          res.status(401).json({
            error: {
              type: "SESSION_EXPIRED",
              message: "Tu sesión expiró por inactividad. Inicia sesión nuevamente.",
            },
          });
          return;
        }
        const policy = await deps.sessionLifecycle.getPolicy();
        res.json({
          data: {
            ok: true,
            agentId: agent.id,
            lastActivityAt: new Date().toISOString(),
            inactivityTimeoutMinutes: policy.inactivityTimeoutMinutes,
          },
        });
        return;
      }
      res.json({ data: { ok: true, agentId: agent.id, lastActivityAt: new Date().toISOString() } });
    } catch (error) {
      next(error);
    }
  });

  router.get("/api/auth/me", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      res.json({ data: toPublicAgentDto(agent) });
    } catch (error) {
      next(error);
    }
  });

  router.post("/api/auth/change-password", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      const parsed = changePasswordBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw validationError(parsed.error.issues.map((issue) => issue.message).join(", "));
      }
      await deps.changePassword.execute({ agentId: agent.id, ...parsed.data });

      if (deps.auditRepo) {
        void deps.auditRepo
          .record({
            action: "AGENT_PASSWORD_CHANGED",
            category: "security",
            resourceType: "agent",
            resourceId: agent.id,
            actorType: "agent",
            actorId: agent.id,
            departmentId: agent.primaryDepartmentId,
            ipAddress: req.ip,
            userAgent: req.headers["user-agent"] as string,
            correlationId: (req as unknown as { correlationId?: string }).correlationId,
          })
          .catch(() => undefined);
      }

      res.status(204).send();
    } catch (error) {
      next(error);
    }
  });

  const handleUpdateAvailability = async (
    req: Parameters<Parameters<typeof router.patch>[1]>[0],
    res: Parameters<Parameters<typeof router.patch>[1]>[1],
    next: Parameters<Parameters<typeof router.patch>[1]>[2],
  ) => {
    try {
      const agent = requireAuth(req);
      const parsed = availabilityBodySchema.safeParse(req.body);
      if (!parsed.success) {
        throw validationError(parsed.error.issues.map((issue) => issue.message).join(", "));
      }
      const updated = await deps.updateAvailability.execute({
        agentId: agent.id,
        availabilityStatus: parsed.data.availabilityStatus,
        autoAssignEnabled: parsed.data.autoAssignEnabled,
        activeDepartmentIds: parsed.data.activeDepartmentIds,
        ipAddress: req.ip,
        userAgent: req.headers["user-agent"] as string,
        correlationId: (req as unknown as { correlationId?: string }).correlationId,
      });
      res.json({ data: toPublicAgentDto(updated) });
    } catch (error) {
      next(error);
    }
  };

  router.patch("/api/auth/me/availability", handleUpdateAvailability);
  router.put("/api/auth/me/availability", handleUpdateAvailability);

  return router;
}
