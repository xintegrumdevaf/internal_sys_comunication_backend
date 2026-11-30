import type { NextFunction, Request, Response } from "express";
import { env } from "../../../../shared/config/env";
import { parseCookies, SESSION_COOKIE_NAME, sessionCookieOptions } from "../../../../shared/http/cookies";
import type { AgentRepositoryPort } from "../../departments/application/ports/agent.repository.port";
import type { SessionStorePort } from "../application/ports/session-store.port";
import type { SessionLifecycleService } from "../application/services/session-lifecycle.service";

export type SessionMiddlewareDeps = {
  sessionStore: SessionStorePort;
  agentRepo: AgentRepositoryPort;
  sessionTtlSeconds: number;
  sessionLifecycle?: SessionLifecycleService;
};

/**
 * Corre en TODAS las requests (excepto health/webhook de WhatsApp) y pobla
 * `req.agent` a partir de la sesión real.
 *
 * Respeta el temporizador de inactividad configurable (`inactivityTimeoutMinutes`):
 * - Peticiones marcadas con `x-background-poll: 1` (refetches automáticos de UI) NO renuevan
 *   la última actividad real del usuario, evitando sesiones eternas sin uso.
 * - Si la sesión superó el tiempo máximo de inactividad, se revoca en el acto.
 */
export function createSessionMiddleware(deps: SessionMiddlewareDeps) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    req.agent = null;
    req.sessionToken = null;

    const authHeader = req.header("authorization");
    const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;
    const queryToken = typeof req.query.token === "string" ? req.query.token.trim() : null;
    const token = bearerToken || queryToken || parseCookies(req.header("cookie"))[SESSION_COOKIE_NAME];
    if (!token) {
      next();
      return;
    }

    const isBackgroundPoll = req.header("x-background-poll") === "1";

    try {
      let effectiveTtlSeconds = deps.sessionTtlSeconds;
      if (deps.sessionLifecycle) {
        const policy = await deps.sessionLifecycle.getPolicy();
        effectiveTtlSeconds = Math.max(300, policy.inactivityTimeoutMinutes * 60);

        if (isBackgroundPoll) {
          const expired = await deps.sessionLifecycle.isTokenExpiredByInactivity(token);
          if (expired) {
            res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
            next();
            return;
          }
        } else {
          const { expired } = await deps.sessionLifecycle.recordRealActivity(token);
          if (expired) {
            res.clearCookie(SESSION_COOKIE_NAME, { path: "/" });
            next();
            return;
          }
        }
      }

      const session =
        isBackgroundPoll && deps.sessionStore.get
          ? await deps.sessionStore.get(token)
          : await deps.sessionStore.touch(token, effectiveTtlSeconds);
      if (!session) {
        next();
        return;
      }
      const agent = await deps.agentRepo.findById(session.agentId);
      if (agent && agent.active) {
        req.agent = agent;
        req.sessionToken = token;
        if (!bearerToken && !queryToken) {
          res.cookie(SESSION_COOKIE_NAME, token, sessionCookieOptions(env, effectiveTtlSeconds));
        }
      }
      next();
    } catch (error) {
      next(error);
    }
  };
}
