import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { resolveContextLimit } from "./context-limit";
import type { McpServerConfig, Settings, SettingsFields, SettingsView } from "./types";

export const dataRoot = path.resolve(/* turbopackIgnore: true */ process.env.AGENT_DATA_DIR || ".agent-data");
const settingsFile = path.join(dataRoot, "settings.json");
const defaultBaseUrl = "https://api.deepseek.com/v1";

export type ModelSettings = Pick<SettingsFields, "baseUrl" | "model"> & { apiKey: string };
export type RepositorySettings = { repositoryPath: string; testCommand: string; kind?: "git" | "folder" };
export type LangSmithSettings = z.infer<typeof langSmithSettings>;
// 服务端运行所需的配置包含密钥。发送到网页前，通过 toSettingsView 转成可展示的字段。
export type RuntimeSettings = SettingsFields & {
  apiKey: string; databaseUrl: string; embeddingsApiKey: string; langSmith: LangSmithSettings;
  mcpServers: McpServerConfig[]; projectSkillsEnabled: boolean;
  contextWindowTokens: number | null;
} & Pick<RepositorySettings, "repositoryPath" | "testCommand">;

export class SettingsInputError extends Error {}

const langSmithSettings = z.object({
  enabled: z.boolean().default(false),
  agentId: z.string().default(""),
  environment: z.enum(["local", "development", "staging", "production"]).default("local"),
  region: z.enum(["us", "eu"]).default("us"),
  workspaceId: z.string().default(""),
  apiKey: z.string().default(""),
});

const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const mcpFields = {
  id: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/),
  tools: z.array(z.string().trim().min(1).max(128)).max(24).default([]),
};
const mcpServers = z.array(z.discriminatedUnion("transport", [
  z.strictObject({
    ...mcpFields, transport: z.literal("stdio"),
    command: z.string().trim().min(1).max(600).regex(/^[^\u0000-\u001f]+$/),
    args: z.array(z.string().max(2000)).max(32).optional(), env: z.array(envName).max(24).optional(),
  }),
  z.strictObject({
    ...mcpFields, transport: z.literal("http"),
    url: z.string().trim().max(2000), tokenEnv: envName.optional(),
  }).refine(({ url, tokenEnv }) => {
    const endpoint = URL.parse(url);
    if (!endpoint || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return false;
    return endpoint.protocol === "https:" || endpoint.protocol === "http:"
      && (!tokenEnv || ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname));
  }, "MCP 地址须使用 HTTP 或 HTTPS，不能包含凭证、查询参数或片段。远程令牌须通过 HTTPS 发送。"),
])).max(6).refine((servers) => new Set(servers.map(({ id }) => id)).size === servers.length, "MCP 服务 ID 不能重复。");

const contextWindowTokens = z.number().int().positive().nullable();

// 这份 Schema 用来读取磁盘中的设置；新增配置项有默认值，旧设置文件也能继续加载。
const storedSettings = z.object({
  baseUrl: z.string(),
  model: z.string(),
  contextWindowTokens: contextWindowTokens.default(null),
  apiKey: z.string(),
  repositoryPath: z.string(),
  testCommand: z.string(),
  databaseUrl: z.string().default(""),
  embeddingsBaseUrl: z.string().default(""),
  embeddingsModel: z.string().default(""),
  embeddingsApiKey: z.string().default(""),
  langSmith: langSmithSettings.prefault({}),
  mcpServers: mcpServers.default([]),
  projectSkillsEnabled: z.boolean().default(true),
});

// 网页保存时提交这份格式。密钥输入框另有清除开关，用来区分留空沿用和主动清除。
const settingsInput = z.object({
  baseUrl: z.string().trim().max(2000),
  model: z.string().trim().max(200),
  contextWindowTokens: contextWindowTokens.optional(),
  apiKey: z.string().trim().max(8000).optional(),
  clearApiKey: z.boolean().optional(),
  databaseUrl: z.string().trim().max(4000),
  clearDatabaseUrl: z.boolean(),
  embeddingsBaseUrl: z.string().trim().max(2000),
  embeddingsModel: z.string().trim().max(200),
  embeddingsApiKey: z.string().trim().max(8000),
  clearEmbeddingsApiKey: z.boolean(),
  mcpServers: mcpServers.optional(),
  projectSkillsEnabled: z.boolean().optional(),
  langSmith: z.object({
    enabled: z.boolean(),
    agentId: z.string().trim().max(63),
    environment: langSmithSettings.shape.environment,
    region: z.enum(["us", "eu"]),
    workspaceId: z.string().trim().max(36),
    apiKey: z.string().trim().max(8000).optional(),
    clearApiKey: z.boolean().optional(),
  }).optional(),
});

const command = z.tuple([z.string().trim().min(1)]).rest(z.string());

// 测试命令以 JSON 数组保存，例如 ["node", "--test"]。数组第一项是可执行程序，其余为参数。
export function parseTestCommand(value: string) {
  if (!value) return undefined;
  try {
    return command.parse(JSON.parse(value));
  } catch {
    throw new Error('测试命令应为 JSON 数组，例如 ["node","--test"]。');
  }
}

// 还没有设置文件时，仓库路径和测试命令可从启动环境变量读取。
export function environmentRepository(): RepositorySettings {
  return {
    repositoryPath: process.env.AGENT_REPO_PATH || "",
    testCommand: process.env.AGENT_TEST_COMMAND || "",
  };
}

// 本地设置文件优先；首次启动还没有该文件时，从环境变量和默认值组装配置。
export async function readSettings(): Promise<RuntimeSettings> {
  const stored = await readFile(settingsFile, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stored !== null) return storedSettings.parse(JSON.parse(stored));
  return {
    baseUrl: process.env.AGENT_API_BASE_URL || defaultBaseUrl,
    model: process.env.AGENT_MODEL || "",
    contextWindowTokens: null,
    apiKey: process.env.AGENT_API_KEY || "",
    databaseUrl: "",
    embeddingsBaseUrl: "",
    embeddingsModel: "",
    embeddingsApiKey: "",
    langSmith: langSmithSettings.parse({}),
    mcpServers: [],
    projectSkillsEnabled: true,
    ...environmentRepository(),
  };
}

export function settingsSummary(settings: RuntimeSettings): Settings {
  return { model: settings.model || null, contextLimit: resolveContextLimit(settings.baseUrl, settings.model, settings.contextWindowTokens) };
}

// 页面需要知道是否已经配置密钥。这里仅返回对应的布尔值，密钥和数据库连接串留在后端。
function toSettingsView(settings: RuntimeSettings): SettingsView {
  const { apiKey, databaseUrl, embeddingsApiKey, langSmith, baseUrl, model, embeddingsBaseUrl, embeddingsModel } = settings;
  const { apiKey: tracingKey, ...tracingFields } = langSmith;
  return {
    baseUrl, model, embeddingsBaseUrl, embeddingsModel,
    contextWindowTokens: settings.contextWindowTokens,
    hasApiKey: Boolean(apiKey), hasDatabaseUrl: Boolean(databaseUrl),
    hasEmbeddingsApiKey: Boolean(embeddingsApiKey), summary: settingsSummary(settings),
    langSmith: { ...tracingFields, hasApiKey: Boolean(tracingKey) },
    mcpServers: settings.mcpServers, projectSkillsEnabled: settings.projectSkillsEnabled,
    skillsDirectory: path.join(dataRoot, "skills"),
  };
}

export async function readSettingsView() {
  return toSettingsView(await readSettings());
}

export function parseMcpServer(input: unknown): McpServerConfig {
  const parsed = mcpServers.safeParse([input]);
  if (parsed.success) return parsed.data[0];
  const issue = parsed.error.issues[0];
  throw new SettingsInputError("请检查 MCP 服务配置。" + issue.message);
}

function apiUrl(value: string) {
  try {
    const url = new URL(value || defaultBaseUrl);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) {
      return url;
    }
  } catch {
    // The message below covers malformed URLs and unsupported URL components.
  }
  throw new SettingsInputError("请输入有效的 HTTP 或 HTTPS API 地址，密钥请填在独立的密钥栏。");
}

const saveState = globalThis as typeof globalThis & { localCodingSettingsWrite?: Promise<unknown> };

// 网页保存和对话安装 MCP 都可能改设置，用同一条 Promise 队列依次完成读取、修改和写入。
function queueSettingsWrite<T>(write: () => Promise<T>) {
  const pending = (saveState.localCodingSettingsWrite ?? Promise.resolve()).then(write);
  saveState.localCodingSettingsWrite = pending.catch(() => undefined);
  return pending;
}

// 先把完整配置写到同目录下的临时文件，再改名替换正式文件。
async function persistSettings(settings: RuntimeSettings) {
  await mkdir(dataRoot, { recursive: true });
  const temp = path.join(dataRoot, "settings-" + randomUUID() + ".tmp");
  try {
    await writeFile(temp, JSON.stringify(settings, null, 2) + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    await rename(temp, settingsFile);
  } finally {
    await rm(temp, { force: true });
  }
}

export function addMcpServer(server: McpServerConfig, signal: AbortSignal) {
  return queueSettingsWrite(async () => {
    const settings = await readSettings();
    if (settings.mcpServers.some(({ id }) => id === server.id)) {
      throw new SettingsInputError("已存在名为「" + server.id + "」的 MCP 服务，请在对话中指定另一个名称。");
    }
    if (settings.mcpServers.length >= 6) throw new SettingsInputError("最多可保存 6 个 MCP 服务。");
    signal.throwIfAborted();
    await persistSettings({ ...settings, mcpServers: [...settings.mcpServers, server] });
  });
}

// 留空表示沿用已保存的密钥；只有勾选清除才真正删掉。
function savedSecret(previous: string, supplied: string, clear: boolean) {
  return supplied || (clear ? "" : previous);
}

function updateLangSmith(previous: LangSmithSettings, input: z.infer<typeof settingsInput>["langSmith"]) {
  if (!input) return previous;
  const { apiKey = "", clearApiKey = false, ...fields } = input;
  if ((fields.enabled || fields.agentId) && !/^[a-z](?:[a-z\d-]{0,61}[a-z\d])?$/.test(fields.agentId)) {
    throw new SettingsInputError("请填写 LangSmith 中注册的 Agent ID，例如 local-coding-agent。ID 以小写字母开头，使用小写字母、数字和连字符。");
  }
  if (fields.workspaceId && !z.uuid().safeParse(fields.workspaceId).success) {
    throw new SettingsInputError("LangSmith 工作区 ID 应为 UUID。");
  }
  if (fields.region !== previous.region && previous.apiKey && !apiKey && !clearApiKey) {
    throw new SettingsInputError("更换 LangSmith 地区时，请填写新密钥或清除原密钥。");
  }
  const saved = savedSecret(previous.apiKey, apiKey, clearApiKey);
  if (fields.enabled && !saved) throw new SettingsInputError("启用 LangSmith 前，请填写 LangSmith API 密钥。");
  return { ...fields, apiKey: saved };
}

// 更换服务来源时，要求用户明确提供或清除密钥，避免旧密钥被自动发给新服务。
function protectServiceKey(previousUrl: string, nextUrl: string, previousKey: string, newKey: string, clear: boolean, service: string) {
  const previousOrigin = URL.canParse(previousUrl) ? new URL(previousUrl).origin : null;
  const nextOrigin = nextUrl ? new URL(nextUrl).origin : null;
  if (previousKey && !newKey && !clear && previousOrigin !== nextOrigin) {
    throw new SettingsInputError("更换" + service + "地址后，请填写新密钥，或勾选清除已保存的密钥。");
  }
}

// 先校验表单，再与已保存的设置合并；这也是兼容旧客户端缺省字段的位置。
export function saveSettings(input: unknown) {
  return queueSettingsWrite(async () => {
    const parsed = settingsInput.safeParse(input);
    if (!parsed.success) {
      if (parsed.error.issues.some(({ path }) => path[0] === "contextWindowTokens")) {
        throw new SettingsInputError("上下文上限须为正整数，也可以留空。");
      }
      const invalidMcp = parsed.error.issues.find(({ path }) => path[0] === "mcpServers");
      if (invalidMcp) throw new SettingsInputError("MCP 配置有误（" + invalidMcp.path.join(".") + "）。" + invalidMcp.message);
      throw new SettingsInputError("设置字段格式有误，请检查输入内容。");
    }
    const { apiKey = "", clearApiKey = false, databaseUrl, clearDatabaseUrl, embeddingsApiKey, clearEmbeddingsApiKey, langSmith, ...fields } = parsed.data;
    const url = apiUrl(fields.baseUrl);
    const embeddingsUrl = fields.embeddingsBaseUrl ? apiUrl(fields.embeddingsBaseUrl).toString().replace(/\/+$/, "") : "";
    if (databaseUrl) {
      const database = URL.canParse(databaseUrl) ? new URL(databaseUrl) : null;
      if (!database?.hostname || !["postgres:", "postgresql:"].includes(database.protocol)) {
        throw new SettingsInputError("数据库连接串应以 postgresql:// 或 postgres:// 开头。");
      }
    }
    const previous = await readSettings();
    const baseUrl = url.toString().replace(/\/+$/, "");
    const sameModel = baseUrl === previous.baseUrl.replace(/\/+$/, "") && fields.model === previous.model;
    protectServiceKey(previous.baseUrl, url.toString(), previous.apiKey, apiKey, clearApiKey, "对话模型 API");
    protectServiceKey(previous.embeddingsBaseUrl, embeddingsUrl, previous.embeddingsApiKey, embeddingsApiKey, clearEmbeddingsApiKey, "向量模型 API");
    const saved = {
      ...fields,
      repositoryPath: previous.repositoryPath,
      testCommand: previous.testCommand,
      baseUrl,
      contextWindowTokens: fields.contextWindowTokens === undefined ? (sameModel ? previous.contextWindowTokens : null) : fields.contextWindowTokens,
      apiKey: savedSecret(previous.apiKey, apiKey, clearApiKey),
      databaseUrl: savedSecret(previous.databaseUrl, databaseUrl, clearDatabaseUrl),
      embeddingsBaseUrl: embeddingsUrl,
      embeddingsApiKey: savedSecret(previous.embeddingsApiKey, embeddingsApiKey, clearEmbeddingsApiKey),
      langSmith: updateLangSmith(previous.langSmith, langSmith),
      mcpServers: fields.mcpServers ?? previous.mcpServers,
      projectSkillsEnabled: fields.projectSkillsEnabled ?? previous.projectSkillsEnabled,
    };
    await persistSettings(saved);
    return toSettingsView(saved);
  });
}
