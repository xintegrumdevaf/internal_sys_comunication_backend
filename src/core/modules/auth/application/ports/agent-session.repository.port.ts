import type {
  AgentSessionRecord,
  SessionLogoutReason,
} from "../../domain/agent-session.entity";

export type CreateAgentSessionInput = {
  agentId: string;
  tokenHash: string;
  ipAddress?: string | null;
  userAgent?: string | null;
};

export type ListAgentSessionsFilter = {
  agentId?: string;
  departmentId?: string;
  departmentIds?: string[];
  status?: "active" | "closed";
  from?: Date;
  to?: Date;
  search?: string;
  limit?: number;
  cursor?: string;
};

export type AgentSessionStats = {
  activeCount: number;
  closedCount: number;
  inactivityExpiredCount: number;
  avgDurationSeconds: number;
};

export interface AgentSessionRepositoryPort {
  create(input: CreateAgentSessionInput): Promise<AgentSessionRecord>;
  findByTokenHash?(tokenHash: string): Promise<AgentSessionRecord | null>;
  findOpenByTokenHash(tokenHash: string): Promise<AgentSessionRecord | null>;
  touchActivity(tokenHash: string, now?: Date): Promise<void>;
  closeByTokenHash(
    tokenHash: string,
    reason: SessionLogoutReason,
    now?: Date,
  ): Promise<AgentSessionRecord | null>;
  closeOpenById(
    id: string,
    reason: SessionLogoutReason,
    now?: Date,
  ): Promise<AgentSessionRecord | null>;
  listExpiredOpenSessions(cutoff: Date, limit?: number): Promise<AgentSessionRecord[]>;
  countOpenSessionsByAgent(agentId: string): Promise<number>;
  list(filter: ListAgentSessionsFilter): Promise<{
    sessions: AgentSessionRecord[];
    nextCursor: string | null;
  }>;
  getStats(filter: Omit<ListAgentSessionsFilter, "limit" | "cursor" | "status">): Promise<AgentSessionStats>;
}
