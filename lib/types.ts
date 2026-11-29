export type WorkspaceKind = "demo" | "repository";
export type RunStatus = "idle" | "running" | "done" | "partial" | "failed" | "cancelled";
export type TaskReview =
  | { kind: "question"; question: string; reason: string; options: string[] }
  | { kind: "plan"; goal: string; steps: string[]; assumptions: string[]; acceptance: string[]; tradeoff?: string };
export type Project = {
  id: string;
  name: string;
  folderPath: string;
  kind: "git" | "folder";
  testCommand: string;
  createdAt: string;
};

type Content =
  | { type: "user"; text: string; messageId?: string; approvedPlanId?: number }
  | { type: "assistant" | "error"; text: string; messageId?: string }
  | { type: "assistant-delta"; messageId: string; text: string }
  | { type: "status"; status: RunStatus; text: string; traceId?: string; traceUpload?: TraceUpload }
  | { type: "execution-phase"; phase: "workspace" | "summary" | "finalize" }
  | { type: "execution-phase"; phase: "model"; round: number }
  | { type: "execution-note"; text: string }
  | { type: "context-usage"; usage: ContextUsage }
  | { type: "tool-start"; callId: string; tool: string; text: string }
  | { type: "tool-end"; callId: string; tool: string; text: string; ok: boolean }
  | { type: "install-request"; requestId: string; installation: ExtensionInstallation }
  | { type: "task-review"; review: TaskReview }
  | { type: "install-result"; requestId: string; state: "installing" | "installed" | "failed" | "declined"; text: string }
  | { type: "diff"; patch: string; files: string[] };

export type AgentEvent = Content & { id: number; at: string };
export type NewEvent = Content;

export type TraceUpload =
  | { status: "uploaded"; id: string; agentId: string; environment: LangSmithFields["environment"]; region: LangSmithFields["region"] }
  | { status: "failed"; id?: string; message: string };

export type SessionInfo = {
  id: string;
  title: string;
  workspace: WorkspaceKind;
  projectId?: string;
  repositoryName?: string | null;
  updatedAt: string;
  status: RunStatus;
};

export type ContextUsage = {
  model: string;
  limitTokens: number | null;
  inputTokens: number;
  outputTokens?: number;
  source: "estimate" | "provider";
};

export type Settings = { model: string | null; contextLimit: number | null };

export type McpServerConfig = { id: string; tools: string[] } & (
  | { transport: "stdio"; command: string; args?: string[]; env?: string[] }
  | { transport: "http"; url: string; tokenEnv?: string }
);

export type ExtensionInstallation =
  | { kind: "mcp"; server: McpServerConfig }
  | { kind: "skill"; source: string };

export type McpServerCheck = {
  id: string;
  tools: { name: string; enabled: boolean }[];
  error?: string;
};

export type LangSmithFields = {
  enabled: boolean;
  agentId: string;
  environment: "local" | "development" | "staging" | "production";
  region: "us" | "eu";
  workspaceId: string;
};

export type SettingsFields = {
  baseUrl: string;
  model: string;
  embeddingsBaseUrl: string;
  embeddingsModel: string;
};

export type SettingsView = SettingsFields & {
  contextWindowTokens: number | null;
  hasApiKey: boolean;
  hasDatabaseUrl: boolean;
  hasEmbeddingsApiKey: boolean;
  langSmith: LangSmithFields & { hasApiKey: boolean };
  mcpServers: McpServerConfig[];
  projectSkillsEnabled: boolean;
  skillsDirectory: string;
  summary: Settings;
};

export type RepositoryIndex = { commit: string; files: number; chunks: number; indexedAt: string };
