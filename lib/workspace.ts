/*
 * 【文件导读】助手的"手"：所有文件读写、搜索、测试执行都在这里，也是安全边界的核心。
 *
 * 核心概念一：隔离工作目录（worktree）。助手不直接改用户的原仓库！
 * Git 项目用 git worktree 从最新提交检出一份独立副本（共享 Git 数据但文件独立），
 * 普通文件夹则复制一份快照。每条会话一个副本目录，改动只发生在副本里，
 * 用户在审查面板看 diff、自行决定是否采纳。
 *
 * 核心概念二：工具白名单。模型能做的动作只有 toolSchemas 里注册的 7 种
 * （列文件/搜索/读文件/批量读/替换文本/建文件/跑测试），没有任意命令行、没有 git push。
 * 每次调用先过 Zod 参数校验，再过路径安全检查（permitted/filePath），最后才真正执行。
 *
 * 核心概念三：路径安全。禁止访问 .git、.env 密钥文件、node_modules 等；
 * 逐级检查符号链接，防止用"快捷方式"骗过程序写到工作目录外面。
 */
import { execFile } from "node:child_process"; // 执行外部程序（程序+参数数组，防注入）
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises"; // 文件系统操作
import { randomUUID } from "node:crypto"; // 生成临时文件名用的随机ID
import path from "node:path"; // 路径拼接
import { z } from "zod"; // 参数校验
import { dataRoot, parseTestCommand, type RepositorySettings } from "./settings"; // 数据根目录、解析测试命令
import type { WorkspaceKind } from "./types"; // 工作区类型
import type { ToolResult } from "./model";

const demoRoot = path.join(dataRoot, "demo-repository"); // 演示仓库目录
const emptyHooks = path.join(dataRoot, "empty-hooks"); // 空hooks目录（禁用Git钩子）
const readLimit = 96_000; // 单个文件读取上限 96KB，防止超大文件撑爆上下文
// 内置演示的"埋好的 bug"：去重函数用 filter(Boolean) 会把空字符串也过滤掉。
// demoFix 就是标准答案（before→after），演示模式按预设步骤执行这次替换。
const fixtureFile = "src/unique-entries.mjs"; // 演示bug所在文件
const fixtureBug = "return [...new Set(values.filter(Boolean))];"; // bug代码
export const demoFix = { // 演示修复方案
  path: fixtureFile, // 文件
  before: fixtureBug, // 原代码
  after: "return [...new Set(values)];", // 修复后代码
};

type CommandResult = { stdout: string; stderr: string; exitCode: number; timedOut: boolean }; // 命令执行结果
// root 是本次会话实际读写的目录；tests 由项目所有者配置，第一个元素是程序，后面是传给它的参数。
export type Workspace = { root: string; tests?: [string, ...string[]] }; // 工作区：根目录+测试命令

// 子进程的环境变量白名单：只传路径、临时目录等运行必需项，API 密钥等一律不传给 Git/测试进程，
// 防止恶意仓库的钩子或测试脚本读到密钥。子进程仍以启动服务的本机用户身份运行。
const commandEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", ...Object.fromEntries( // 子进程环境：NODE_ENV=test+白名单变量
  Object.entries(process.env).filter(([key]) => // 过滤环境变量
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|lang|lc_all)$/i.test(key), // 只留路径/临时目录等必需项
  ),
) };

// 执行外部程序的统一入口。用 execFile（程序+参数数组）而不是拼 shell 命令字符串，
// 参数不会被 shell 解释，天然避免命令注入。收集标准输出/错误、退出码（0=成功）和是否超时；
// 取消信号到达时终止子进程。输出最多缓冲 1.5MB。
async function command( // 入参：工作目录、程序+参数、超时、取消信号
  cwd: string, argv: [string, ...string[]], timeout = 15_000, signal?: AbortSignal,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => { // 包装成Promise
    execFile(argv[0], argv.slice(1), { // 执行程序（首元素）+参数（其余）
      cwd, env: commandEnv, encoding: "utf8", timeout, signal, windowsHide: true, maxBuffer: 1_500_000, // 工作目录/白名单环境/utf8/超时/信号/隐藏窗口/1.5MB缓冲
    }, (error, stdout, stderr) => { // 完成回调
      if (signal?.aborted) return reject(signal.reason); // 已取消→用取消原因拒绝
      if (error && typeof error.code !== "number" && !error.killed) { // 非退出码错误且非被杀→执行失败
        return reject(new Error("命令执行失败：" + (error.code || error.message), { cause: error }));
      }
      resolve({ stdout, stderr, exitCode: error ? Number(error.code) || 1 : 0, timedOut: Boolean(error?.killed) }); // 返回输出/退出码/是否超时
    });
  });
}

// 应用自己发起的 Git 命令统一指向一个空的 hooks 目录。hooks（钩子）是仓库里"某操作发生时
// 自动执行的脚本"，恶意仓库可能借此执行任意代码；指向空目录等于禁用钩子。
async function git(root: string, args: string[], allowFailure = false, signal?: AbortSignal) { // 入参：目录、Git参数、是否允许失败
  const result = await command(root, ["git", "-c", "core.hooksPath=" + emptyHooks, ...args], 15_000, signal); // 执行git并禁用钩子
  if (!allowFailure && result.exitCode !== 0) { // 不允许失败且退出码非0
    throw new Error(result.stderr.trim() || "Git 命令失败"); // 抛错
  }
  return result; // 返回结果
}

let demoPreparation: Promise<void> | undefined; // 演示仓库准备Promise（只准备一次）

// 首次试用时创建一个小 Git 仓库，里面有一个会丢掉空字符串的函数和两个可实际执行的测试。
async function prepareDemo() { // 准备演示仓库
  await mkdir(demoRoot, { recursive: true }); // 建目录
  if (await isGitRepository(await realpath(demoRoot))) return; // 已是Git仓库→跳过
  await git(demoRoot, ["init"]); // 初始化Git
  await mkdir(path.join(demoRoot, "src"), { recursive: true }); // 建src
  await mkdir(path.join(demoRoot, "tests"), { recursive: true }); // 建tests
  await writeFile(path.join(demoRoot, "README.md"), "# List Utils\n\nA miniature repository for trying the agent.\n\nRun tests with `node --test`.\n"); // 写README
  await writeFile(path.join(demoRoot, fixtureFile), [ // 写带bug的源码
    "export function uniqueEntries(values) {",
    "  " + fixtureBug,
    "}",
    "",
  ].join("\n"));
  await writeFile(path.join(demoRoot, "tests/unique-entries.test.mjs"), [ // 写测试
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { uniqueEntries } from "../src/unique-entries.mjs";',
    "",
    'test("preserves an empty entry", () => {',
    '  assert.deepEqual(uniqueEntries(["", "a", "a"]), ["", "a"]);',
    "});",
    "",
    'test("preserves order while deduplicating", () => {',
    '  assert.deepEqual(uniqueEntries(["b", "a", "b"]), ["b", "a"]);',
    "});",
    "",
  ].join("\n"));
  await git(demoRoot, ["add", "--", "README.md", "src", "tests"]); // 暂存文件
  await git(demoRoot, ["-c", "user.name=Agent Demo", "-c", "user.email=demo@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Add starter example"]); // 提交（指定作者、禁签名）
}

// Git 会向上查找仓库。这里还要比对仓库根目录，否则普通子目录也可能被当成独立仓库。
export async function isGitRepository(root: string) { // 判断是否Git仓库
  const top = await git(root, ["rev-parse", "--show-toplevel"], true); // 取仓库根（允许失败）
  if (top.exitCode !== 0 || path.relative(root, await realpath(top.stdout.trim()))) return false; // 失败或根不是本目录→否
  return (await git(root, ["rev-parse", "--verify", "HEAD"], true)).exitCode === 0; // 有HEAD提交→是
}

// 递归复制普通文件夹：跳过内部目录、密钥文件和虚拟环境/缓存等大目录；不复制符号链接。
async function copyProjectFolder(source: string, target: string, signal?: AbortSignal) { // 入参：源、目标、信号
  for (const entry of await readdir(source, { withFileTypes: true })) { // 遍历源目录条目
    signal?.throwIfAborted(); // 查取消
    const name = entry.name; // 条目名
    if (!permitted(name) || [".venv", "venv", "__pycache__", ".cache"].includes(name.toLowerCase())) continue; // 黑名单或虚拟环境/缓存→跳过
    const from = path.join(source, name); // 源路径
    const to = path.join(target, name); // 目标路径
    if (path.relative(from, dataRoot) === "") continue; // 是应用数据目录本身→跳过
    if (entry.isDirectory()) { // 目录
      await mkdir(to); // 建目标目录
      await copyProjectFolder(from, to, signal); // 递归复制
    } else if (entry.isFile()) { // 普通文件
      await copyFile(from, to); // 复制（符号链接不复制）
    }
  }
}

// 普通文件夹也需要比较修改前后：在临时副本中建立 Git 基线，完成后再把它移到会话目录。
async function createFolderSnapshot(source: string, root: string, signal?: AbortSignal) { // 入参：源、会话目录、信号
  const temporary = await mkdtemp(path.join(path.dirname(root), ".folder-")); // 建临时目录
  try {
    await copyProjectFolder(source, temporary, signal); // 复制源到临时目录
    await git(temporary, ["init", "--template=" + emptyHooks]); // 初始化Git（空hooks模板）
    await git(temporary, ["add", "--all", "--force"]); // 全部暂存
    await git(temporary, ["-c", "user.name=Local Coding Agent", "-c", "user.email=agent@example.invalid", // 提交快照（指定作者）
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Save folder snapshot"]);
    signal?.throwIfAborted(); // 查取消
    await rename(temporary, root); // 原子移动到会话目录
  } finally {
    await rm(temporary, { recursive: true, force: true }); // 清理临时目录（已移走则无操作）
  }
}

// ★ 为每条仓库会话创建独立的代码目录（隔离改动的关键）。
// Git worktree 是 Git 的"多工作目录"功能：同一个仓库可以同时检出多份文件到不同目录，
// 共享提交历史但互不干扰。这里从 HEAD（最新提交）检出一份到 .agent-data/worktrees/会话ID。
// 普通文件夹没有 Git，就复制一份并就地建一个快照提交当作"修改前"基线。
// 同一会话的后续轮次发现目录已存在（有 .git）就直接复用，改动得以累积。
export async function openWorkspace(kind: WorkspaceKind, id: string, repository?: RepositorySettings, signal?: AbortSignal): Promise<Workspace | undefined> { // 入参：类型/会话ID/仓库设置/信号
  const source = kind === "demo" ? demoRoot : repository?.repositoryPath; // 源目录：演示或项目路径
  if (!source) return; // 无源→undefined
  const root = path.join(dataRoot, "worktrees", id); // 会话工作目录
  await mkdir(emptyHooks, { recursive: true }); // 确保空hooks目录
  await mkdir(path.dirname(root), { recursive: true }); // 确保worktrees父目录
  if (kind === "demo") { // 演示模式
    demoPreparation ??= prepareDemo().catch((error: unknown) => { // 只准备一次（??=空才赋值）
      demoPreparation = undefined; // 失败重置以便重试
      throw error;
    });
    await demoPreparation; // 等准备完成
  }
  const tests: Workspace["tests"] = kind === "demo" ? [process.execPath, "--test"] : parseTestCommand(repository?.testCommand ?? ""); // 测试命令：演示用node --test；项目用配置
  try {
    await access(path.join(root, ".git")); // 检查工作目录是否已存在（有.git）
  } catch { // 不存在→新建
    const sourceRoot = await realpath(path.resolve(source)); // 解析源真实路径
    if (repository?.kind === "folder") await createFolderSnapshot(sourceRoot, root, signal); // 普通文件夹→快照
    else await git(sourceRoot, ["worktree", "add", "--detach", root, "HEAD"]); // Git→检出worktree
  }
  return { root, tests }; // 返回工作区
}

// 路径黑名单：工具对外使用斜杠分隔的相对路径，逐段检查。
// 禁止 .git（仓库内部数据）、.agent-data（本应用数据）、node_modules（依赖）、.env*（密钥，.env.example 除外），
// 以及 Windows 非法字符、结尾点/空格等危险文件名。
function permitted(relative: string) { // 判断相对路径是否允许
  return relative.split("/").every((segment) => { // 每段都要通过
    const name = segment.toLowerCase(); // 小写名
    return segment.length > 0 && !/[:\\\x00-\x1f]/.test(segment) && !/[. ]$/.test(segment) // 非空、无非法字符、不以点/空格结尾
      && ![".", "..", ".git", ".agent-data", ".next", "node_modules"].includes(name) // 不在黑名单
      && (name === ".env.example" || (name !== ".env" && !name.startsWith(".env."))); // .env.example放行，其余.env*拒绝
  });
}

// 判断 file 是否仍在 root 目录内部（相对路径不以 .. 开头、不是绝对路径）。
function inside(root: string, file: string) { // 判断file在root内
  const relative = path.relative(root, file); // 求相对路径
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep); // 非绝对、非..、不以../开头
}

// ★ 路径安全的总闸门，每次文件操作前必经。三重检查：
// 1) 黑名单（permitted）；2) 解析后的路径必须在工作目录内；
// 3) 逐级检查每一段真实路径——符号链接（类似快捷方式）可能指向目录外，一律拒绝；
//    创建新文件时目标还不存在，就检查它已存在的父目录。realpath 会解析出链接的真实指向。
export async function filePath(root: string, relative: string) { // 入参：工作目录、相对路径
  if (!permitted(relative)) throw new Error("文件路径超出允许范围。"); // 黑名单→拒绝
  const file = path.resolve(root, ...relative.split("/")); // 解析成绝对路径
  const realRoot = await realpath(root); // 工作目录真实路径
  if (!inside(root, file)) throw new Error("文件路径超出工作目录。"); // 不在目录内→拒绝
  let cursor = root; // 逐级检查的游标
  for (const segment of relative.split("/")) { // 遍历每段
    cursor = path.join(cursor, segment); // 拼到当前段
    const existing = await lstat(cursor).catch((error: NodeJS.ErrnoException) => { // 取本段状态（不跟随链接）
      if (error.code === "ENOENT") return null; // 不存在→null（新文件）
      throw error; // 其他错误抛出
    });
    if (existing?.isSymbolicLink()) throw new Error("工具只处理工作目录中的普通文件。"); // 是符号链接→拒绝
    if (existing && !inside(realRoot, await realpath(cursor))) throw new Error("文件路径超出工作目录。"); // 真实指向在目录外→拒绝
  }
  return file; // 通过→返回绝对路径
}

// 读取文本文件：先过路径闸门，再限制大小（96KB）；含 NUL 字节或替换符 说明是二进制/非 UTF-8，拒绝。
export async function textFile(root: string, relative: string, signal?: AbortSignal) { // 读文本文件
  const file = await filePath(root, relative); // 过路径闸门
  const info = await stat(file); // 取文件信息
  if (!info.isFile() || info.size > readLimit) throw new Error("请选择小于 96 KB 的文本文件。"); // 非文件或超96KB→拒绝
  const data = await readFile(file, { encoding: "utf8", signal }); // 读内容
  if (data.includes("\x00") || data.includes("\ufffd")) throw new Error("工具支持 UTF-8 文本文件。"); // 含NUL或替换符→二进制/非UTF8→拒绝
  return data; // 返回文本
}

// 同一个仓库的多个 worktree 共用 Git 数据目录。RAG 用它识别仓库，再用提交号区分代码版本。
export async function repositoryRevision(root: string) { // 取仓库标识+提交号
  const commonDir = await git(root, ["rev-parse", "--git-common-dir"]); // 取共用Git数据目录
  const commit = await git(root, ["rev-parse", "--verify", "HEAD"]); // 取当前提交
  return { gitDirectory: await realpath(path.resolve(root, commonDir.stdout.trim())), commit: commit.stdout.trim() }; // 返回真实Git目录+提交号
}

// 生成器函数（function*）：每 yield 一个文件就暂停，调用方消费一个再继续，避免一次性读入全部源码。
// 只索引已提交的代码/文档类文件，跳过构建产物、依赖目录和压缩文件，最多 350 个。
export async function* repositoryIndexFiles(root: string, commit: string, signal: AbortSignal) { // 异步生成器：逐个产出可索引文件
  const result = await git(root, ["ls-tree", "-r", "--name-only", "-z", commit]); // 列出该提交全部文件（NUL分隔）
  const eligible = result.stdout.split("\x00").filter((file) => permitted(file) // 过滤：过黑名单
    && /\.(tsx?|jsx?|[cm]js|mdx?|txt|py|go|rs|java|cs|rb|vue|svelte|css|scss|html|sql)$/i.test(file) // 且是代码/文档扩展名
    && !/(^|\/)(vendor|dist|build|coverage|fixtures|secrets?|credentials)(\/|[.-]|$)/i.test(file) // 且不在构建/依赖/密钥目录
    && !/\.(min|bundle)\./i.test(file)); // 且非压缩文件
  for (const file of eligible.slice(0, 350)) { // 最多350个
    signal.throwIfAborted(); // 查取消
    const spec = commit + ":" + file; // Git对象规格：提交:文件
    const size = await git(root, ["cat-file", "-s", spec], true); // 取大小（允许失败）
    if (size.exitCode !== 0 || Number(size.stdout) > readLimit) continue; // 失败或超96KB→跳过
    const blob = await git(root, ["cat-file", "blob", spec], true); // 取内容
    if (blob.exitCode === 0 && !/[\x00\ufffd]/.test(blob.stdout) && blob.stdout.trim()) { // 成功且是纯文本且非空
      yield { file, content: blob.stdout }; // 产出
    }
  }
}

// 列出工作目录里工具可见的全部文件：Git 已跟踪的 + 未跟踪但未被 .gitignore 排除的，再过黑名单。
async function files(root: string, signal: AbortSignal) { // 列可见文件
  const result = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], false, signal); // 已跟踪+未跟踪(排除gitignore)
  return [...new Set(result.stdout.split("\x00").filter((file) => file && permitted(file)))]; // 去重+过黑名单
}

// 安全写文件的两种方式：
// 创建（create=true）：flag:"wx" 表示"文件已存在就报错"，绝不覆盖已有内容；
// 修改（create=false）：先把新内容写到同目录临时文件，再 rename 原子替换——
// 要么旧内容要么新内容，不会出现写了一半的损坏文件；同时保留原文件权限位。
async function saveFile(root: string, relative: string, content: string, create: boolean, signal: AbortSignal) { // 入参：目录/路径/内容/是否创建
  const file = await filePath(root, relative); // 过路径闸门
  await mkdir(path.dirname(file), { recursive: true }); // 确保父目录
  signal.throwIfAborted();
  if (create) { // 创建模式
    await writeFile(file, content, { encoding: "utf8", flag: "wx" }).catch((error: NodeJS.ErrnoException) => { // wx=存在即报错
      if (error.code === "EEXIST") throw new Error("文件已经存在。请先读取，再使用 replace_text。"); // 已存在→提示
      throw error; // 其他错误抛出
    });
  } else { // 修改模式
    const temporary = path.join(path.dirname(file), ".agent-write-" + randomUUID()); // 同目录临时文件
    try {
      const mode = (await stat(file)).mode; // 取原文件权限
      await writeFile(temporary, content, { encoding: "utf8", mode, flag: "wx" }); // 写临时文件（保留权限）
      signal.throwIfAborted();
      await rename(temporary, file); // 原子替换
    } finally {
      await rm(temporary, { force: true }); // 清理临时文件
    }
  }
  return relative; // 返回相对路径
}

// ★ 生成代码审查面板显示的 diff。两部分拼起来：
// 1) 已跟踪文件的修改：git diff HEAD 直接给出；
// 2) 新建的未跟踪文件：git diff 看不到它们，所以对每个新文件单独执行
//    "与空文件比较"（--no-index /dev/null 文件），得到全文件新增的 diff。
// 上限：新文件最多取 25 个、正文最多 10 万字符（files 清单仍是完整的）。
export async function getPatch(workspace: Workspace) { // 生成diff
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color"]; // 统一diff选项：禁外部diff/文本转换/颜色
  const changed = await git(workspace.root, ["diff", ...flags, "--name-only", "-z", "HEAD", "--"]); // 已跟踪改动文件名
  const changedFiles = changed.stdout.split("\x00").filter(Boolean); // 拆分去空
  const diff = await git(workspace.root, ["diff", ...flags, "HEAD", "--"]); // 已跟踪改动正文
  const untracked = await git(workspace.root, ["ls-files", "-z", "--others", "--exclude-standard"]); // 未跟踪文件
  const additions = untracked.stdout.split("\x00").filter((file) => file && permitted(file)); // 过黑名单
  const newPatches: string[] = []; // 新文件diff收集
  for (const file of additions.slice(0, 25)) { // 最多25个新文件
    const result = await git(workspace.root, ["diff", ...flags, "--no-index", "--", "/dev/null", file], true); // 与空文件比较得全新增diff
    if (result.exitCode <= 1) newPatches.push(result.stdout); // 退出码0/1都算有diff
  }
  // 文件列表包含全部选中的改动路径；预览正文最多收录 25 个未跟踪文件，合并后最多保留 100,000 个字符。
  return { patch: [diff.stdout, ...newPatches].join("").slice(0, 100_000), files: [...changedFiles, ...additions] }; // 正文截10万字符；文件清单完整
}

const readSectionSchema = z.strictObject({ // 读取片段的参数规则
  path: z.string().max(400), // 路径≤400字符
  start: z.number().int().min(1).default(1), // 起始行≥1，默认1
  lines: z.number().int().min(1).max(150).default(100), // 行数1~150，默认100
});

// 外部参数的起始行从 1 开始；读取后补回原文件行号，便于引用和继续读取。
async function readSection(root: string, section: z.output<typeof readSectionSchema>, limit: number, signal: AbortSignal) { // 入参：目录/片段参数/输出上限
  const { path, start, lines } = section; // 解构参数
  const content = await textFile(root, path, signal); // 读全文
  const excerpt = content.split(/\r?\n/).slice(start - 1, start + lines - 1) // 按行切取范围
    .map((line, index) => (start + index) + " | " + line).join("\n"); // 每行加"行号 | "前缀
  const notice = "\n…输出已截断，请指定更小的行范围。"; // 截断提示
  return excerpt.length > limit ? excerpt.slice(0, limit - notice.length) + notice : excerpt; // 超上限→截断加提示
}

// ★ 7 个内置工具的参数规则（Zod schema）。一份定义两用：
// model.ts 把它转成 JSON Schema 发给模型看（"你可以怎么调我"），
// useTool 执行前再按同一规则真正校验模型传来的参数——模型说了不算，校验通过才执行。
// strictObject 表示多传未声明的字段也会被拒绝。
export const toolSchemas = { // 7个工具的参数规则
  list_files: z.strictObject({ prefix: z.string().max(200).default("") }), // 列文件：可选前缀
  search_files: z.strictObject({ query: z.string().min(1).max(160), prefix: z.string().max(200).default("") }), // 搜索：关键词+可选前缀
  read_file: readSectionSchema, // 读文件：片段参数
  read_files: z.strictObject({ files: z.array(readSectionSchema).min(1).max(8) }), // 批量读：1~8个片段
  replace_text: z.strictObject({ path: z.string().max(400), before: z.string().min(1).max(25_000), after: z.string().max(25_000) }), // 替换：路径+原串+新串
  create_file: z.strictObject({ path: z.string().max(400), content: z.string().max(25_000) }), // 建文件：路径+内容
  run_tests: z.strictObject({}), // 跑测试：无参数
};

export type ToolName = keyof typeof toolSchemas; // 工具名联合类型

// 发给模型看的工具说明（英文，模型对英文指令理解更稳）。界面显示用 sessions.ts 的中文 toolLabels。
export const toolDescriptions: Record<ToolName, string> = { // 工具英文说明
  list_files: "List project files under an optional path prefix.",
  search_files: "Search paths and file contents for a literal substring, case-insensitive. Returns matching paths and lines. An optional path prefix narrows the search.",
  read_file: "Read a UTF-8 text file with line numbers.",
  read_files: "Read selected line ranges from up to eight UTF-8 files in one call. Use this for independent reads. Specify only the lines relevant to the task.",
  replace_text: "Replace one unique exact text match in an existing file.",
  create_file: "Create a UTF-8 text file. Fails when the path already exists.",
  run_tests: "Run the test command configured by the workspace owner.",
};

// ★ 内置工具的执行入口：先查取消信号，再按工具名分派。每个分支都先 parse 校验参数。
// 返回值 { text, ok }：text 是给模型看的真实结果，ok 是成败（模型据此决定下一步）。
export async function useTool(workspace: Workspace, tool: ToolName, input: unknown, signal: AbortSignal): Promise<ToolResult> {
  signal.throwIfAborted(); // 先查取消
  const root = workspace.root; // 工作目录
  switch (tool) { // 按工具分派
    // 列文件：可按路径前缀过滤，最多返回 180 条，避免清单本身占满上下文。
    case "list_files": {
      const { prefix } = toolSchemas[tool].parse(input); // 校验参数
      const matched = (await files(root, signal)).filter((file) => file.startsWith(prefix)); // 列文件并按前缀过滤
      return { text: matched.slice(0, 180).join("\n") || "没有匹配的文件。", ok: true }; // 最多180条
    }
    // 搜索：字面子串匹配（不是正则），大小写不敏感。先匹配文件名，再扫文件内容。
    case "search_files": {
      const { query, prefix } = toolSchemas[tool].parse(input); // 校验参数
      const needle = query.toLowerCase(); // 关键词转小写
      const candidates = (await files(root, signal)).filter((file) => file.startsWith(prefix)); // 候选文件
      const pathHits = candidates.filter((name) => name.toLowerCase().includes(needle)).slice(0, 12); // 文件名命中（最多12）
      const hits: string[] = []; // 内容命中收集
      // 分批并行读文件，控制同时打开的文件数量；命中结果足够时提前结束。
      const visible = candidates.slice(0, 3000); // 最多扫3000个文件
      for (let offset = 0; offset < visible.length && hits.length < 35; offset += 16) { // 每批16个，命中够35停
        signal.throwIfAborted(); // 查取消
        const matches = await Promise.all(visible.slice(offset, offset + 16).map(async (name) => { // 并行读本批
          const content = await textFile(root, name, signal).catch(() => ""); // 读文件（失败置空）
          return content.split(/\r?\n/).flatMap((line, index) => // 逐行找命中
            line.toLowerCase().includes(needle) ? [name + ":" + (index + 1) + ": " + line.slice(0, 250)] : [], // 命中→"文件:行号: 内容(截250)"
          ).slice(0, 35); // 单文件最多35条
        }));
        for (const match of matches) { // 汇总本批命中
          hits.push(...match.slice(0, 35 - hits.length)); // 补足到35条
        }
      }
      signal.throwIfAborted(); // 查取消
      const results = [...pathHits.map((name) => "路径匹配：" + name), ...hits]; // 路径命中+内容命中
      if (hits.length === 35 || candidates.length > visible.length) results.push("结果达到上限，可按路径前缀缩小搜索范围。"); // 达上限→提示
      return { text: results.join("\n") || "没有找到匹配内容。", ok: true }; // 返回结果
    }
    case "read_file": { // 读单文件
      const section = toolSchemas[tool].parse(input); // 校验参数
      return { text: await readSection(root, section, 12_000, signal), ok: true }; // 读片段（上限12000字符）
    }
    // 批量读取：一次最多 8 个文件，总输出预算约 11.5K 字符平分给各文件；
    // 单个文件失败不影响其他文件，错误原因单独返回。
    case "read_files": {
      const { files } = toolSchemas[tool].parse(input); // 校验参数
      const limit = Math.floor(11_500 / files.length); // 总预算平分
      const results = await Promise.allSettled(files.map((file) => readSection(root, file, limit - file.path.length - 4, signal))); // 并行读（各自上限扣除路径长度）
      signal.throwIfAborted(); // 查取消
      return {
        text: results.map((result, index) => files[index].path + "\n" + (result.status === "fulfilled" ? result.value : // 成功→内容
          result.reason instanceof Error ? result.reason.message : "读取失败。")).join("\n\n"), // 失败→错误信息
        ok: results.every((result) => result.status === "fulfilled"), // 全部成功才ok
      };
    }
    // 替换文本：精确匹配替换（不是正则）。split(before) 恰好分成两段 = 全文只出现一次。
    case "replace_text": {
      const { path, before, after } = toolSchemas[tool].parse(input); // 校验参数
      const previous = await textFile(root, path, signal); // 读原文件
      const matches = previous.split(before); // 按原串切分
      // before 在文件里必须恰好出现一次，避免同一段文字出现在多处时改错位置。
      if (matches.length !== 2) throw new Error("替换内容需要在文件中准确匹配一次。"); // 不是恰好两段→报错
      await saveFile(root, path, matches.join(after), false, signal); // 用新串拼接后写回（修改模式）
      return { text: "已修改 " + path, ok: true }; // 返回结果
    }
    case "create_file": { // 建文件
      const { path, content } = toolSchemas[tool].parse(input); // 校验参数
      await saveFile(root, path, content, true, signal); // 创建模式写入
      return { text: "已创建 " + path, ok: true }; // 返回结果
    }
    case "run_tests": { // 跑测试
      toolSchemas[tool].parse(input); // 校验（无参数）
      // 测试命令来自项目设置；返回结果包含退出码和末尾日志，下一轮模型可以据此修订。
      if (!workspace.tests) return { text: "此仓库尚未配置测试命令。", ok: false, testResult: "not-run" };
      const result = await command(root, workspace.tests, 60_000, signal); // 执行测试（60秒超时）
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n"); // 合并输出
      const summary = result.timedOut ? "测试命令超时" : "退出码 " + result.exitCode; // 摘要
      const ok = result.exitCode === 0 && !result.timedOut;
      return { text: summary + "\n" + output.slice(-13_000), ok, testResult: ok ? "passed" : "failed", failure: result.timedOut ? "timeout" : undefined };
    }
  }
}
