/*
 * 【文件导读】Skill 系统：给模型看的"操作说明书"。一个 Skill = 一个文件夹，
 * 里面必有 SKILL.md（开头 YAML 元数据写 name/description，正文是操作步骤），可带附件。
 *
 * 核心设计：渐进式披露（progressive disclosure）。发给模型的只是所有 Skill 的"简介目录"
 * （名字+一句描述，很省 Token）；模型觉得某个 Skill 与任务相关，才调 load_skill 读正文，
 * 需要附件再调 read_skill_resource 分段读。这样装几十个 Skill 也不会撑爆上下文。
 *
 * 两个来源：个人目录（.agent-data/skills，用户导入/对话安装）和项目目录
 * （仓库里的 .agents/skills、.claude/skills，随项目走）。同名时个人优先。
 * 注意：Skill 只是参考流程，不是权限——能执行什么仍由工具白名单决定。
 */
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises"; // 文件系统操作（Promise版）
import path from "node:path"; // 路径工具
import { parse } from "yaml"; // YAML 解析（读 SKILL.md 开头元数据）
import { z } from "zod"; // 参数校验库
import type { ModelTool, ToolResult } from "./model"; // 工具说明书、工具结果类型
import { dataRoot } from "./settings"; // 数据根目录 .agent-data
import { filePath, textFile } from "./workspace"; // 路径安全闸门、文本文件读取

const skillName = z.string().max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/); // Skill名规则：小写字母数字+连字符，最长64
const metadataSchema = z.object({ name: skillName, description: z.string().trim().min(1).max(1024) }); // 元数据规则：名+描述(1~1024字)
const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/; // 匹配开头两个---之间的YAML（允许BOM和CRLF）
const metadataLimit = 8_192; // 元数据只读开头8KB
const instructionLimit = 8_000; // 正文/资源单次最多返回8000字符

type Skill = { name: string; description: string; root: string; directory: string; scope: "personal" | "project" }; // 一个Skill：名/描述/根目录/相对目录/来源

export class SkillInputError extends Error {} // 专用错误类：区分用户输入错误和系统故障

// SKILL.md 开头两个 --- 之间是 YAML，name 和 description 用于发现与选择这个 Skill。
function parseMetadata(text: string) { // 从文本开头解析元数据
  const header = frontmatter.exec(text); // 匹配YAML头
  if (!header) return; // 没有头→返回undefined
  const parsed = metadataSchema.safeParse(parse(header[1], { maxAliasCount: 0 })); // 解析YAML并校验（禁别名防攻击）
  return parsed.success ? parsed.data : undefined; // 校验通过返回数据，否则undefined
}

// 枚举目录时只读每个文件开头的元数据，避免为了展示目录就把所有正文读入模型上下文。
async function skillMetadata(root: string, relative: string) { // 入参：根目录、SKILL.md相对路径
  const file = await open(await filePath(root, relative), "r"); // 过路径闸门后只读打开
  try {
    if (!(await file.stat()).isFile()) return; // 不是普通文件→跳过
    const buffer = Buffer.alloc(metadataLimit); // 分配8KB缓冲
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0); // 只读开头8KB
    return parseMetadata(buffer.toString("utf8", 0, bytesRead)); // 解析读到的部分
  } finally {
    await file.close(); // 无论成败关闭文件
  }
}

// 拒绝二进制或超大文件；元数据只从开头 8KB 解析，正文留到加载时再读。
function validateSkillDocument(document: unknown) { // 校验导入的SKILL.md内容
  if (typeof document !== "string" || Buffer.byteLength(document) > 96_000 || /[\x00\ufffd]/.test(document)) { // 非字符串/超96KB/含NUL或替换符（二进制）
    throw new SkillInputError("请选择小于 96 KB 的 UTF-8 SKILL.md 文件。"); // 拒绝
  }
  let metadata; // 元数据变量
  try {
    metadata = parseMetadata(Buffer.from(document).subarray(0, metadataLimit).toString("utf8")); // 取开头8KB解析
  } catch {
    throw new SkillInputError("SKILL.md 开头的 YAML 无法读取。请检查 name 和 description。"); // YAML解析失败
  }
  if (!metadata) throw new SkillInputError("SKILL.md 开头需包含有效的 name 和 description。名称可用小写英文字母、数字和连字符。"); // 无有效元数据
  return metadata; // 返回校验通过的元数据
}

// 导入单个文件时以元数据里的 name 命名个人目录，wx 保证不会覆盖已安装的同名文件。
export async function importPersonalSkill(document: unknown) { // 导入单文件Skill
  const metadata = validateSkillDocument(document); // 校验内容
  await mkdir(dataRoot, { recursive: true }); // 确保数据根目录存在
  const directory = "skills/" + metadata.name; // 目标目录：skills/名称
  await mkdir(await filePath(dataRoot, directory), { recursive: true }); // 过闸门后建目录
  const target = await filePath(dataRoot, directory + "/SKILL.md"); // 目标文件路径
  try {
    await writeFile(target, String(document), { encoding: "utf8", flag: "wx", mode: 0o600 }); // wx独占写入（已存在则报错）；权限仅本用户
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new SkillInputError("已存在同名 Skill「" + metadata.name + "」。请更改名称后再导入。"); // 已存在→提示改名
    throw error; // 其他错误抛出
  }
  return metadata; // 返回元数据
}

// 带附件的 Skill 先写进临时目录，所有文件成功写入后再整体改名，避免半成品出现在目录里。
export async function installPersonalSkillFiles(files: ReadonlyMap<string, Buffer>, signal: AbortSignal) { // 入参：文件表、取消信号
  const metadata = validateSkillDocument(files.get("SKILL.md")?.toString("utf8")); // 校验SKILL.md
  await mkdir(dataRoot, { recursive: true }); // 确保根目录
  const parent = await filePath(dataRoot, "skills"); // skills父目录
  await mkdir(parent, { recursive: true }); // 确保父目录
  const target = await filePath(dataRoot, "skills/" + metadata.name); // 最终目标目录
  const exists = await lstat(target).catch((error: NodeJS.ErrnoException) => { // 检查目标是否已存在（lstat不解析符号链接）
    if (error.code !== "ENOENT") throw error; // 非"不存在"错误→抛出
  });
  if (exists) throw new SkillInputError("已存在同名 Skill「" + metadata.name + "」。现有文件已保留。"); // 已存在→拒绝（保留现有）

  const staging = await mkdtemp(path.join(parent, ".install-")); // 建临时暂存目录（.install-随机后缀）
  let installed = false; // 是否已成功安装
  try {
    for (const [relative, data] of files) { // 遍历每个文件
      signal.throwIfAborted(); // 查取消
      const filename = await filePath(staging, relative); // 过闸门得到暂存路径
      await mkdir(path.dirname(filename), { recursive: true }); // 建父目录
      await writeFile(filename, data, { flag: "wx", mode: 0o600 }); // 独占写入
    }
    signal.throwIfAborted(); // 再查取消
    await rename(staging, target); // 全部写完→原子改名到目标
    installed = true; // 标记成功
    return metadata; // 返回元数据
  } finally {
    if (!installed) { // 失败→清理暂存目录
      const resolved = await realpath(staging); // 解析真实路径
      if (path.dirname(resolved) === await realpath(parent) && path.basename(resolved).startsWith(".install-")) { // 确认仍在skills下且是.install-前缀（防误删）
        await rm(resolved, { recursive: true, force: true }); // 删除暂存
      }
    }
  }
}

// 扫描两个来源目录，收集合法命名的 Skill 子目录（每目录最多看 40 个），只读元数据不读正文。
// 用户显式点名的 Skill 即使排在 40 名之外也会被纳入。同名保留先发现的（个人优先）。
export async function discoverSkills(workspaceRoot?: string, requestedName?: string) { // 入参：工作目录、点名的Skill
  const roots: Pick<Skill, "root" | "directory" | "scope">[] = [ // 来源列表（个人优先）
    { root: dataRoot, directory: "skills", scope: "personal" }, // 个人目录
  ];
  if (workspaceRoot) { // 有工作目录→加项目来源
    roots.push({ root: workspaceRoot, directory: ".agents/skills", scope: "project" }, // 项目 .agents/skills
      { root: workspaceRoot, directory: ".claude/skills", scope: "project" }); // 项目 .claude/skills
  }
  const skills = new Map<string, Skill>(); // 收集结果：名→Skill
  for (const root of roots) { // 遍历每个来源
    const directory = await filePath(root.root, root.directory).catch(() => null); // 过闸门取目录（不存在置null）
    if (!directory) continue; // 目录不存在→跳过
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []); // 读目录条目（带类型）
    const names = entries.filter((entry) => entry.isDirectory() && skillName.safeParse(entry.name).success) // 只要合法命名的子目录
      .map(({ name }) => name).sort((a, b) => a.localeCompare(b)); // 取名并按字母排序
    const candidates = names.slice(0, 40); // 每目录最多看40个
    if (requestedName && names.includes(requestedName) && !candidates.includes(requestedName)) candidates.unshift(requestedName); // 点名的不在前40→插到最前
    for (const name of candidates) { // 遍历候选
      if (skills.has(name)) continue; // 同名已收（个人优先）→跳过
      const relative = root.directory + "/" + name; // Skill相对目录
      const fields = await skillMetadata(root.root, relative + "/SKILL.md").catch(() => undefined); // 读元数据（失败置undefined）
      if (fields?.name === name) skills.set(name, { ...root, ...fields, directory: relative }); // 元数据名与目录名一致才收入
    }
  }
  return skills; // 返回发现的Skill
}

// 发给模型的是一份有限长度的简介列表。完整操作步骤由模型选中某个 Skill 后再读取。
export function skillCatalog(skills: ReadonlyMap<string, Skill>) { // 生成简介目录
  return [...skills.values()].slice(0, 40).map(({ name, description, scope }) => ({ // 最多40个
    name, description: description.slice(0, 260), scope, // 名+描述(截260字)+来源
  }));
}

const skillSchemas = { // 两个Skill工具的参数规则
  load_skill: z.strictObject({ name: skillName }), // 加载：只要Skill名
  read_skill_resource: z.strictObject({ // 读资源
    name: skillName, path: z.string().min(1).max(400), start: z.number().int().min(1).default(1), // 名+相对路径+起始行(默认1)
    lines: z.number().int().min(1).max(120).default(80), // 行数1~120，默认80
  }),
};

export type SkillToolName = keyof typeof skillSchemas; // 两个工具名的联合类型
const descriptions: Record<SkillToolName, string> = { // 发给模型的工具说明
  load_skill: "Load the instructions for a named skill in the available skill catalog when it applies to the current user task.", // 加载说明
  read_skill_resource: "Read a range of lines from a UTF-8 file inside a loaded skill. Use a path relative to the skill folder.", // 读资源说明
};
export const skillModelTools: ModelTool[] = (Object.keys(skillSchemas) as SkillToolName[]).map((name) => ({ // 生成工具说明书
  type: "function", function: { name, description: descriptions[name], parameters: z.toJSONSchema(skillSchemas[name]) }, // 名+说明+Schema
}));

// ★ Skill 工具的执行。load_skill：读 SKILL.md 正文（截断到 8K 字符）加入本轮"已加载"集合，
// 每轮最多同时加载 3 个。read_skill_resource：只允许读已加载 Skill 内的可见文本文件
// （路径段不能以点开头，防读隐藏文件），按行范围返回并带行号。
export async function useSkill(
  skills: ReadonlyMap<string, Skill>, active: Map<string, string>, tool: SkillToolName, input: unknown, // 入参：发现的Skill、已加载集合、工具名、参数
  signal?: AbortSignal,
): Promise<ToolResult> {
  const request = tool === "load_skill" // 按工具名选校验规则
    ? { tool, ...skillSchemas.load_skill.parse(input) } // 加载请求
    : { tool, ...skillSchemas.read_skill_resource.parse(input) }; // 读资源请求
  const { name } = request; // 取Skill名
  const skill = skills.get(name); // 查找Skill
  if (!skill) throw new Error("找不到 Skill「" + name + "」。请检查 Skill 名称和安装目录。"); // 不存在→报错
  if (request.tool === "load_skill") { // 加载分支
    if (!active.has(name) && active.size >= 3) throw new Error("本轮已加载 3 个 Skills。"); // 未加载过且已满3个→报错
    const document = await textFile(skill.root, skill.directory + "/SKILL.md", signal);
    signal?.throwIfAborted();
    const header = frontmatter.exec(document); // 匹配YAML头
    if (!header) throw new Error("SKILL.md 缺少 YAML 元数据。"); // 无头→报错
    const body = document.slice(header[0].length).trim(); // 去掉头取正文
    const text = name + "（" + (skill.scope === "project" ? "项目" : "个人") + "）\n" + body.slice(0, instructionLimit) // 名+来源+正文(截8000字)
      + (body.length > instructionLimit ? "\n…请用 read_skill_resource 分段读取 SKILL.md。" : ""); // 超长提示分段读
    active.set(name, text); // 加入已加载集合
    return { ok: true, text }; // 返回正文
  }
  if (!active.has(name)) throw new Error("请先加载这个 Skill。"); // 读资源前必须先加载
  const { path: relative, start, lines } = request; // 取路径/起始行/行数
  if (relative.split("/").some((segment) => segment.startsWith("."))) throw new Error("请选择 Skill 中的可见资源文件。"); // 路径段以点开头→拒绝（防隐藏文件）
  const file = await textFile(skill.root, skill.directory + "/" + relative, signal);
  const excerpt = file.split(/\r?\n/).slice(start - 1, start + lines - 1) // 按行切分取范围
    .map((line, index) => (start + index) + " | " + line).join("\n"); // 每行加行号前缀
  return { ok: true, text: excerpt.slice(0, instructionLimit) + (excerpt.length > instructionLimit ? "\n…请缩小读取范围。" : "") }; // 截8000字，超长提示
}
