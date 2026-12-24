import type {
  QualityCopilotCandidate,
  QualityCopilotFinding,
  QualityCopilotMessage,
  QualityCopilotSession,
} from "../../domain/quality-copilot.types";

export interface QualityCopilotRepositoryPort {
  createSession(agentId: string, title: string): Promise<QualityCopilotSession>;
  findSessionById(sessionId: string, agentId: string): Promise<QualityCopilotSession | null>;
  listSessions(agentId: string, limit?: number): Promise<QualityCopilotSession[]>;
  listMessages(sessionId: string): Promise<QualityCopilotMessage[]>;
  addMessage(input: {
    sessionId: string;
    role: "user" | "assistant";
    content: string;
    findings?: QualityCopilotFinding[] | null;
  }): Promise<QualityCopilotMessage>;
  searchCandidates(input: {
    keywords: string[];
    from?: string;
    to?: string;
    departmentId?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ candidates: QualityCopilotCandidate[]; total: number }>;
  executeReadOnlySql(
    rawSql: string,
  ): Promise<{ ok: true; rows: Record<string, unknown>[]; sql: string } | { ok: false; error: string }>;
  readConversationDetail(conversationId: string): Promise<QualityCopilotCandidate | null>;
}
