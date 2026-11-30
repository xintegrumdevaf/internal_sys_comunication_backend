import type { AgentRole } from "../../departments/domain/agent.entity";

export type SessionLogoutReason =
  | "manual"
  | "tab_closed"
  | "inactivity_timeout"
  | "superseded"
  | "forced";

export interface AgentSessionRecord {
  id: string;
  agentId: string;
  agentName?: string | null;
  agentEmail?: string | null;
  agentRole?: AgentRole | null;
  departmentId?: string | null;
  departmentName?: string | null;
  tokenHash: string;
  loggedInAt: Date;
  lastActivityAt: Date;
  loggedOutAt: Date | null;
  logoutReason: SessionLogoutReason | null;
  durationSeconds: number | null;
  ipAddress: string | null;
  userAgent: string | null;
}
