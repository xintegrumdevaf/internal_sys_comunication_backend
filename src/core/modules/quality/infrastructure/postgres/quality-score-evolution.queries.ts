import type { Pool } from "pg";
import type {
  AgentScoreGrowthSummary,
  QualityScoreEvolutionBucket,
  QualityScoreEvolutionDto,
  QualityScoreGranularity,
} from "../../application/ports/quality-review.repository.port";

type SeriesRow = {
  bucket: string;
  agent_id: string;
  agent_name: string;
  department_name: string | null;
  avg_score: string;
  reviews_count: number;
};

type PeriodComparisonRow = {
  agent_id: string;
  agent_name: string;
  department_name: string | null;
  current_avg: string | null;
  current_count: number;
  previous_avg: string | null;
  previous_count: number;
};

const VALID_GRANULARITIES: ReadonlySet<QualityScoreGranularity> = new Set([
  "day",
  "week",
  "month",
]);

/**
 * Consulta la evolución temporal del score de cordialidad/calidad por agente
 * y la variación (delta) respecto al período anterior equivalente.
 */
export async function queryQualityScoreEvolution(
  pool: Pool,
  input: {
    from: Date;
    to: Date;
    granularity: QualityScoreGranularity;
    departmentIds?: string[] | null;
    agentId?: string;
  },
): Promise<QualityScoreEvolutionDto> {
  const granularity: QualityScoreGranularity = VALID_GRANULARITIES.has(input.granularity)
    ? input.granularity
    : "day";

  const scoped =
    input.departmentIds === null || input.departmentIds === undefined
      ? null
      : input.departmentIds;

  if (scoped !== null && scoped.length === 0) {
    return {
      granularity,
      from: input.from.toISOString(),
      to: input.to.toISOString(),
      previousFrom: input.from.toISOString(),
      previousTo: input.from.toISOString(),
      buckets: [],
      agents: [],
    };
  }

  const durationMs = Math.max(60_000, input.to.getTime() - input.from.getTime());
  const previousTo = new Date(input.from.getTime());
  const previousFrom = new Date(input.from.getTime() - durationMs);

  const seriesQuery = `
    SELECT
      TO_CHAR(
        DATE_TRUNC($1, COALESCE(qr.completed_at, qr.created_at) AT TIME ZONE 'America/Guayaquil'),
        'YYYY-MM-DD'
      ) AS bucket,
      qr.agent_id,
      a.name AS agent_name,
      d.name AS department_name,
      ROUND(AVG(qr.cordiality_score)::numeric, 1)::text AS avg_score,
      COUNT(*)::int AS reviews_count
    FROM quality_review qr
    JOIN agent a ON a.id = qr.agent_id
    LEFT JOIN department d ON d.id = a.primary_department_id
    WHERE qr.status IN ('ready', 'reviewed')
      AND qr.cordiality_score IS NOT NULL
      AND COALESCE(qr.completed_at, qr.created_at) >= $2
      AND COALESCE(qr.completed_at, qr.created_at) <= $3
      AND ($4::uuid[] IS NULL OR qr.department_id = ANY($4::uuid[]))
      AND ($5::uuid IS NULL OR qr.agent_id = $5::uuid)
    GROUP BY 1, qr.agent_id, a.name, d.name
    ORDER BY 1 ASC, a.name ASC
  `;

  const comparisonQuery = `
    SELECT
      qr.agent_id,
      a.name AS agent_name,
      d.name AS department_name,
      ROUND(
        AVG(qr.cordiality_score) FILTER (
          WHERE COALESCE(qr.completed_at, qr.created_at) >= $1
            AND COALESCE(qr.completed_at, qr.created_at) <= $2
        )::numeric,
        1
      )::text AS current_avg,
      COUNT(*) FILTER (
        WHERE COALESCE(qr.completed_at, qr.created_at) >= $1
          AND COALESCE(qr.completed_at, qr.created_at) <= $2
      )::int AS current_count,
      ROUND(
        AVG(qr.cordiality_score) FILTER (
          WHERE COALESCE(qr.completed_at, qr.created_at) >= $3
            AND COALESCE(qr.completed_at, qr.created_at) < $4
        )::numeric,
        1
      )::text AS previous_avg,
      COUNT(*) FILTER (
        WHERE COALESCE(qr.completed_at, qr.created_at) >= $3
          AND COALESCE(qr.completed_at, qr.created_at) < $4
      )::int AS previous_count
    FROM quality_review qr
    JOIN agent a ON a.id = qr.agent_id
    LEFT JOIN department d ON d.id = a.primary_department_id
    WHERE qr.status IN ('ready', 'reviewed')
      AND qr.cordiality_score IS NOT NULL
      AND COALESCE(qr.completed_at, qr.created_at) >= $3
      AND COALESCE(qr.completed_at, qr.created_at) <= $2
      AND ($5::uuid[] IS NULL OR qr.department_id = ANY($5::uuid[]))
      AND ($6::uuid IS NULL OR qr.agent_id = $6::uuid)
    GROUP BY qr.agent_id, a.name, d.name
    HAVING COUNT(*) > 0
  `;

  const [seriesRes, comparisonRes] = await Promise.all([
    pool.query<SeriesRow>(seriesQuery, [
      granularity,
      input.from,
      input.to,
      scoped,
      input.agentId ?? null,
    ]),
    pool.query<PeriodComparisonRow>(comparisonQuery, [
      input.from,
      input.to,
      previousFrom,
      previousTo,
      scoped,
      input.agentId ?? null,
    ]),
  ]);

  const bucketMap = new Map<
    string,
    {
      weightedSum: number;
      totalCount: number;
      byAgent: Record<string, { avgScore: number; reviewsCount: number }>;
    }
  >();
  const trendByAgent = new Map<
    string,
    Array<{ bucket: string; avgScore: number; reviewsCount: number }>
  >();

  for (const row of seriesRes.rows) {
    const avgScore = Number(row.avg_score);
    const reviewsCount = Number(row.reviews_count) || 0;

    let entry = bucketMap.get(row.bucket);
    if (!entry) {
      entry = { weightedSum: 0, totalCount: 0, byAgent: {} };
      bucketMap.set(row.bucket, entry);
    }
    entry.weightedSum += avgScore * reviewsCount;
    entry.totalCount += reviewsCount;
    entry.byAgent[row.agent_id] = { avgScore, reviewsCount };

    const agentTrend = trendByAgent.get(row.agent_id) ?? [];
    agentTrend.push({ bucket: row.bucket, avgScore, reviewsCount });
    trendByAgent.set(row.agent_id, agentTrend);
  }

  const buckets: QualityScoreEvolutionBucket[] = Array.from(bucketMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([bucket, info]) => ({
      bucket,
      teamAvgScore:
        info.totalCount > 0 ? Math.round((info.weightedSum / info.totalCount) * 10) / 10 : null,
      teamReviewsCount: info.totalCount,
      byAgent: info.byAgent,
    }));

  const agents: AgentScoreGrowthSummary[] = comparisonRes.rows
    .map((row) => {
      const currentAvg = row.current_avg !== null ? Number(row.current_avg) : null;
      const previousAvg = row.previous_avg !== null ? Number(row.previous_avg) : null;
      const deltaScore =
        currentAvg !== null && previousAvg !== null
          ? Math.round((currentAvg - previousAvg) * 10) / 10
          : null;

      return {
        agentId: row.agent_id,
        agentName: row.agent_name,
        departmentName: row.department_name,
        currentAvgScore: currentAvg,
        currentReviewsCount: Number(row.current_count) || 0,
        previousAvgScore: previousAvg,
        previousReviewsCount: Number(row.previous_count) || 0,
        deltaScore,
        trendPoints: trendByAgent.get(row.agent_id) ?? [],
      };
    })
    .filter((a) => a.currentReviewsCount > 0 || a.previousReviewsCount > 0)
    .sort((a, b) => {
      const scoreA = a.currentAvgScore ?? -1;
      const scoreB = b.currentAvgScore ?? -1;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return b.currentReviewsCount - a.currentReviewsCount;
    });

  return {
    granularity,
    from: input.from.toISOString(),
    to: input.to.toISOString(),
    previousFrom: previousFrom.toISOString(),
    previousTo: previousTo.toISOString(),
    buckets,
    agents,
  };
}
