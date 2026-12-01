import { z } from "zod";
import { requestLanguage, translate } from "@/lib/i18n";
import { openMcpTools } from "@/lib/mcp";
import { createSession, decideInstallation, deleteSession, getSession, listSessions, startTurn } from "@/lib/sessions";
import { createProject, getProject, listProjects, projectRepository, ProjectInputError } from "@/lib/projects";
import { parseMcpServer, readSettings, readSettingsView, saveSettings, settingsSummary, SettingsInputError } from "@/lib/settings";
import { buildRepositoryIndex, indexStatus, RepositoryIndexError } from "@/lib/rag";
import { importPersonalSkill, SkillInputError } from "@/lib/skills";
import { describeTaskReview, pendingTaskReview } from "@/lib/task-review";
import type { AgentEvent } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// 同一文件处理 /api/agent 下的多个路径。例如 /api/agent/abc/stream 的 parts 是 ["abc", "stream"]。
type Params = { params: Promise<{ parts?: string[] }> };
const message = z.object({ prompt: z.string().trim().min(1).max(12_000), mode: z.enum(["auto", "review", "direct"]).optional() });
const newTask = message.extend({ workspace: z.enum(["demo", "repository"]), projectId: z.uuid().optional() });
const installationDecision = z.strictObject({ approve: z.boolean() });
const planApproval = z.strictObject({ planId: z.number().int().positive() });

function local(request: Request) {
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(request.headers.get("host") ?? "");
}

// 写操作会检查本机 Host 和浏览器的 Origin，确保请求来自同一来源的本机页面。
function localMutation(request: Request) {
  const host = request.headers.get("host");
  const origin = request.headers.get("origin");
  return local(request) && (origin === "http://" + host || origin === "https://" + host);
}

// 索引接口按 projectId 找到仓库路径，再合并已保存的向量和数据库设置。
async function indexSettings(request: Request) {
  const projectId = new URL(request.url).searchParams.get("projectId");
  const project = projectId ? await getProject(projectId) : null;
  if (project?.kind !== "git") throw new RepositoryIndexError("请选择一个关联了 Git 仓库的项目。");
  const settings = await readSettings();
  return { ...settings, repositoryPath: project.folderPath };
}

function json(content: unknown, status = 200) {
  return Response.json(content, { status, headers: { "Cache-Control": "no-store" } });
}

function problem(text: string, status: number) {
  return json({ error: text }, status);
}

// SSE 是服务器往浏览器推送事件的长连接。lastId 记录这个客户端已收到哪一条，供重连后补读。
function stream(request: Request, session: NonNullable<Awaited<ReturnType<typeof getSession>>>) {
  const url = new URL(request.url);
  let lastId = Math.max(0, Number(url.searchParams.get("after")) || 0, Number(request.headers.get("last-event-id")) || 0);
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const push = (event: AgentEvent) => {
        if (closed || event.id <= lastId) return;
        lastId = event.id;
        controller.enqueue(encoder.encode("id: " + event.id + "\ndata: " + JSON.stringify(event) + "\n\n"));
      };
      const heartbeat = setInterval(() => {
        // 空闲时也发心跳。以冒号开头的 SSE 行是注释，浏览器不会把它当作聊天事件。
        if (!closed) controller.enqueue(encoder.encode(": keep-alive\n\n"));
      }, 15_000);
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        session.emitter.off("event", push);
        session.emitter.off("deleted", onDeleted);
        request.signal.removeEventListener("abort", onAbort);
      };
      function onAbort() {
        cleanup();
        controller.close();
      }
      function onDeleted() {
        controller.enqueue(encoder.encode("event: deleted\ndata: {}\n\n"));
        onAbort();
      }
      // 先订阅实时事件，再补发历史。两条路径共用 push，旧序号会被跳过。
      session.emitter.on("event", push);
      session.emitter.once("deleted", onDeleted);
      for (const event of session.events) push(event);
      if (request.signal.aborted) onAbort();
      else request.signal.addEventListener("abort", onAbort, { once: true });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, {
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" },
  });
}

// GET 用来读取工作台、会话快照或事件流；客户端用快照还原界面，再订阅后续变化。
export async function GET(request: Request, { params }: Params) {
  if (!local(request)) return problem("请从本机访问。", 403);
  const parts = (await params).parts ?? [];
  if (parts.length === 0) {
    return json({
      sessions: await listSessions(),
      projects: await listProjects(),
      settings: settingsSummary(await readSettings()),
    });
  }
  if (parts.length === 1 && parts[0] === "settings") {
    try {
      return json(await readSettingsView());
    } catch {
      return problem("无法读取本机设置。请检查设置文件及其权限。", 500);
    }
  }
  if (parts.length === 1 && parts[0] === "index") {
    try {
      return json({ index: await indexStatus(await indexSettings(request)) });
    } catch (error) {
      if (error instanceof RepositoryIndexError) return problem(error.message, 400);
      return problem("无法读取索引。请检查本机 Git 仓库和 PostgreSQL 连接。", 503);
    }
  }
  const session = await getSession(parts[0]);
  if (!session) return problem("找不到该会话。", 404);
  if (parts.length === 1) return json({ session: session.info, events: session.events });
  if (parts.length === 2 && parts[1] === "stream") return stream(request, session);
  return problem("找不到该接口。", 404);
}

// POST 接受用户操作并转给相应模块。读聊天主流程可直接看下面创建会话和调用 startTurn 的分支。
export async function POST(request: Request, { params }: Params) {
  if (!localMutation(request)) {
    return problem("请通过本机网页提交任务。", 403);
  }
  const parts = (await params).parts ?? [];
  // 带请求体时试连这份草稿配置；不带时检查已保存的全部服务。
  if (parts.length === 1 && parts[0] === "mcp") {
    if (request.body && !request.headers.get("content-type")?.startsWith("application/json")) return problem("请求需要使用 JSON。", 415);
    try {
      const mcpServers = request.body ? [parseMcpServer(await request.json().catch(() => null))] : (await readSettings()).mcpServers;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
      const mcp = await openMcpTools(mcpServers, signal, true);
      try {
        return json({ servers: mcp.checks });
      } finally {
        await mcp.close();
      }
    } catch (error) {
      if (error instanceof SettingsInputError) return problem(error.message, 400);
      return problem("无法检查 MCP 服务，请稍后重试。", 500);
    }
  }
  if (parts.length === 1 && parts[0] === "index") {
    try {
      const settings = await indexSettings(request);
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(240_000)]);
      return json({ index: await buildRepositoryIndex(settings, signal) });
    } catch (error) {
      if (request.signal.aborted || (error instanceof Error && error.name === "TimeoutError")) {
        return problem("索引已中断或超时。", 408);
      }
      if (error instanceof RepositoryIndexError) return problem(error.message, 400);
      return problem("索引失败。请检查仓库和连接设置。", 500);
    }
  }
  // 取消只触发会话的 AbortController；最终状态由 sessions.ts 写入事件流。
  if (parts.length === 2 && parts[1] === "cancel") {
    const session = await getSession(parts[0]);
    if (!session) return problem("找不到该会话。", 404);
    session.controller?.abort(new Error("用户停止了运行。"));
    return json({ ok: true });
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) return problem("请求需要使用 JSON。", 415);
  const raw = await request.json().catch(() => null);
  if (parts.length === 3 && parts[1] === "install") {
    const parsed = installationDecision.safeParse(raw);
    if (!parsed.success || !z.uuid().safeParse(parts[2]).success) return problem("安装请求格式不正确。", 400);
    const session = await getSession(parts[0]);
    if (!session) return problem("找不到该会话。", 404);
    try {
      const outcome = await decideInstallation(session, parts[2], parsed.data.approve);
      if (outcome === "missing") return problem("找不到该安装请求。", 404);
      if (outcome === "conflict") return problem("对话仍在运行，或该安装请求已处理。", 409);
      return json({ session: session.info, events: session.events }, 202);
    } catch {
      return problem("无法处理安装请求，请检查本机数据目录。", 500);
    }
  }
  if (parts.length === 1 && parts[0] === "skills") {
    try {
      return json({ skill: await importPersonalSkill(raw?.document) }, 201);
    } catch (error) {
      if (error instanceof SkillInputError) return problem(error.message, 400);
      return problem("无法导入 Skill。请检查个人 Skills 目录的写入权限。", 500);
    }
  }
  if (parts.length === 1 && parts[0] === "projects") {
    try {
      return json({ project: await createProject(raw) }, 201);
    } catch (error) {
      if (error instanceof ProjectInputError) return problem(error.message, 400);
      return problem("无法保存项目，请检查本机数据目录和 Git 配置。", 500);
    }
  }
  if (parts.length === 1 && parts[0] === "settings") {
    try {
      return json(await saveSettings(raw));
    } catch (error) {
      if (error instanceof SettingsInputError) return problem(error.message, 400);
      return problem("无法保存到本机。请检查项目数据目录的写入权限。", 500);
    }
  }
  if (parts.length === 0) {
    const parsed = newTask.safeParse(raw);
    if (!parsed.success) return problem("请输入 1 到 12,000 字的任务。", 400);
    const project = parsed.data.projectId ? await getProject(parsed.data.projectId) : null;
    if (parsed.data.projectId && !project) return problem("找不到该项目。", 404);
    const workspace = project ? "repository" : parsed.data.workspace;
    const settings = workspace === "repository" ? await readSettings() : undefined;
    if (settings && !settings.model) return problem("请先在网页设置中填写模型名称和 API 地址。", 400);
    const repository = project ? projectRepository(project) :
      workspace === "repository" ? { repositoryPath: "", testCommand: "" } : undefined;
    const session = await createSession(workspace, parsed.data.prompt, repository, project ?? undefined);
    await startTurn(session, parsed.data.prompt, settings, requestLanguage(request), parsed.data.mode);
    return json({ session: session.info, events: session.events }, 201);
  }
  // 批准方案只接收方案编号；服务端从自己的事件记录取出内容，并检查这仍是当前待确认的方案。
  if (parts.length === 2 && parts[1] === "plan") {
    const parsed = planApproval.safeParse(raw);
    if (!parsed.success) return problem("方案编号无效。", 400);
    const session = await getSession(parts[0]);
    if (!session || session.info.workspace !== "repository") return problem("找不到该会话。", 404);
    const settings = await readSettings();
    if (!settings.model) return problem("请先在网页设置中填写模型名称和 API 地址。", 400);
    const pending = pendingTaskReview(session.events);
    if (pending?.id !== parsed.data.planId || pending.review.kind !== "plan") return problem("这份方案已更新或已处理。", 409);
    const language = requestLanguage(request);
    const prompt = translate(language, "请执行我确认的方案。") + "\n\n" + describeTaskReview(pending.review, language);
    if (!await startTurn(session, prompt, settings, language, "direct", pending.id)) return problem("这条会话仍在运行。", 409);
    return json({ session: session.info, events: session.events }, 202);
  }
  if (parts.length !== 1) return problem("找不到该接口。", 404);
  const session = await getSession(parts[0]);
  if (!session) return problem("找不到该会话。", 404);
  const parsed = message.safeParse(raw);
  if (!parsed.success) return problem("请输入 1 到 12,000 字的任务。", 400);
  const settings = session.info.workspace === "repository" ? await readSettings() : undefined;
  if (settings && !settings.model) return problem("请先在网页设置中填写模型名称和 API 地址。", 400);
  if (!await startTurn(session, parsed.data.prompt, settings, requestLanguage(request), parsed.data.mode)) return problem("这条会话仍在运行。", 409);
  return json({ session: session.info, events: session.events }, 202);
}

// 删除入口只接受一个会话 ID。是否正在运行、记录要移到哪里，由 sessions.ts 判断。
export async function DELETE(request: Request, { params }: Params) {
  if (!localMutation(request)) return problem("请通过本机网页删除对话。", 403);
  const parts = (await params).parts ?? [];
  if (parts.length !== 1) return problem("找不到该接口。", 404);
  const session = await getSession(parts[0]);
  if (!session) return problem("找不到该会话。", 404);
  try {
    if (!await deleteSession(session)) return problem("对话正在运行或删除中，请稍后再试。", 409);
    return json({ ok: true });
  } catch {
    return problem("无法删除对话，请检查本机数据目录的写入权限。", 500);
  }
}
