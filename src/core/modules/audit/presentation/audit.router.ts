import { Router } from "express";
import { z } from "zod";
import { requireAuth } from "../../../../shared/http/require-auth";
import type { ListAuditEventsUseCase } from "../application/use-cases/list-audit-events.use-case";
import type { GetAuditStatsUseCase } from "../application/use-cases/get-audit-stats.use-case";
import type { ListAgentSessionsUseCase } from "../application/use-cases/list-agent-sessions.use-case";
import { auditStatsQuerySchema, listAuditQuerySchema } from "./audit.schema";

const listSessionsQuerySchema = z.object({
  departmentId: z.string().uuid().optional(),
  agentId: z.string().uuid().optional(),
  status: z.enum(["active", "closed"]).optional(),
  from: z.string().datetime().optional(),
  to: z.string().datetime().optional(),
  search: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().datetime().optional(),
});

export interface AuditRouterDeps {
  listAuditEvents: ListAuditEventsUseCase;
  getAuditStats: GetAuditStatsUseCase;
  listAgentSessions?: ListAgentSessionsUseCase;
}

/**
 * docs/spec/03_API_CONTRACT.md §C.1/§C.2 — Registro y consulta de auditoría empresarial.
 * Acceso: 'admin' (global) y 'manager' (alcance a sus departamentos).
 */
export function createAuditRouter(deps: AuditRouterDeps): Router {
  const router = Router();
  const { listAuditEvents, getAuditStats } = deps;

  // GET /api/audit/stats - Resumen analítico de auditoría
  router.get("/api/audit/stats", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      const query = auditStatsQuerySchema.parse(req.query);

      const stats = await getAuditStats.execute({
        currentAgent: agent,
        filter: {
          departmentId: query.departmentId,
          from: query.from ? new Date(query.from) : undefined,
          to: query.to ? new Date(query.to) : undefined,
        },
      });

      res.json({ data: stats });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/audit/sessions - Historial real de sesiones y tiempos de conexión de agentes
  router.get("/api/audit/sessions", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      if (!deps.listAgentSessions) {
        res.json({
          data: [],
          stats: { activeCount: 0, closedCount: 0, inactivityExpiredCount: 0, avgDurationSeconds: 0 },
          nextCursor: null,
        });
        return;
      }
      const query = listSessionsQuerySchema.parse(req.query);
      const result = await deps.listAgentSessions.execute({
        currentAgent: agent,
        filter: {
          departmentId: query.departmentId,
          agentId: query.agentId,
          status: query.status,
          from: query.from ? new Date(query.from) : undefined,
          to: query.to ? new Date(query.to) : undefined,
          search: query.search,
          limit: query.limit,
          cursor: query.cursor,
        },
      });
      res.json({
        data: result.sessions,
        stats: result.stats,
        nextCursor: result.nextCursor,
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/audit - Listado paginado con filtros avanzados
  router.get("/api/audit", async (req, res, next) => {
    try {
      const agent = requireAuth(req);
      const query = listAuditQuerySchema.parse(req.query);

      const result = await listAuditEvents.execute({
        currentAgent: agent,
        filter: {
          action: query.action ? query.action.split(",").map((s) => s.trim()) : undefined,
          category: query.category,
          resourceType: query.resourceType,
          resourceId: query.resourceId,
          actorId: query.actorId,
          departmentId: query.departmentId,
          from: query.from ? new Date(query.from) : undefined,
          to: query.to ? new Date(query.to) : undefined,
          search: query.search,
          limit: query.limit,
          cursor: query.cursor,
        },
      });

      res.json({
        data: result.events,
        pagination: { nextCursor: result.nextCursor },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
