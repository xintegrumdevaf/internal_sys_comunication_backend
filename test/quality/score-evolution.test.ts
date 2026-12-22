import { describe, expect, it, vi } from "vitest";
import { GetQualityScoreEvolutionUseCase } from "../../src/core/modules/quality/application/use-cases/get-quality-score-evolution.use-case";
import type { QualityReviewRepositoryPort } from "../../src/core/modules/quality/application/ports/quality-review.repository.port";
import type { AgentRepositoryPort } from "../../src/core/modules/departments/application/ports/agent.repository.port";
import type { Agent } from "../../src/core/modules/departments/domain/agent.entity";

const admin: Agent = {
  id: "admin-1",
  name: "Admin",
  email: "admin@isp.local",
  role: "admin",
  primaryDepartmentId: null,
  active: true,
  autoAssignEnabled: false,
  createdAt: new Date("2026-01-01T00:00:00Z"),
};

const manager: Agent = {
  id: "mgr-1",
  name: "Manager Soporte",
  email: "mgr@isp.local",
  role: "manager",
  primaryDepartmentId: "dept-soporte",
  departmentIds: ["dept-soporte"],
  active: true,
  autoAssignEnabled: false,
  createdAt: new Date("2026-01-01T00:00:00Z"),
};

describe("GetQualityScoreEvolutionUseCase", () => {
  it("para admin consulta globalmente con granularity y devuelve buckets y agents", async () => {
    const getScoreEvolution = vi.fn(async () => ({
      granularity: "week" as const,
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-22T00:00:00.000Z",
      previousFrom: "2026-11-10T00:00:00.000Z",
      previousTo: "2026-12-01T00:00:00.000Z",
      buckets: [
        {
          bucket: "2026-12-07",
          teamAvgScore: 84.5,
          teamReviewsCount: 4,
          byAgent: { "agent-1": { avgScore: 88, reviewsCount: 2 } },
        },
      ],
      agents: [
        {
          agentId: "agent-1",
          agentName: "Ana Pérez",
          departmentName: "Soporte",
          currentAvgScore: 88,
          currentReviewsCount: 2,
          previousAvgScore: 80,
          previousReviewsCount: 3,
          deltaScore: 8,
          trendPoints: [{ bucket: "2026-12-07", avgScore: 88, reviewsCount: 2 }],
        },
      ],
    }));

    const qualityRepo = { getScoreEvolution } as unknown as QualityReviewRepositoryPort;
    const agentRepo = { findById: vi.fn(async () => admin) } as unknown as AgentRepositoryPort;

    const uc = new GetQualityScoreEvolutionUseCase({ qualityRepo, agentRepo });
    const res = await uc.execute({
      actor: admin,
      from: new Date("2026-12-01T00:00:00.000Z"),
      to: new Date("2026-12-22T00:00:00.000Z"),
      granularity: "week",
    });

    expect(getScoreEvolution).toHaveBeenCalledWith(
      expect.objectContaining({
        granularity: "week",
        departmentIds: null,
      }),
    );
    expect(res.agents[0]!.deltaScore).toBe(8);
  });

  it("para manager restringe departmentIds a sus departamentos permitidos", async () => {
    const getScoreEvolution = vi.fn(async () => ({
      granularity: "day" as const,
      from: "2026-12-15T00:00:00.000Z",
      to: "2026-12-22T00:00:00.000Z",
      previousFrom: "2026-12-08T00:00:00.000Z",
      previousTo: "2026-12-15T00:00:00.000Z",
      buckets: [],
      agents: [],
    }));

    const qualityRepo = { getScoreEvolution } as unknown as QualityReviewRepositoryPort;
    const agentRepo = {
      findById: vi.fn(async () => manager),
      listMembershipDepartmentIds: vi.fn(async () => ["dept-soporte"]),
    } as unknown as AgentRepositoryPort;

    const uc = new GetQualityScoreEvolutionUseCase({ qualityRepo, agentRepo });
    await uc.execute({
      actor: manager,
      from: new Date("2026-12-15T00:00:00.000Z"),
      to: new Date("2026-12-22T00:00:00.000Z"),
      granularity: "day",
    });

    expect(getScoreEvolution).toHaveBeenCalledWith(
      expect.objectContaining({
        departmentIds: ["dept-soporte"],
      }),
    );
  });
});
