export type QualityCopilotFinding = {
  conversationId: string;
  customerName: string;
  waPhone: string;
  departmentName: string | null;
  evidence: string;
  reason: string;
};

export type QualityCopilotSession = {
  id: string;
  agentId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type QualityCopilotMessage = {
  id: string;
  sessionId: string;
  role: "user" | "assistant";
  content: string;
  findings: QualityCopilotFinding[] | null;
  createdAt: string;
};

export type QualityCopilotCandidate = {
  conversationId: string;
  customerName: string;
  waPhone: string;
  departmentName: string | null;
  lastActivityAt: string;
  messagesSnippet: string;
};

export type QualityCopilotQueryInput = {
  agentId: string;
  sessionId?: string;
  question: string;
  from?: string;
  to?: string;
  departmentId?: string;
};

export type QualityCopilotQueryResult = {
  sessionId: string;
  answer: string;
  findings: QualityCopilotFinding[];
};
