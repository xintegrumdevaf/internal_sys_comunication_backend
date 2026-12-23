import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { EscalationRepositoryPg } from "../../src/core/modules/escalation/infrastructure/postgres/escalation.repository.pg";

describe("EscalationRepositoryPg.findPendingDelayedEscalations", () => {
  it("filtra únicamente escalaciones pendientes sin asignar de casos activos y conversaciones abiertas", async () => {
    const queryMock = vi.fn().mockResolvedValue({
      rows: [
        {
          escalation_id: "esc-1",
          case_id: "case-1",
          department_id: "dept-1",
          department_name: "General",
          customer_name: "Cliente Prueba",
          customer_phone: "+593990000000",
          priority: "normal",
          wait_minutes: 45,
        },
      ],
    });

    const repo = new EscalationRepositoryPg({ query: queryMock } as unknown as Pool);
    const items = await repo.findPendingDelayedEscalations(30, 5);

    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]];

    expect(sql).toContain("e.status = 'PENDING'");
    expect(sql).toContain("e.assigned_agent_id IS NULL");
    expect(sql).toContain("c.status IN ('ESCALATED', 'HUMAN_ACTIVE')");
    expect(sql).toContain("c.assigned_agent_id IS NULL");
    expect(sql).toContain("conv.status = 'open'");
    expect(sql).toContain("schedulingMetadata");
    expect(params).toEqual([30, 5]);

    expect(items).toEqual([
      {
        escalationId: "esc-1",
        caseId: "case-1",
        departmentId: "dept-1",
        departmentName: "General",
        customerName: "Cliente Prueba",
        customerPhone: "+593990000000",
        priority: "normal",
        waitMinutes: 45,
      },
    ]);
  });
});
