import { execFile } from "node:child_process";
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { dataRoot, parseTestCommand, type RepositorySettings } from "./settings";
import type { WorkspaceKind } from "./types";

const demoRoot = path.join(dataRoot, "demo-repository");
const emptyHooks = path.join(dataRoot, "empty-hooks");
const readLimit = 96_000;
const fixtureFile = "src/unique-entries.mjs";
const fixtureBug = "return [...new Set(values.filter(Boolean))];";
export const demoFix = {
  path: fixtureFile,
  before: fixtureBug,
  after: "return [...new Set(values)];",
};

type CommandResult = { stdout: string; stderr: string; exitCode: number; timedOut: boolean };
// root 是本次会话实际读写的目录；tests 由项目所有者配置，第一个元素是程序，后面是传给它的参数。
export type Workspace = { root: string; tests?: [string, ...string[]] };

// Git 和测试进程只继承这里筛选出的环境变量。子进程仍以启动服务的本机用户身份运行。
const commandEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", ...Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(path|pathext|systemroot|windir|comspec|temp|tmp|home|userprofile|appdata|localappdata|lang|lc_all)$/i.test(key),
  ),
) };

// 直接执行程序和参数数组，收集输出、退出码及超时状态。用户停止任务时，取消信号也传给子进程。
async function command(
  cwd: string, argv: [string, ...string[]], timeout = 15_000, signal?: AbortSignal,
): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(argv[0], argv.slice(1), {
      cwd, env: commandEnv, encoding: "utf8", timeout, signal, windowsHide: true, maxBuffer: 1_500_000,
    }, (error, stdout, stderr) => {
      if (signal?.aborted) return reject(signal.reason);
      if (error && typeof error.code !== "number" && !error.killed) {
        return reject(new Error("命令执行失败：" + (error.code || error.message)));
      }
      resolve({ stdout, stderr, exitCode: error ? Number(error.code) || 1 : 0, timedOut: Boolean(error?.killed) });
    });
  });
}

// 应用自己发起的 Git 命令统一使用空 hooks 目录，避免读写工作区时意外触发仓库钩子。
async function git(root: string, args: string[], allowFailure = false) {
  const result = await command(root, ["git", "-c", "core.hooksPath=" + emptyHooks, ...args]);
  if (!allowFailure && result.exitCode !== 0) {
    throw new Error(result.stderr.trim() || "Git 命令失败");
  }
  return result;
}

let demoPreparation: Promise<void> | undefined;

// 首次试用时创建一个小 Git 仓库，里面有一个会丢掉空字符串的函数和两个可实际执行的测试。
async function prepareDemo() {
  await mkdir(demoRoot, { recursive: true });
  if (await isGitRepository(await realpath(demoRoot))) return;
  await git(demoRoot, ["init"]);
  await mkdir(path.join(demoRoot, "src"), { recursive: true });
  await mkdir(path.join(demoRoot, "tests"), { recursive: true });
  await writeFile(path.join(demoRoot, "README.md"), "# List Utils\n\nA miniature repository for trying the agent.\n\nRun tests with `node --test`.\n");
  await writeFile(path.join(demoRoot, fixtureFile), [
    "export function uniqueEntries(values) {",
    "  " + fixtureBug,
    "}",
    "",
  ].join("\n"));
  await writeFile(path.join(demoRoot, "tests/unique-entries.test.mjs"), [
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
  await git(demoRoot, ["add", "--", "README.md", "src", "tests"]);
  await git(demoRoot, ["-c", "user.name=Agent Demo", "-c", "user.email=demo@example.invalid", "-c", "commit.gpgsign=false", "commit", "-m", "Add starter example"]);
}

// Git 会向上查找仓库。这里还要比对仓库根目录，否则普通子目录也可能被当成独立仓库。
export async function isGitRepository(root: string) {
  const top = await git(root, ["rev-parse", "--show-toplevel"], true);
  if (top.exitCode !== 0 || path.relative(root, await realpath(top.stdout.trim()))) return false;
  return (await git(root, ["rev-parse", "--verify", "HEAD"], true)).exitCode === 0;
}

async function copyProjectFolder(source: string, target: string, signal?: AbortSignal) {
  for (const entry of await readdir(source, { withFileTypes: true })) {
    signal?.throwIfAborted();
    const name = entry.name;
    if (!permitted(name) || [".venv", "venv", "__pycache__", ".cache"].includes(name.toLowerCase())) continue;
    const from = path.join(source, name);
    const to = path.join(target, name);
    if (path.relative(from, dataRoot) === "") continue;
    if (entry.isDirectory()) {
      await mkdir(to);
      await copyProjectFolder(from, to, signal);
    } else if (entry.isFile()) {
      await copyFile(from, to);
    }
  }
}

// 普通文件夹也需要比较修改前后：在临时副本中建立 Git 基线，完成后再把它移到会话目录。
async function createFolderSnapshot(source: string, root: string, signal?: AbortSignal) {
  const temporary = await mkdtemp(path.join(path.dirname(root), ".folder-"));
  try {
    await copyProjectFolder(source, temporary, signal);
    await git(temporary, ["init", "--template=" + emptyHooks]);
    await git(temporary, ["add", "--all", "--force"]);
    await git(temporary, ["-c", "user.name=Local Coding Agent", "-c", "user.email=agent@example.invalid",
      "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Save folder snapshot"]);
    signal?.throwIfAborted();
    await rename(temporary, root);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

// 为每条仓库会话创建独立的代码目录。Git 项目从 HEAD 检出 worktree；同一会话的后续轮次继续使用这个目录。
export async function openWorkspace(kind: WorkspaceKind, id: string, repository?: RepositorySettings, signal?: AbortSignal): Promise<Workspace | undefined> {
  const source = kind === "demo" ? demoRoot : repository?.repositoryPath;
  if (!source) return;
  const root = path.join(dataRoot, "worktrees", id);
  await mkdir(emptyHooks, { recursive: true });
  await mkdir(path.dirname(root), { recursive: true });
  if (kind === "demo") {
    demoPreparation ??= prepareDemo().catch((error: unknown) => {
      demoPreparation = undefined;
      throw error;
    });
    await demoPreparation;
  }
  const tests: Workspace["tests"] = kind === "demo" ? [process.execPath, "--test"] : parseTestCommand(repository?.testCommand ?? "");
  try {
    await access(path.join(root, ".git"));
  } catch {
    const sourceRoot = await realpath(path.resolve(source));
    if (repository?.kind === "folder") await createFolderSnapshot(sourceRoot, root, signal);
    else await git(sourceRoot, ["worktree", "add", "--detach", root, "HEAD"]);
  }
  return { root, tests };
}

// 工具对外使用斜杠分隔的相对路径。逐段过滤内部目录、环境密钥文件等内容。
function permitted(relative: string) {
  return relative.split("/").every((segment) => {
    const name = segment.toLowerCase();
    return segment.length > 0 && !/[:\\\x00-\x1f]/.test(segment) && !/[. ]$/.test(segment)
      && ![".", "..", ".git", ".agent-data", ".next", "node_modules"].includes(name)
      && (name === ".env.example" || (name !== ".env" && !name.startsWith(".env.")));
  });
}

function inside(root: string, file: string) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep);
}

// 逐级检查实际路径和符号链接。创建新文件时目标可能还不存在，所以也检查它已经存在的父目录。
export async function filePath(root: string, relative: string) {
  if (!permitted(relative)) throw new Error("文件路径超出允许范围。");
  const file = path.resolve(root, ...relative.split("/"));
  const realRoot = await realpath(root);
  if (!inside(root, file)) throw new Error("文件路径超出工作目录。");
  let cursor = root;
  for (const segment of relative.split("/")) {
    cursor = path.join(cursor, segment);
    const existing = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existing?.isSymbolicLink()) throw new Error("工具只处理工作目录中的普通文件。");
    if (existing && !inside(realRoot, await realpath(cursor))) throw new Error("文件路径超出工作目录。");
  }
  return file;
}

export async function textFile(root: string, relative: string) {
  const file = await filePath(root, relative);
  const info = await stat(file);
  if (!info.isFile() || info.size > readLimit) throw new Error("请选择小于 96 KB 的文本文件。");
  const data = await readFile(file, "utf8");
  if (data.includes("\x00") || data.includes("\ufffd")) throw new Error("工具支持 UTF-8 文本文件。");
  return data;
}

// 同一个仓库的多个 worktree 共用 Git 数据目录。RAG 用它识别仓库，再用提交号区分代码版本。
export async function repositoryRevision(root: string) {
  const commonDir = await git(root, ["rev-parse", "--git-common-dir"]);
  const commit = await git(root, ["rev-parse", "--verify", "HEAD"]);
  return { gitDirectory: await realpath(path.resolve(root, commonDir.stdout.trim())), commit: commit.stdout.trim() };
}

// 从指定提交读取代码内容，并保留路径；检索索引只覆盖已提交、符合类型和大小限制的文件。
export async function* repositoryIndexFiles(root: string, commit: string, signal: AbortSignal) {
  const result = await git(root, ["ls-tree", "-r", "--name-only", "-z", commit]);
  const eligible = result.stdout.split("\x00").filter((file) => permitted(file)
    && /\.(tsx?|jsx?|[cm]js|mdx?|txt|py|go|rs|java|cs|rb|vue|svelte|css|scss|html|sql)$/i.test(file)
    && !/(^|\/)(vendor|dist|build|coverage|fixtures|secrets?|credentials)(\/|[.-]|$)/i.test(file)
    && !/\.(min|bundle)\./i.test(file));
  for (const file of eligible.slice(0, 350)) {
    signal.throwIfAborted();
    const spec = commit + ":" + file;
    const size = await git(root, ["cat-file", "-s", spec], true);
    if (size.exitCode !== 0 || Number(size.stdout) > readLimit) continue;
    const blob = await git(root, ["cat-file", "blob", spec], true);
    if (blob.exitCode === 0 && !/[\x00\ufffd]/.test(blob.stdout) && blob.stdout.trim()) {
      yield { file, content: blob.stdout };
    }
  }
}

async function files(root: string) {
  const result = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return [...new Set(result.stdout.split("\x00").filter((file) => file && permitted(file)))];
}

// 创建文件用独占写入保护已有内容；修改文件先写临时文件，再用 rename 一次替换。
async function saveFile(root: string, relative: string, content: string, create: boolean) {
  const file = await filePath(root, relative);
  await mkdir(path.dirname(file), { recursive: true });
  if (create) {
    await writeFile(file, content, { encoding: "utf8", flag: "wx" }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "EEXIST") throw new Error("文件已经存在。请先读取，再使用 replace_text。");
      throw error;
    });
  } else {
    const temporary = path.join(path.dirname(file), ".agent-write-" + randomUUID());
    try {
      const mode = (await stat(file)).mode;
      await writeFile(temporary, content, { encoding: "utf8", mode, flag: "wx" });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return relative;
}

// 审查面板既要显示已跟踪文件的修改，也要显示新文件。普通 git diff 不包含未跟踪文件，所以分开收集。
export async function getPatch(workspace: Workspace) {
  const flags = ["--no-ext-diff", "--no-textconv", "--no-color"];
  const changed = await git(workspace.root, ["diff", ...flags, "--name-only", "-z", "HEAD", "--"]);
  const changedFiles = changed.stdout.split("\x00").filter(Boolean);
  const diff = await git(workspace.root, ["diff", ...flags, "HEAD", "--"]);
  const untracked = await git(workspace.root, ["ls-files", "-z", "--others", "--exclude-standard"]);
  const additions = untracked.stdout.split("\x00").filter((file) => file && permitted(file));
  const newPatches: string[] = [];
  for (const file of additions.slice(0, 25)) {
    const result = await git(workspace.root, ["diff", ...flags, "--no-index", "--", "/dev/null", file], true);
    if (result.exitCode <= 1) newPatches.push(result.stdout);
  }
  // 文件列表包含全部选中的改动路径；预览正文最多收录 25 个未跟踪文件，合并后最多保留 100,000 个字符。
  return { patch: [diff.stdout, ...newPatches].join("").slice(0, 100_000), files: [...changedFiles, ...additions] };
}

const readSectionSchema = z.strictObject({
  path: z.string().max(400),
  start: z.number().int().min(1).default(1),
  lines: z.number().int().min(1).max(150).default(100),
});

// 外部参数的起始行从 1 开始；读取后补回原文件行号，便于引用和继续读取。
async function readSection(root: string, section: z.output<typeof readSectionSchema>, limit: number) {
  const { path, start, lines } = section;
  const content = await textFile(root, path);
  const excerpt = content.split(/\r?\n/).slice(start - 1, start + lines - 1)
    .map((line, index) => (start + index) + " | " + line).join("\n");
  const notice = "\n…输出已截断，请指定更小的行范围。";
  return excerpt.length > limit ? excerpt.slice(0, limit - notice.length) + notice : excerpt;
}

// 每个工具的参数都在这里声明。model.ts 把这些规则发给模型，useTool 在执行前按同一规则检查参数。
export const toolSchemas = {
  list_files: z.strictObject({ prefix: z.string().max(200).default("") }),
  search_files: z.strictObject({ query: z.string().min(1).max(160), prefix: z.string().max(200).default("") }),
  read_file: readSectionSchema,
  read_files: z.strictObject({ files: z.array(readSectionSchema).min(1).max(8) }),
  replace_text: z.strictObject({ path: z.string().max(400), before: z.string().min(1).max(25_000), after: z.string().max(25_000) }),
  create_file: z.strictObject({ path: z.string().max(400), content: z.string().max(25_000) }),
  run_tests: z.strictObject({}),
};

export type ToolName = keyof typeof toolSchemas;

export const toolDescriptions: Record<ToolName, string> = {
  list_files: "List project files under an optional path prefix.",
  search_files: "Search paths and file contents for a literal substring, case-insensitive. Returns matching paths and lines. An optional path prefix narrows the search.",
  read_file: "Read a UTF-8 text file with line numbers.",
  read_files: "Read selected line ranges from up to eight UTF-8 files in one call. Use this for independent reads. Specify only the lines relevant to the task.",
  replace_text: "Replace one unique exact text match in an existing file.",
  create_file: "Create a UTF-8 text file. Fails when the path already exists.",
  run_tests: "Run the test command configured by the workspace owner.",
};

// 内置工具的执行入口。先检查取消信号，再按工具名调用相应的文件或测试操作。
export async function useTool(workspace: Workspace, tool: ToolName, input: unknown, signal: AbortSignal): Promise<{ text: string; ok: boolean }> {
  signal.throwIfAborted();
  const root = workspace.root;
  switch (tool) {
    case "list_files": {
      const { prefix } = toolSchemas[tool].parse(input);
      const matched = (await files(root)).filter((file) => file.startsWith(prefix));
      return { text: matched.slice(0, 180).join("\n") || "没有匹配的文件。", ok: true };
    }
    case "search_files": {
      const { query, prefix } = toolSchemas[tool].parse(input);
      const needle = query.toLowerCase();
      const candidates = (await files(root)).filter((file) => file.startsWith(prefix));
      const pathHits = candidates.filter((name) => name.toLowerCase().includes(needle)).slice(0, 12);
      const hits: string[] = [];
      // 分批并行读文件，控制同时打开的文件数量；命中结果足够时提前结束。
      const visible = candidates.slice(0, 3000);
      for (let offset = 0; offset < visible.length && hits.length < 35; offset += 16) {
        signal.throwIfAborted();
        const matches = await Promise.all(visible.slice(offset, offset + 16).map(async (name) => {
          const content = await textFile(root, name).catch(() => "");
          return content.split(/\r?\n/).flatMap((line, index) =>
            line.toLowerCase().includes(needle) ? [name + ":" + (index + 1) + ": " + line.slice(0, 250)] : [],
          ).slice(0, 35);
        }));
        for (const match of matches) {
          hits.push(...match.slice(0, 35 - hits.length));
        }
      }
      signal.throwIfAborted();
      const results = [...pathHits.map((name) => "路径匹配：" + name), ...hits];
      if (hits.length === 35 || candidates.length > visible.length) results.push("结果达到上限，可按路径前缀缩小搜索范围。");
      return { text: results.join("\n") || "没有找到匹配内容。", ok: true };
    }
    case "read_file": {
      const section = toolSchemas[tool].parse(input);
      return { text: await readSection(root, section, 12_000), ok: true };
    }
    case "read_files": {
      const { files } = toolSchemas[tool].parse(input);
      const limit = Math.floor(11_500 / files.length);
      const results = await Promise.allSettled(files.map((file) => readSection(root, file, limit - file.path.length - 4)));
      signal.throwIfAborted();
      return {
        text: results.map((result, index) => files[index].path + "\n" + (result.status === "fulfilled" ? result.value :
          result.reason instanceof Error ? result.reason.message : "读取失败。")).join("\n\n"),
        ok: results.every((result) => result.status === "fulfilled"),
      };
    }
    case "replace_text": {
      const { path, before, after } = toolSchemas[tool].parse(input);
      const previous = await textFile(root, path);
      const matches = previous.split(before);
      // before 在文件里必须恰好出现一次，避免同一段文字出现在多处时改错位置。
      if (matches.length !== 2) throw new Error("替换内容需要在文件中准确匹配一次。");
      await saveFile(root, path, matches.join(after), false);
      return { text: "已修改 " + path, ok: true };
    }
    case "create_file": {
      const { path, content } = toolSchemas[tool].parse(input);
      await saveFile(root, path, content, true);
      return { text: "已创建 " + path, ok: true };
    }
    case "run_tests": {
      toolSchemas[tool].parse(input);
      // 测试命令来自项目设置；返回结果包含退出码和末尾日志，下一轮模型可以据此修订。
      if (!workspace.tests) return { text: "此仓库尚未配置测试命令。", ok: false };
      const result = await command(root, workspace.tests, 60_000, signal);
      const output = [result.stdout, result.stderr].filter(Boolean).join("\n");
      const summary = result.timedOut ? "测试命令超时" : "退出码 " + result.exitCode;
      return { text: summary + "\n" + output.slice(-13_000), ok: result.exitCode === 0 && !result.timedOut };
    }
  }
}
