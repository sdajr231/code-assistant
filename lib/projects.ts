import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { dataRoot, parseTestCommand, type RepositorySettings } from "./settings";
import type { Project } from "./types";
// 项目记录保存在本机数据目录中，每个项目用 UUID 命名一个 JSON 文件。
import { isGitRepository } from "./workspace";

const projectsRoot = path.join(dataRoot, "projects");
const validId = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const projectInput = z.object({
  name: z.string().trim().max(80).default(""),
  folderPath: z.string().trim().min(1).max(2000),
  testCommand: z.string().trim().max(8000).default(""),
});

export class ProjectInputError extends Error {}

// 创建会话时从项目记录提取路径、类型和测试命令，交给工作区模块使用。
export function projectRepository(project: Project): RepositorySettings {
  return { repositoryPath: project.folderPath, testCommand: project.testCommand, kind: project.kind };
}

export async function getProject(id: string): Promise<Project | null> {
  if (!validId.test(id)) return null;
  const text = await readFile(path.join(projectsRoot, id + ".json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return text ? JSON.parse(text) as Project : null;
}

export async function listProjects() {
  const files = await readdir(projectsRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const projects = await Promise.all(files.filter((file) => file.endsWith(".json")).map((file) => getProject(file.slice(0, -5))));
  return projects.flatMap((project) => project ? [project] : []).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

// 先把用户填写的路径解析为实际目录，验证测试命令，再决定后续使用 Git worktree 还是普通文件夹副本。
export async function createProject(input: unknown): Promise<Project> {
  const parsed = projectInput.safeParse(input);
  if (!parsed.success) throw new ProjectInputError("请填写本机文件夹路径，项目名称最多 80 字。");
  const requestedFolder = parsed.data.folderPath.replace(/^"(.*)"$/, "$1");
  if (!path.isAbsolute(requestedFolder)) throw new ProjectInputError("请输入本机文件夹的完整路径。");
  const folderPath = await realpath(requestedFolder).catch(() => null);
  if (!folderPath || !await stat(folderPath).then((entry) => entry.isDirectory()).catch(() => false)) {
    throw new ProjectInputError("找不到该文件夹，或当前服务没有读取权限。");
  }
  try {
    parseTestCommand(parsed.data.testCommand);
  } catch (error) {
    throw new ProjectInputError((error as Error).message);
  }
  const project: Project = {
    id: randomUUID(),
    name: parsed.data.name || path.basename(folderPath) || folderPath,
    folderPath,
    kind: await isGitRepository(folderPath) ? "git" : "folder",
    testCommand: parsed.data.testCommand,
    createdAt: new Date().toISOString(),
  };
  await mkdir(projectsRoot, { recursive: true });
  const temporary = path.join(projectsRoot, project.id + ".tmp");
  try {
    // 先写临时文件再改名，让项目列表只读到写完整的 JSON。
    await writeFile(temporary, JSON.stringify(project), { encoding: "utf8", flag: "wx" });
    await rename(temporary, path.join(projectsRoot, project.id + ".json"));
  } finally {
    await rm(temporary, { force: true });
  }
  return project;
}
