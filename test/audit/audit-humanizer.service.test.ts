import { describe, expect, it } from "vitest";
import {
  extractLookupIds,
  humanizeAuditEvent,
} from "../../src/core/modules/audit/application/services/audit-humanizer.service";
import type { AuditEvent } from "../../src/core/modules/audit/domain/audit-event.entity";

describe("audit-humanizer.service", () => {
  it("traduce un CASE_ASSIGNED histórico con UUIDs crudos a una explicación clara con nombres reales", () => {
    const caseId = "27d8b1b2-da52-4162-b628-734b7c648281";
    const deptId = "8a4d15ed-884a-477f-9e64-804a2998ddc9";
    const agentId = "9f843674-1a74-4080-a027-d5488ae56850";
    const convId = "11111111-1111-4111-8111-111111111111";

    const event: AuditEvent = {
      id: "ev-1",
      action: "CASE_ASSIGNED",
      category: "operational",
      resourceType: "case",
      resourceId: caseId,
      actorType: "agent",
      actorId: "1a1e989b-86d6-488a-a7a6-86162422c651",
      actorName: "Admin Global",
      actorEmail: "admin@isp.local",
      actorRole: "admin",
      departmentId: null,
      departmentName: null,
      metadata: {
        reason: "manual_transfer",
        departmentId: deptId,
        assignedAgentId: agentId,
      },
      beforeState: null,
      afterState: null,
      ipAddress: null,
      userAgent: null,
      correlationId: null,
      occurredAt: new Date("2026-11-30T13:52:34.000Z"),
    };

    const lookup = extractLookupIds([event]);
    expect(lookup.caseIds).toEqual([caseId]);
    expect(lookup.departmentIds).toEqual([deptId]);
    expect(lookup.agentIds).toEqual([agentId]);

    const result = humanizeAuditEvent(event, {
      agents: {
        [agentId]: { name: "Jessica Chicaiza", email: "jessica@xgoecuador.com" },
      },
      departments: {
        [deptId]: { name: "Facturación" },
      },
      cases: {
        [caseId]: {
          workflowType: "SUPPORT_INTERNET",
          status: "HUMAN_ACTIVE",
          departmentId: deptId,
          departmentName: "Facturación",
          customerName: "Juan Pérez",
          customerPhone: "+593991234567",
          conversationId: convId,
        },
      },
      conversations: {},
    });

    expect(result.resourceLabel).toBe("Caso de Soporte Técnico · Juan Pérez (+593991234567)");
    expect(result.resolvedDepartment).toEqual({ id: deptId, name: "Facturación" });
    expect(result.summary).toContain("Admin Global asignó el caso de Juan Pérez (+593991234567)");
    expect(result.summary).toContain("Jessica Chicaiza");
    expect(result.summary).toContain("Facturación");
    expect(result.summary).toContain("transferencia manual");

    const deptDetail = result.details.find((d) => d.label === "Departamento");
    expect(deptDetail).toEqual({
      label: "Departamento",
      value: "Facturación",
      technicalId: deptId,
    });

    const agentDetail = result.details.find((d) => d.label === "Agente asignado");
    expect(agentDetail?.value).toBe("Jessica Chicaiza (jessica@xgoecuador.com)");
    expect(agentDetail?.technicalId).toBe(agentId);

    const reasonDetail = result.details.find((d) => d.label === "Motivo");
    expect(reasonDetail?.value).toBe("Transferencia manual");
  });

  it("genera detalles claros para CASE_AI_TIMEOUT_RESCUED con tiempo y origen del umbral", () => {
    const deptId = "8a4d15ed-884a-477f-9e64-804a2998ddc9";
    const event: AuditEvent = {
      id: "ev-2",
      action: "CASE_AI_TIMEOUT_RESCUED",
      category: "operational",
      resourceType: "case",
      resourceId: "27d8b1b2-da52-4162-b628-734b7c648281",
      actorType: "system",
      actorId: null,
      departmentId: deptId,
      departmentName: "Soporte Técnico",
      metadata: {
        reason: "AI_WAITING_TIMEOUT",
        elapsedMinutes: 16,
        thresholdMinutes: 15,
        thresholdSource: "department",
        departmentId: deptId,
        departmentName: "Soporte Técnico",
      },
      beforeState: null,
      afterState: null,
      ipAddress: null,
      userAgent: null,
      correlationId: null,
      occurredAt: new Date("2026-11-30T16:50:00.000Z"),
    };

    const result = humanizeAuditEvent(event);
    expect(result.summary).toContain("derivó automáticamente");
    expect(result.summary).toContain("Soporte Técnico");
    expect(result.summary).toContain("16 min");
    expect(
      result.details.some(
        (d) =>
          d.label === "Tiempo de espera / Umbral" &&
          d.value.includes("16 min") &&
          d.value.includes("límite del departamento: 15 min"),
      ),
    ).toBe(true);
  });

  it("resume en el summary qué campos cambiaron en DEPARTMENT_UPDATED sin necesidad de expandir", () => {
    const deptId = "8a4d15ed-884a-477f-9e64-804a2998ddc9";
    const event: AuditEvent = {
      id: "ev-3",
      action: "DEPARTMENT_UPDATED",
      category: "data_change",
      resourceType: "department",
      resourceId: deptId,
      actorType: "agent",
      actorId: "1a1e989b-86d6-488a-a7a6-86162422c651",
      actorName: "Admin Global",
      departmentId: deptId,
      departmentName: "Depto Manager A",
      metadata: { departmentName: "Depto Manager A", aiWaitingRescueMinutes: 15 },
      beforeState: { name: "Depto Manager A", aiWaitingRescueMinutes: 150 },
      afterState: { name: "Depto Manager A", aiWaitingRescueMinutes: 15 },
      ipAddress: null,
      userAgent: null,
      correlationId: null,
      occurredAt: new Date("2026-11-30T18:09:52.000Z"),
    };

    const result = humanizeAuditEvent(event);
    expect(result.summary).toBe(
      "Admin Global actualizó Depto Manager A: Espera máxima con IA (2h 30m → 15 min).",
    );
  });
});
