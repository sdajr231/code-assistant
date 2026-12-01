/*
 * 【文件导读】这是前后端共用的"数据字典"，只定义数据的形状（TypeScript 类型），没有任何运行逻辑。
 * 前端界面和后端接口都 import 这里的类型，保证双方对"一条消息长什么样"的理解完全一致。
 *
 * 核心概念：本项目把聊天里发生的一切（用户发言、助手回复、工具调用、状态变化……）
 * 都记录成一条条"事件"（AgentEvent），按顺序存进磁盘文件。界面回放这些事件就能还原整个对话。
 * 想知道一条事件能携带哪些字段，从下面的 Content 看起。
 */

// 工作区类型：demo 是内置的演示小仓库（不需要配置模型就能体验）；repository 是用户自己的真实项目。
export type WorkspaceKind = "demo" | "repository"; // 联合类型：只能是这两个字符串之一
// 一轮任务的生命周期状态：空闲 / 运行中 / 正常完成 / 部分完成（超时或达到轮次上限）/ 失败 / 被用户取消。
export type RunStatus = "idle" | "running" | "done" | "partial" | "failed" | "cancelled"; // 六种状态

export type TeamRole = "requirements" | "verification" | "reviewer";
export type TeamFailure = "context" | "timeout" | "interrupted" | "invalid" | "provider";
export type TestResult = "not-run" | "passed" | "failed";
export type ToolFailureKind = "invalid" | "denied" | "timeout" | "transient" | "cancelled" | "busy" | "circuit-open" | "failed" | "unknown";
export type ToolAttempt = { durationMs: number; failure?: ToolFailureKind };
export type CriterionResult = { criterion: string; status: "met" | "unmet" | "unverified"; evidence: number[]; note?: string };
export type TurnEvaluation = {
  turnId: number;
  outcome: Exclude<RunStatus, "idle" | "running">;
  awaitingUser: boolean;
  durationMs: number;
  modelCalls: number;
  toolCalls: number;
  failedTools: number;
  rejectedCalls: number;
  retryAttempts?: number;
  recoveredCalls?: number;
  test: TestResult | "stale";
  testEventId?: number;
  review: "judged" | "unavailable" | "skipped";
  criteria: CriterionResult[];
};
// "理清需求"卡片的两种形态：question 是向用户提一个澄清问题；plan 是一份待确认的实施方案
// （目标、步骤、假设、验收标准，可选的取舍说明）。用户批准 plan 后助手才开始动手改代码。
export type TaskReview = // 卡片内容类型
  | { kind: "question"; question: string; reason: string; options: string[] } // 问题卡：问题、原因、候选选项
  | { kind: "plan"; goal: string; steps: string[]; assumptions: string[]; acceptance: string[]; tradeoff?: string }; // 方案卡：目标/步骤/假设/验收/可录取舍
// 用户登记的"项目"：指向本机一个文件夹。kind 区分它是 Git 仓库还是普通文件夹，
// 这决定后端用 Git worktree 还是文件夹副本来隔离改动（见 workspace.ts）。
export type Project = { // 项目记录
  id: string;            // 随机 UUID，也是磁盘上 JSON 文件的文件名
  name: string;          // 显示名称，不填时取文件夹名
  folderPath: string;    // 本机绝对路径
  kind: "git" | "folder"; // 仓库类型，决定隔离方式
  testCommand: string;   // 测试命令，JSON 数组字符串，如 ["node","--test"]
  createdAt: string;     // 创建时间（ISO 字符串）
};

// Content 是所有事件内容的"总目录"。这是一个联合类型：每条事件必有 type 字段，
// type 的值决定它还带哪些字段。例如 tool-start 表示某次工具调用开始，
// tool-end 用同一个 callId 带回这次调用的结果，界面据此把"开始"和"结果"配成一对。
type Content = // 事件内容联合类型（内部使用，不直接导出）
  | { type: "user"; text: string; messageId?: string; approvedPlanId?: number }        // 用户发言；批准方案执行时记下方案的事件 ID
  | { type: "assistant" | "error"; text: string; messageId?: string }                  // 助手的完整回复 / 错误消息
  | { type: "assistant-delta"; messageId: string; text: string }                       // 流式回复的一个小片段，同 messageId 的片段拼成完整回复
  | { type: "status"; status: RunStatus; text: string; traceId?: string; traceUpload?: TraceUpload } // 本轮状态变化（运行中→完成等）
  | { type: "execution-phase"; phase: "workspace" | "summary" | "finalize" }           // 执行阶段：准备工作目录 / 整理进度 / 收尾
  | { type: "execution-phase"; phase: "model"; round: number }                         // 第 N 次向模型发请求（一轮任务可能请求多次）
  | { type: "execution-note"; text: string }                                           // 助手在执行过程中的补充说明
  | { type: "context-usage"; usage: ContextUsage }                                     // 上下文 Token 用量更新，驱动输入框旁的进度条
  | { type: "agent-team"; role: TeamRole; state: "running" | "done" | "unavailable"; summary?: string; observations?: string[]; checks?: string[]; durationMs?: number; failure?: TeamFailure; modelCalled?: boolean }
  | { type: "context-compressed"; beforeTokens: number; afterTokens: number; messagesRemoved: number; batchesRemoved: number }
  | { type: "memory"; action: "recall" | "save"; count: number; scope: "project" | "session" }
  | { type: "turn-evaluation"; evaluation: TurnEvaluation }
  | { type: "tool-start"; callId: string; tool: string; text: string; name?: string }  // 工具调用开始：callId 是配对钥匙，text 是参数摘要
  | { type: "tool-end"; callId: string; tool: string; text: string; ok: boolean; name?: string; testResult?: TestResult; attempts?: ToolAttempt[]; failure?: ToolFailureKind; uncertain?: boolean }
  | { type: "tool-retry"; callId: string; tool: string; delayMs: number; failure: ToolFailureKind }
  | { type: "tool-rejected"; name: string; reason: string }
  | { type: "install-request"; requestId: string; installation: ExtensionInstallation } // 助手提议安装 MCP/Skill，等用户确认
  | { type: "task-review"; review: TaskReview }                                        // 澄清问题或实施方案卡片
  | { type: "install-result"; requestId: string; state: "installing" | "installed" | "failed" | "declined"; text: string } // 安装进展与结果
  | { type: "diff"; patch: string; files: string[] };                                  // 当前代码改动：patch 是 diff 文本，files 是改动文件清单

// 业务模块创建事件时只填内容（NewEvent）；sessions.ts 把它写入磁盘时补上两个字段：
// id 是会话内递增序号（断线重连后按它补发、去重），at 是发生时间。
export type AgentEvent = Content & { id: number; at: string }; // 完整事件 = 内容 + 序号 + 时间（& 表示交叉类型，合并字段）
export type NewEvent = Content; // 待写入事件：只有内容，序号和时间由 emit 补

// LangSmith（可选的追踪平台）上传结果：成功时带运行 ID，失败时带原因，界面据此显示上传状态。
export type TraceUpload = // 追踪上传结果
  | { status: "uploaded"; id: string; agentId: string; environment: LangSmithFields["environment"]; region: LangSmithFields["region"] } // 成功：运行ID/Agent/环境/地区
  | { status: "failed"; id?: string; message: string }; // 失败：可选ID + 原因文案

// 会话列表（左侧栏）只需这些摘要字段；消息正文、工具调用和 diff 存在该会话自己的事件日志里，
// 点开某条会话时才加载。这样列表页不用读所有聊天内容，打开更快。
export type SessionInfo = { // 会话摘要
  id: string;                       // 会话 UUID，也是磁盘目录名
  title: string;                    // 取首条用户消息的开头作为标题
  workspace: WorkspaceKind;         // 工作区类型（demo/repository）
  projectId?: string;               // 关联的项目（如有）
  repositoryName?: string | null;   // 仓库显示名
  updatedAt: string;                // 最近活动时间，侧栏按它排序
  status: RunStatus;                // 当前运行状态
};

// 计量"最近一次模型请求"的上下文用量。Token 是模型计费和处理文本的单位（约等于词块）。
// source 说明数字来源：estimate 是发送前本地估算（界面显示 ~ 前缀），provider 是供应商返回的实际计数。
// limitTokens 是该模型的上下文窗口上限；不知道时为 null，界面显示"未知"。
export type ContextUsage = { // 上下文用量
  model: string;                    // 本次请求用的模型名
  limitTokens: number | null;       // 窗口上限，未知为 null
  inputTokens: number;              // 输入 Token 数
  outputTokens?: number;            // 部分兼容接口不返回输出计数，此时只统计输入
  source: "estimate" | "provider";  // 数据来源：本地估算 / 供应商计数
};

// 首页初始化用的极简设置摘要：当前模型名和上下文上限，够界面显示状态即可。
export type Settings = { model: string | null; contextLimit: number | null }; // 模型名 + 上下文上限

// 一个 MCP 服务的连接配置。MCP（Model Context Protocol）是让 Agent 调用外部工具的标准协议，
// 比如连一个"查工单"服务，模型就能在对话里查工单。两种连接方式：
// stdio = 在本机用命令启动服务程序，通过标准输入输出通信；http = 连接一个已有的服务网址。
// tools 是白名单：只有列出的工具名会开放给模型，["*"] 表示全部开放。
export type McpServerConfig = { id: string; tools: string[] } & ( // 公共字段：服务ID + 工具白名单
  | { transport: "stdio"; command: string; args?: string[]; env?: string[] }  // env 只存变量名，值从本机环境读取
  | { transport: "http"; url: string; tokenEnv?: string }                     // tokenEnv 同理：令牌值不进配置文件
);

// 助手提出的安装方案：装一个 MCP 服务，或从 GitHub 链接装一个 Skill（操作说明书，见 skills.ts）。
// 方案先展示成卡片，用户确认后才真正安装。
export type ExtensionInstallation = // 安装提案
  | { kind: "mcp"; server: McpServerConfig } // 装 MCP：附完整服务配置
  | { kind: "skill"; source: string };       // 装 Skill：附 GitHub 来源链接

// "检查连接"的结果：列出服务提供的工具及是否已启用；连接失败时 error 带原因。
export type McpServerCheck = { // 单个服务的检查结果
  id: string;                              // 服务 ID
  tools: { name: string; enabled: boolean }[]; // 工具清单：名称 + 是否启用
  error?: string;                          // 连接失败时的原因
};

// LangSmith 追踪平台的连接字段（不含密钥）。启用后每轮任务的模型/工具调用耗时会上报到该平台，便于调试。
export type LangSmithFields = { // 追踪平台配置
  enabled: boolean;                                                    // 是否启用
  agentId: string;                                                     // 登记的 Agent ID
  environment: "local" | "development" | "staging" | "production";     // 运行环境标签
  region: "us" | "eu";                                                 // 数据地区
  workspaceId: string;                                                 // 工作区 ID（组织级密钥需要）
};

// 模型服务的公开连接字段（不含密钥）：对话模型和向量模型各自的 API 地址与模型名。
// 向量模型用于 RAG 代码检索（见 rag.ts），和对话模型是两套独立配置。
export type SettingsFields = { // 可编辑的连接字段
  baseUrl: string;             // 对话模型 API 地址
  model: string;               // 对话模型名
  embeddingsBaseUrl: string;   // 向量模型 API 地址
  embeddingsModel: string;     // 向量模型名
};

// 设置弹窗收到的是这份数据。注意它不含任何密钥原文：hasApiKey 等布尔值只告诉界面
// "已经配过了"，界面显示"已有密钥"，用户留空提交就继续沿用，避免密钥在网络上往返。
export type SettingsView = SettingsFields & { // 设置视图 = 连接字段 + 以下只读/扩展字段
  contextWindowTokens: number | null;          // 用户手填的上下文上限
  hasApiKey: boolean;                          // 是否已存对话密钥（不含原文）
  hasDatabaseUrl: boolean;                     // 是否已存数据库连接串
  hasEmbeddingsApiKey: boolean;                // 是否已存向量密钥
  langSmith: LangSmithFields & { hasApiKey: boolean }; // 追踪配置 + 是否已存密钥
  mcpServers: McpServerConfig[];               // 已配置的 MCP 服务列表
  projectSkillsEnabled: boolean;   // 是否允许读取项目目录下的 .agents/skills 等
  skillsDirectory: string;         // 个人 Skill 安装目录，设置页展示用
  summary: Settings;               // 极简摘要，供主界面显示
};

// 一次代码索引的元数据：基于哪个 Git 提交、覆盖多少文件/片段、何时建立。设置页用它显示索引状态。
export type RepositoryIndex = { commit: string; files: number; chunks: number; indexedAt: string }; // 提交号/文件数/片段数/建立时间
