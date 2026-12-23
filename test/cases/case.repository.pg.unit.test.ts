import { describe, expect, it, vi } from "vitest";
import type { Pool } from "pg";
import { CaseRepositoryPg } from "../../src/core/modules/cases/infrastructure/postgres/case.repository.pg";

describe("CaseRepositoryPg.findUnattendedHumanCases", () => {
  it("evalúa la última respuesta de agente en la conversación respecto al último mensaje del cliente", async () => {
    const queryMock = vi.fn().mockResolvedValue({
      rows: [
        {
          case_id: "case-1",
          conversation_id: "conv-1",
          department_id: "dept-1",
          department_name: "Soporte Técnico",
          assigned_agent_id: "agent-1",
          assigned_agent_name: "Adriana Chalavarri",
          customer_name: "Cliente Prueba",
          customer_phone: "+593995255872",
          wait_minutes: 20,
        },
      ],
    });

    const repo = new CaseRepositoryPg({ query: queryMock } as unknown as Pool);
    const items = await repo.findUnattendedHumanCases(15, 5);

    expect(queryMock).toHaveBeenCalledTimes(1);
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]];

    expect(sql).toContain("m.conversation_id = conv.id AND m.author = 'customer'");
    expect(sql).toContain("m.conversation_id = conv.id AND m.author = 'agent'");
    expect(sql).toContain("last_cust.created_at > last_agent.created_at");
    expect(sql).toContain("COALESCE(last_cust.created_at, conv.last_activity_at)");
    expect(params).toEqual([15, 5]);

    expect(items).toEqual([
      {
        caseId: "case-1",
        conversationId: "conv-1",
        departmentId: "dept-1",
        departmentName: "Soporte Técnico",
        assignedAgentId: "agent-1",
        assignedAgentName: "Adriana Chalavarri",
        customerName: "Cliente Prueba",
        customerPhone: "+593995255872",
        waitMinutes: 20,
      },
    ]);
  });
});
