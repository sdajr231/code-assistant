import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import type { ModelTool, ToolResult } from "./model";
import { dataRoot } from "./settings";
import { filePath, textFile } from "./workspace";

const skillName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const metadataSchema = z.object({ name: skillName, description: z.string().trim().min(1).max(1024) });
const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;
const metadataLimit = 8_192;
const instructionLimit = 8_000;

type Skill = { name: string; description: string; root: string; directory: string; scope: "personal" | "project" };

export class SkillInputError extends Error {}

// SKILL.md 开头两个 --- 之间是 YAML，name 和 description 用于发现与选择这个 Skill。
function parseMetadata(text: string) {
  const header = frontmatter.exec(text);
  if (!header) return;
  const parsed = metadataSchema.safeParse(parse(header[1], { maxAliasCount: 0 }));
  return parsed.success ? parsed.data : undefined;
}

// 枚举目录时只读每个文件开头的元数据，避免为了展示目录就把所有正文读入模型上下文。
async function skillMetadata(root: string, relative: string) {
  const file = await open(await filePath(root, relative), "r");
  try {
    if (!(await file.stat()).isFile()) return;
    const buffer = Buffer.alloc(metadataLimit);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    return parseMetadata(buffer.toString("utf8", 0, bytesRead));
  } finally {
    await file.close();
  }
}

// 拒绝二进制或超大文件；元数据只从开头 8KB 解析，正文留到加载时再读。
function validateSkillDocument(document: unknown) {
  if (typeof document !== "string" || Buffer.byteLength(document) > 96_000 || /[\x00\ufffd]/.test(document)) {
    throw new SkillInputError("请选择小于 96 KB 的 UTF-8 SKILL.md 文件。");
  }
  let metadata;
  try {
    metadata = parseMetadata(Buffer.from(document).subarray(0, metadataLimit).toString("utf8"));
  } catch {
    throw new SkillInputError("SKILL.md 开头的 YAML 无法读取。请检查 name 和 description。");
  }
  if (!metadata) throw new SkillInputError("SKILL.md 开头需包含有效的 name 和 description。名称可用小写英文字母、数字和连字符。");
  return metadata;
}

// 导入单个文件时以元数据里的 name 命名个人目录，wx 保证不会覆盖已安装的同名文件。
export async function importPersonalSkill(document: unknown) {
  const metadata = validateSkillDocument(document);
  await mkdir(dataRoot, { recursive: true });
  const directory = "skills/" + metadata.name;
  await mkdir(await filePath(dataRoot, directory), { recursive: true });
  const target = await filePath(dataRoot, directory + "/SKILL.md");
  try {
    await writeFile(target, String(document), { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SkillInputError("已存在同名 Skill「" + metadata.name + "」。请更改名称后再导入。");
    throw error;
  }
  return metadata;
}

// 带附件的 Skill 先写进临时目录，所有文件成功写入后再整体改名，避免半成品出现在目录里。
export async function installPersonalSkillFiles(files: ReadonlyMap<string, Buffer>, signal: AbortSignal) {
  const metadata = validateSkillDocument(files.get("SKILL.md")?.toString("utf8"));
  await mkdir(dataRoot, { recursive: true });
  const parent = await filePath(dataRoot, "skills");
  await mkdir(parent, { recursive: true });
  const target = await filePath(dataRoot, "skills/" + metadata.name);
  const exists = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (exists) throw new SkillInputError("已存在同名 Skill「" + metadata.name + "」。现有文件已保留。");

  const staging = await mkdtemp(path.join(parent, ".install-"));
  let installed = false;
  try {
    for (const [relative, data] of files) {
      signal.throwIfAborted();
      const filename = await filePath(staging, relative);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, data, { flag: "wx", mode: 0o600 });
    }
    signal.throwIfAborted();
    await rename(staging, target);
    installed = true;
    return metadata;
  } finally {
    if (!installed) {
      const resolved = await realpath(staging);
      if (path.dirname(resolved) === await realpath(parent) && path.basename(resolved).startsWith(".install-")) {
        await rm(resolved, { recursive: true, force: true });
      }
    }
  }
}

// 依次检查个人目录和项目目录；同名时保留先发现的版本。用户显式点名时也会检查该名称。
export async function discoverSkills(workspaceRoot?: string, requestedName?: string) {
  const roots: Pick<Skill, "root" | "directory" | "scope">[] = [
    { root: dataRoot, directory: "skills", scope: "personal" },
  ];
  if (workspaceRoot) {
    roots.push({ root: workspaceRoot, directory: ".agents/skills", scope: "project" },
      { root: workspaceRoot, directory: ".claude/skills", scope: "project" });
  }
  const skills = new Map<string, Skill>();
  for (const root of roots) {
    const directory = await filePath(root.root, root.directory).catch(() => null);
    if (!directory) continue;
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    const names = entries.filter((entry) => entry.isDirectory() && skillName.safeParse(entry.name).success)
      .map(({ name }) => name).sort((a, b) => a.localeCompare(b));
    const candidates = names.slice(0, 40);
    if (requestedName && names.includes(requestedName) && !candidates.includes(requestedName)) candidates.unshift(requestedName);
    for (const name of candidates) {
      if (skills.has(name)) continue;
      const relative = root.directory + "/" + name;
      const fields = await skillMetadata(root.root, relative + "/SKILL.md").catch(() => undefined);
      if (fields?.name === name) skills.set(name, { ...root, ...fields, directory: relative });
    }
  }
  return skills;
}

// 发给模型的是一份有限长度的简介列表。完整操作步骤由模型选中某个 Skill 后再读取。
export function skillCatalog(skills: ReadonlyMap<string, Skill>) {
  return [...skills.values()].slice(0, 40).map(({ name, description, scope }) => ({
    name, description: description.slice(0, 260), scope,
  }));
}

const skillSchemas = {
  load_skill: z.strictObject({ name: skillName }),
  read_skill_resource: z.strictObject({
    name: skillName, path: z.string().min(1).max(400), start: z.number().int().min(1).default(1),
    lines: z.number().int().min(1).max(120).default(80),
  }),
};

export type SkillToolName = keyof typeof skillSchemas;
const descriptions: Record<SkillToolName, string> = {
  load_skill: "Load the instructions for a named skill in the available skill catalog when it applies to the current user task.",
  read_skill_resource: "Read a range of lines from a UTF-8 file inside a loaded skill. Use a path relative to the skill folder.",
};
export const skillModelTools: ModelTool[] = (Object.keys(skillSchemas) as SkillToolName[]).map((name) => ({
  type: "function", function: { name, description: descriptions[name], parameters: z.toJSONSchema(skillSchemas[name]) },
}));

// load_skill 把操作说明加入本轮已加载集合；read_skill_resource 只允许读取已加载 Skill 下的可见文本资料。
export async function useSkill(
  skills: ReadonlyMap<string, Skill>, active: Map<string, string>, tool: SkillToolName, input: unknown,
): Promise<ToolResult> {
  const request = tool === "load_skill"
    ? { tool, ...skillSchemas.load_skill.parse(input) }
    : { tool, ...skillSchemas.read_skill_resource.parse(input) };
  const { name } = request;
  const skill = skills.get(name);
  if (!skill) throw new Error("找不到 Skill「" + name + "」。请检查 Skill 名称和安装目录。");
  if (request.tool === "load_skill") {
    if (!active.has(name) && active.size >= 3) throw new Error("本轮已加载 3 个 Skills。");
    const document = await textFile(skill.root, skill.directory + "/SKILL.md");
    const header = frontmatter.exec(document);
    if (!header) throw new Error("SKILL.md 缺少 YAML 元数据。");
    const body = document.slice(header[0].length).trim();
    const text = name + "（" + (skill.scope === "project" ? "项目" : "个人") + "）\n" + body.slice(0, instructionLimit)
      + (body.length > instructionLimit ? "\n…请用 read_skill_resource 分段读取 SKILL.md。" : "");
    active.set(name, text);
    return { ok: true, text };
  }
  if (!active.has(name)) throw new Error("请先加载这个 Skill。");
  const { path: relative, start, lines } = request;
  if (relative.split("/").some((segment) => segment.startsWith("."))) throw new Error("请选择 Skill 中的可见资源文件。");
  const file = await textFile(skill.root, skill.directory + "/" + relative);
  const excerpt = file.split(/\r?\n/).slice(start - 1, start + lines - 1)
    .map((line, index) => (start + index) + " | " + line).join("\n");
  return { ok: true, text: excerpt.slice(0, instructionLimit) + (excerpt.length > instructionLimit ? "\n…请缩小读取范围。" : "") };
}
