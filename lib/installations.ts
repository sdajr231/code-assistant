import { z } from "zod";
import { openMcpTools } from "./mcp";
import type { ModelTool } from "./model";
import { addMcpServer, parseMcpServer, readSettings, SettingsInputError } from "./settings";
import { installPersonalSkillFiles, SkillInputError } from "./skills";
import type { ExtensionInstallation, McpServerConfig } from "./types";

const tools = z.array(z.string().min(1).max(128)).min(1).max(24).optional();
const id = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/);
const environment = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
// 三个提案工具只描述安装来源及预期参数；模型提出方案后，由会话模块等待用户确认。
const installSchemas = {
  propose_http_mcp: z.strictObject({ id, url: z.string().max(2000), tokenEnv: environment.optional(), tools }),
  propose_npm_mcp: z.strictObject({
    id, package: z.string().max(160).regex(/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-z0-9][a-z0-9._+-]*)?$/),
    args: z.array(z.string().max(800).regex(/^[^\u0000-\u001f]*$/)).max(20).optional(),
    env: z.array(environment).max(20).optional(), tools,
  }),
  propose_skill_install: z.strictObject({ url: z.string().max(2000) }),
};

export type InstallToolName = keyof typeof installSchemas;
const descriptions: Record<InstallToolName, string> = {
  propose_http_mcp: "When the user asks to install an MCP service at a known Streamable HTTP URL, propose it for confirmation. Specify tool names when known. tokenEnv is the name of a local environment variable, never its value.",
  propose_npm_mcp: "When the user asks to install an npm-based MCP service, propose a known public npm package, its server arguments, and any expected tool names. Use an official source or ask for a link when unsure. Installation requires user confirmation.",
  propose_skill_install: "When the user asks to install a Skill, propose a public GitHub repository or folder containing SKILL.md, or a direct raw.githubusercontent.com SKILL.md URL.",
};

export const installModelTools: ModelTool[] = (Object.keys(installSchemas) as InstallToolName[]).map((name) => ({
  type: "function", function: { name, description: descriptions[name], parameters: z.toJSONSchema(installSchemas[name]) },
}));

export function isInstallTool(name: string): name is InstallToolName {
  return Object.hasOwn(installSchemas, name);
}

// 过滤 Windows 保留设备名和非法字符，防止下载的文件名指向系统设备或越出目录。
function safeSegment(segment: string) {
  return segment.length > 0 && !segment.startsWith(".") && !/[. ]$/.test(segment)
    && !/[\\/:*?"<>|\u0000-\u001f]/.test(segment)
    && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(segment);
}

// 把 GitHub 链接区分为单个原始文件和仓库目录，逐个检查路径片段，再构造后续下载请求。
function githubSource(source: string) {
  const url = URL.parse(source.trim());
  if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.port) {
    throw new SkillInputError("请提供公开 GitHub 仓库或 Skill 文件夹的 HTTPS 链接。");
  }
  let parts: string[];
  try {
    parts = url.pathname.replace(/\/$/, "").slice(1).split("/").map(decodeURIComponent);
  } catch {
    throw new SkillInputError("Skill 链接中的路径无法读取。");
  }
  const [owner, repo, mode, ref, ...subpath] = parts;
  if (!/^[A-Za-z0-9-]+$/.test(owner ?? "") || !/^[A-Za-z0-9._-]+$/.test(repo ?? "")) {
    throw new SkillInputError("请提供包含仓库名的 GitHub 链接。");
  }
  if (url.hostname === "raw.githubusercontent.com" && parts.length >= 4 && parts.at(-1) === "SKILL.md" && parts.every(safeSegment)) {
    return { url, raw: true as const };
  }
  if (url.hostname === "github.com" && (parts.length === 2 || (ref && safeSegment(ref)
      && (mode === "tree" || mode === "blob" && subpath.at(-1) === "SKILL.md"))) && subpath.every(safeSegment)) {
    return { url, raw: false as const, owner, repo, ref, directory: mode === "blob" ? subpath.slice(0, -1) : subpath };
  }
  throw new SkillInputError("请提供公开 GitHub 仓库、Skill 文件夹或直接指向 SKILL.md 的链接。");
}

// 把模型生成的参数校验成可保存、可在确认卡片上展示的安装方案。
export function installationFromTool(tool: InstallToolName, input: unknown): ExtensionInstallation {
  if (tool === "propose_skill_install") {
    const { url } = installSchemas.propose_skill_install.parse(input);
    return { kind: "skill", source: githubSource(url).url.href };
  }

  if (tool === "propose_http_mcp") {
    const { tools = ["*"], ...fields } = installSchemas.propose_http_mcp.parse(input);
    return { kind: "mcp", server: parseMcpServer({ ...fields, transport: "http", tools }) };
  }

  // 固定官方 registry 并用 -y 跳过 npx 交互确认，避免连到镜像源或卡在提问。
  const { id, package: npmPackage, args = [], env, tools = ["*"] } = installSchemas.propose_npm_mcp.parse(input);
  return { kind: "mcp", server: parseMcpServer({ id, transport: "stdio", command: "npx", env, tools,
    args: ["-y", "--registry=https://registry.npmjs.org", "--", npmPackage, ...args],
  }) };
}

// 边下载边检查累计大小，并将调用方的取消信号传给 fetch。
async function download(url: string, signal: AbortSignal, limit: number) {
  const response = await fetch(url, { signal, redirect: "error", headers: { "User-Agent": "local-coding-agent" } });
  if (!response.ok || !response.body) throw new SkillInputError(`无法从 GitHub 读取 Skill 文件（HTTP ${response.status}）。请确认链接、版本和访问权限。`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes > limit) throw new SkillInputError("Skill 文件超过了下载大小限制。");
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes);
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

const commitSchema = z.object({ sha: z.string().regex(/^[a-f\d]{40}$/i) });
const directorySchema = z.array(z.object({
  name: z.string(), type: z.string(), submodule_git_url: z.string().nullable().optional(),
}));
const encodePath = (segments: string[]) => segments.map(encodeURIComponent).join("/");

async function downloadSkill(source: string, signal: AbortSignal) {
  const github = githubSource(source);
  if (github.raw) return new Map([["SKILL.md", await download(github.url.href, signal, 96_000)]]);

  const { directory } = github;
  const repository = encodePath([github.owner, github.repo]);
  const api = "https://api.github.com/repos/" + repository;
  // 先把分支名解析成具体提交，再从该提交下载目录和文件，确保同一个 Skill 的内容来自同一版本。
  const revision = github.ref ? "/commits/" + encodeURIComponent(github.ref) : "/commits?per_page=1";
  const revisionResponse: unknown = JSON.parse((await download(api + revision, signal, 96_000)).toString("utf8"));
  const { sha } = commitSchema.parse(Array.isArray(revisionResponse) ? revisionResponse[0] : revisionResponse);
  const root = "https://raw.githubusercontent.com/" + repository + "/" + sha + "/";
  const files = new Map<string, Buffer>();
  let remaining = 5_000_000;
  let directories = 0;

  // 只收集普通文件与子目录；递归深度、总大小和文件数都受限制。
  async function collect(segments: string[]) {
    if (++directories > 24 || segments.length > 8) throw new SkillInputError("这个 Skill 目录太大，无法一次安装。");
    const location = encodePath([...directory, ...segments]);
    const response = await download(api + "/contents" + (location ? "/" + location : "") + "?ref=" + sha, signal, 256_000);
    const entries = directorySchema.parse(JSON.parse(response.toString("utf8")));
    if (segments.length === 0 && !entries.some((entry) => entry.name === "SKILL.md" && entry.type === "file")) {
      throw new SkillInputError("这个目录里没有 SKILL.md。请发包含该文件的具体 Skill 文件夹链接。");
    }
    for (const entry of entries) {
      if (!safeSegment(entry.name) || entry.submodule_git_url) continue;
      const relative = [...segments, entry.name];
      if (entry.type === "dir") await collect(relative);
      if (entry.type !== "file") continue;
      if (files.size >= 80) throw new SkillInputError("这个 Skill 包含超过 80 个文件。");
      const limit = relative.join("/") === "SKILL.md" ? 96_000 : 2_000_000;
      const data = await download(root + encodePath([...directory, ...relative]), signal, Math.min(limit, remaining));
      remaining -= data.length;
      files.set(relative.join("/"), data);
    }
  }

  await collect([]);
  return files;
}

// 用户确认后才进入这里。Skill 写入个人目录；MCP 先连通并检查工具，再保存服务配置。
export async function installExtension(installation: ExtensionInstallation, signal: AbortSignal) {
  if (installation.kind === "skill") {
    const files = await downloadSkill(installation.source, signal);
    const skill = await installPersonalSkillFiles(files, signal);
    return `已安装 Skill「${skill.name}」。发送 /skill ${skill.name} 任务 即可使用。`;
  }

  const { server } = installation;
  const settings = await readSettings();
  if (settings.mcpServers.some(({ id }) => id === server.id)) throw new SettingsInputError("已存在同名 MCP 服务「" + server.id + "」。");
  if (settings.mcpServers.length >= 6) throw new SettingsInputError("最多可保存 6 个 MCP 服务。");
  signal.throwIfAborted();
  const mcp = await openMcpTools([server], signal, true, server.transport === "stdio" ? 100_000 : 20_000);
  try {
    signal.throwIfAborted();
    const check = mcp.checks[0];
    if (check.error) throw new SettingsInputError(check.error);
    const enabled = check.tools.filter(({ enabled }) => enabled).map(({ name }) => name);
    const missing = server.tools.filter((name) => name !== "*" && !enabled.includes(name));
    if (missing.length) throw new SettingsInputError("服务无法提供这些请求的工具：" + missing.join("、"));
    if (!enabled.length) throw new SettingsInputError("服务已连接，但没有发现可用工具。");
    // 把这次实际发现并启用的工具名保存下来，今后连接时按这份名单开放。
    await addMcpServer({ ...server, tools: enabled }, signal);
    return `已安装 MCP「${server.id}」，开启 ${enabled.length} 个工具。下一条消息即可调用。`;
  } finally {
    await mcp.close();
  }
}
