import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type {
  Escalation,
  EscalationPriority,
  EscalationStatus,
  EscalationSummary,
} from "../../domain/escalation.entity";
import type {
  CreateEscalationInput,
  EscalationRepositoryPort,
  ListEscalationsFilter,
  PendingDelayedEscalationItem,
} from "../../application/ports/escalation.repository.port";

type EscalationRow = {
  id: string;
  case_id: string;
  department_id: string | null;
  priority: EscalationPriority;
  reason: string;
  summary: EscalationSummary;
  status: EscalationStatus;
  assigned_agent_id: string | null;
  created_at: Date;
  resolved_at: Date | null;
  conversation_id?: string | null;
  customer_name?: string | null;
  customer_phone?: string | null;
};

function mapRow(row: EscalationRow): Escalation {
  return {
    id: row.id,
    caseId: row.case_id,
    departmentId: row.department_id,
    priority: row.priority,
    reason: row.reason,
    summary: row.summary,
    status: row.status,
    assignedAgentId: row.assigned_agent_id,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    conversationId: row.conversation_id ?? undefined,
    customerName: row.customer_name ?? undefined,
    customerPhone: row.customer_phone ?? undefined,
  };
}

export class EscalationRepositoryPg implements EscalationRepositoryPort {
  constructor(private readonly pool: Pool) {}

  async create(input: CreateEscalationInput): Promise<Escalation> {
    const { rows } = await this.pool.query<EscalationRow>(
      `INSERT INTO escalation (case_id, department_id, priority, reason, summary, status, assigned_agent_id)
       VALUES ($1, $2, $3, $4, $5::jsonb, 'PENDING', $6)
       RETURNING *`,
      [
        input.caseId,
        input.departmentId,
        input.priority ?? "normal",
        input.reason,
        JSON.stringify(input.summary),
        input.assignedAgentId ?? null,
      ],
    );
    return mapRow(rows[0]!);
  }

  async findById(id: string): Promise<Escalation | null> {
    const { rows } = await this.pool.query<EscalationRow>(
      `SELECT
         e.*,
         c.conversation_id,
         COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone) AS customer_name,
         conv.wa_phone AS customer_phone
       FROM escalation e
       LEFT JOIN "case" c ON c.id = e.case_id
       LEFT JOIN conversation conv ON conv.id = c.conversation_id
       LEFT JOIN customer cust ON conv.customer_id = cust.id OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)
       WHERE e.id = $1`,
      [id],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async findByCaseId(caseId: string): Promise<Escalation | null> {
    const { rows } = await this.pool.query<EscalationRow>(
      `SELECT
         e.*,
         c.conversation_id,
         COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone) AS customer_name,
         conv.wa_phone AS customer_phone
       FROM escalation e
       LEFT JOIN "case" c ON c.id = e.case_id
       LEFT JOIN conversation conv ON conv.id = c.conversation_id
       LEFT JOIN customer cust ON conv.customer_id = cust.id OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)
       WHERE e.case_id = $1
       ORDER BY e.created_at DESC
       LIMIT 1`,
      [caseId],
    );
    return rows[0] ? mapRow(rows[0]) : null;
  }

  async list(filter: ListEscalationsFilter): Promise<Escalation[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.triage) {
      clauses.push(`e.department_id IS NULL`);
    } else if (filter.departmentId !== undefined) {
      params.push(filter.departmentId);
      clauses.push(`e.department_id = $${params.length}`);
    }

    if (filter.status) {
      params.push(filter.status);
      clauses.push(`e.status = $${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const { rows } = await this.pool.query<EscalationRow>(
      `SELECT
         e.*,
         c.conversation_id,
         COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone) AS customer_name,
         conv.wa_phone AS customer_phone
       FROM escalation e
       LEFT JOIN "case" c ON c.id = e.case_id
       LEFT JOIN conversation conv ON conv.id = c.conversation_id
       LEFT JOIN customer cust ON conv.customer_id = cust.id OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)
       ${where}
       ORDER BY e.created_at DESC`,
      params,
    );
    return rows.map(mapRow);
  }

  async findNextPendingForDepartment(departmentId: string, limit: number): Promise<Escalation[]> {
    const { rows } = await this.pool.query<EscalationRow>(
      `SELECT e.* FROM escalation e
       JOIN "case" c ON c.id = e.case_id
       JOIN conversation conv ON conv.id = c.conversation_id
       WHERE e.status = 'PENDING'
         AND e.department_id = $1
         AND c.status = 'ESCALATED'
         AND c.assigned_agent_id IS NULL
         AND conv.status = 'open'
         AND c.context->'schedulingMetadata'->>'scheduledAt' IS NULL
       ORDER BY
         CASE e.priority
           WHEN 'urgent' THEN 1
           WHEN 'high' THEN 2
           WHEN 'normal' THEN 3
           ELSE 4
         END,
         e.created_at ASC
       LIMIT $2
       FOR UPDATE OF e SKIP LOCKED`,
      [departmentId, limit],
    );
    return rows.map(mapRow);
  }

  async findPendingOlderThan(cutoff: Date, limit = 25): Promise<Escalation[]> {
    const { rows } = await this.pool.query<EscalationRow>(
      `SELECT e.* FROM escalation e
       JOIN "case" c ON c.id = e.case_id
       JOIN conversation conv ON conv.id = c.conversation_id
       WHERE e.status = 'PENDING'
         AND e.assigned_agent_id IS NULL
         AND c.status = 'ESCALATED'
         AND c.assigned_agent_id IS NULL
         AND conv.status = 'open'
         AND c.context->'schedulingMetadata'->>'scheduledAt' IS NULL
         AND e.created_at <= $1
       ORDER BY
         CASE e.priority
           WHEN 'urgent' THEN 1
           WHEN 'high' THEN 2
           WHEN 'normal' THEN 3
           ELSE 4
         END,
         e.created_at ASC
       LIMIT $2
       FOR UPDATE OF e SKIP LOCKED`,
      [cutoff, limit],
    );
    return rows.map(mapRow);
  }

  async updateAssignment(
    id: string,
    input: {
      assignedAgentId: string | null;
      status: EscalationStatus;
      departmentId?: string | null;
    },
  ): Promise<Escalation> {
    const { rows } = await this.pool.query<EscalationRow>(
      `UPDATE escalation
       SET assigned_agent_id = $2,
           status = $3,
           department_id = COALESCE($4, department_id)
       WHERE id = $1
       RETURNING *`,
      [id, input.assignedAgentId, input.status, input.departmentId ?? null],
    );
    return mapRow(rows[0]!);
  }

  async findPendingDelayedEscalations(minWaitMinutes: number, limit = 10): Promise<PendingDelayedEscalationItem[]> {
    const { rows } = await this.pool.query<{
      escalation_id: string;
      case_id: string;
      department_id: string | null;
      department_name: string | null;
      customer_name: string;
      customer_phone: string;
      priority: string;
      wait_minutes: number;
    }>(
      `SELECT
         e.id AS escalation_id,
         e.case_id,
         e.department_id,
         d.name AS department_name,
         COALESCE(cust.full_name, conv.wa_profile_name, conv.wa_phone) AS customer_name,
         conv.wa_phone AS customer_phone,
         e.priority,
         ROUND(EXTRACT(EPOCH FROM (now() - e.created_at)) / 60)::int AS wait_minutes
       FROM escalation e
       JOIN "case" c ON c.id = e.case_id
       JOIN conversation conv ON conv.id = c.conversation_id
       LEFT JOIN department d ON d.id = e.department_id
       LEFT JOIN customer cust ON conv.customer_id = cust.id OR (conv.customer_id IS NULL AND conv.wa_phone = cust.wa_phone)
       WHERE e.status = 'PENDING'
         AND e.assigned_agent_id IS NULL
         AND c.status IN ('ESCALATED', 'HUMAN_ACTIVE')
         AND c.assigned_agent_id IS NULL
         AND conv.status = 'open'
         AND (c.context->'schedulingMetadata'->>'scheduledAt' IS NULL OR (c.context->'schedulingMetadata'->>'scheduledAt')::timestamptz <= now())
         AND (now() - e.created_at) >= ($1 * INTERVAL '1 minute')
       ORDER BY wait_minutes DESC
       LIMIT $2`,
      [minWaitMinutes, limit],
    );

    return rows.map((r) => ({
      escalationId: r.escalation_id,
      caseId: r.case_id,
      departmentId: r.department_id,
      departmentName: r.department_name,
      customerName: r.customer_name,
      customerPhone: r.customer_phone,
      priority: r.priority,
      waitMinutes: Number(r.wait_minutes),
    }));
  }
}

/** Fake en memoria para tests. */
export class EscalationRepositoryFake implements EscalationRepositoryPort {
  readonly items = new Map<string, Escalation>();

  async create(input: CreateEscalationInput): Promise<Escalation> {
    const escalation: Escalation = {
      id: randomUUID(),
      caseId: input.caseId,
      departmentId: input.departmentId,
      priority: input.priority ?? "normal",
      reason: input.reason,
      summary: input.summary,
      status: "PENDING",
      assignedAgentId: input.assignedAgentId ?? null,
      createdAt: new Date(),
      resolvedAt: null,
    };
    this.items.set(escalation.id, escalation);
    return escalation;
  }

  async findById(id: string): Promise<Escalation | null> {
    return this.items.get(id) ?? null;
  }

  async findByCaseId(caseId: string): Promise<Escalation | null> {
    return [...this.items.values()].find((e) => e.caseId === caseId) ?? null;
  }

  async list(filter: ListEscalationsFilter): Promise<Escalation[]> {
    return [...this.items.values()].filter((e) => {
      if (filter.triage && e.departmentId !== null) return false;
      if (!filter.triage && filter.departmentId !== undefined && e.departmentId !== filter.departmentId) {
        return false;
      }
      if (filter.status && e.status !== filter.status) return false;
      return true;
    });
  }

  async updateAssignment(
    id: string,
    input: {
      assignedAgentId: string | null;
      status: EscalationStatus;
      departmentId?: string | null;
    },
  ): Promise<Escalation> {
    const existing = this.items.get(id);
    if (!existing) throw new Error(`Escalation fake ${id} no encontrada`);
    const updated: Escalation = {
      ...existing,
      assignedAgentId: input.assignedAgentId,
      status: input.status,
      departmentId: input.departmentId !== undefined ? input.departmentId : existing.departmentId,
    };
    this.items.set(id, updated);
    return updated;
  }

  async findNextPendingForDepartment(departmentId: string, limit: number): Promise<Escalation[]> {
    const priorityWeight: Record<EscalationPriority, number> = {
      urgent: 1,
      high: 2,
      normal: 3,
      low: 4,
    };
    return [...this.items.values()]
      .filter((e) => e.status === "PENDING" && e.departmentId === departmentId)
      .sort((a, b) => {
        const pDiff = (priorityWeight[a.priority] ?? 3) - (priorityWeight[b.priority] ?? 3);
        if (pDiff !== 0) return pDiff;
        return a.createdAt.getTime() - b.createdAt.getTime();
      })
      .slice(0, limit);
  }

  async findPendingOlderThan(cutoff: Date, limit = 25): Promise<Escalation[]> {
    const priorityWeight: Record<EscalationPriority, number> = {
      urgent: 1,
      high: 2,
      normal: 3,
      low: 4,
    };
    return [...this.items.values()]
      .filter(
        (e) =>
          e.status === "PENDING" &&
          e.assignedAgentId === null &&
          e.createdAt.getTime() <= cutoff.getTime(),
      )
      .sort((a, b) => {
        const pDiff = (priorityWeight[a.priority] ?? 3) - (priorityWeight[b.priority] ?? 3);
        if (pDiff !== 0) return pDiff;
        return a.createdAt.getTime() - b.createdAt.getTime();
      })
      .slice(0, limit);
  }

  pendingDelayedEscalationsResult: PendingDelayedEscalationItem[] = [];

  async findPendingDelayedEscalations(_minWaitMinutes: number, _limit = 10): Promise<PendingDelayedEscalationItem[]> {
    return this.pendingDelayedEscalationsResult;
  }
}
