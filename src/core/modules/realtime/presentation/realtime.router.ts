import { Router, type Response } from "express";
import { requireAuth } from "../../../../shared/http/require-auth";
import type { RealtimeBroadcaster, RealtimeEvent } from "../application/realtime-broadcaster";
import type { DrainDepartmentQueueService } from "../../escalation/application/services/drain-department-queue.service";
import type { SessionLifecycleService } from "../../auth/application/services/session-lifecycle.service";
import type { AgentRepositoryPort } from "../../departments/application/ports/agent.repository.port";

export type RealtimeRouterDeps = {
  broadcaster: RealtimeBroadcaster;
  drainQueue?: DrainDepartmentQueueService;
  sessionLifecycle?: SessionLifecycleService;
  agentRepo?: AgentRepositoryPort;
};

/**
 * SSE en `/api/realtime` (03_API_CONTRACT.md §C.3). Identidad via sesion
 * real (docs/spec/06_BACKEND_GAPS.md §1.b): `EventSource` no puede mandar
 * headers propios, pero si manda la cookie httpOnly con
 * `withCredentials: true` — por eso `session.middleware.ts` ya resolvio
 * `req.agent` antes de llegar aqui, igual que cualquier otro endpoint.
 */
export function createRealtimeRouter(deps: RealtimeRouterDeps): Router {
  const router = Router();

  router.get("/api/realtime", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      const userId = agent.id;

      const departmentIds = new Set<string>();
      if (agent.primaryDepartmentId) departmentIds.add(agent.primaryDepartmentId);
      for (const id of agent.departmentIds ?? []) departmentIds.add(id);
      for (const id of agent.activeDepartmentIds ?? []) departmentIds.add(id);
      if (deps.agentRepo) {
        const memberships = await deps.agentRepo.listMembershipDepartmentIds(agent.id).catch(() => []);
        for (const id of memberships) departmentIds.add(id);
      }

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      const send = (event: RealtimeEvent): void => {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      };

      res.write(`: connected userId=${userId}\n\n`);

      const unsubscribe = deps.broadcaster.subscribe({
        userId: agent.id,
        departmentIds,
        role: agent.role,
        send,
      });

      deps.sessionLifecycle?.cancelTabClose(agent.id);

      if (deps.drainQueue) {
        void deps.drainQueue.drainQueueForAgent(agent.id).catch(() => {});
      }

      let cleanedUp = false;
      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          cleanup();
          return;
        }
        try {
          res.write(`: ping\n\n`);
        } catch {
          cleanup();
        }
      }, 25000);

      const sessionToken = req.sessionToken;
      const cleanup = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        clearInterval(keepAlive);
        unsubscribe();
        if (!deps.broadcaster.isUserConnected(agent.id)) {
          deps.sessionLifecycle?.scheduleTabClose(agent.id, sessionToken);
        }
      };

      req.on("close", cleanup);
      res.on("close", cleanup);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

/** Helper de test: escribe un evento SSE en un Response mockeable. */
export function writeSseEvent(res: Response, event: RealtimeEvent): void {
  res.write(`data: ${JSON.stringify(event)}\n\n`);
}
