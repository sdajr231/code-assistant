// 这是前后端共用的数据格式。想知道一条流式消息能携带哪些字段，可以从 Content 和 AgentEvent 看起。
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

// type 决定本条事件的字段。例如 tool-start 表示开始，tool-end 用同一个 callId 带回结果。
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

// 创建事件时业务模块只给出内容；sessions.ts 落盘时补上会话内的序号 id 和发生时间 at。
export type AgentEvent = Content & { id: number; at: string };
export type NewEvent = Content;

export type TraceUpload =
  | { status: "uploaded"; id: string; agentId: string; environment: LangSmithFields["environment"]; region: LangSmithFields["region"] }
  | { status: "failed"; id?: string; message: string };

// 会话列表只需这些摘要字段；消息正文、工具调用和 diff 另存在该会话的事件列表里。
export type SessionInfo = {
  id: string;
  title: string;
  workspace: WorkspaceKind;
  projectId?: string;
  repositoryName?: string | null;
  updatedAt: string;
  status: RunStatus;
};

// 这里计量一次模型请求。source 标明是本地估算还是供应商返回的计数，未知的窗口上限保留为 null。
export type ContextUsage = {
  model: string;
  limitTokens: number | null;
  inputTokens: number;
  outputTokens?: number;
  source: "estimate" | "provider";
};

export type Settings = { model: string | null; contextLimit: number | null };

// stdio 用本机启动命令连接工具服务，http 用服务地址连接。tools 是允许模型调用的工具名。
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

// 设置弹窗收到的是这份数据；hasApiKey 等字段用于显示是否已配置凭证。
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
