/*
 * 【文件导读】后端唯一的 HTTP 接口文件，前端所有请求都打到这里。
 * Next.js 的"catch-all 路由"：文件夹名 [[...parts]] 表示 /api/agent 下的任意路径都由本文件处理，
 * 路径段放进 parts 数组。例如 POST /api/agent = 新建会话；POST /api/agent/某ID = 继续聊天；
 * GET /api/agent/某ID/stream = SSE 事件流。
 *
 * 安全模型：这是跑在用户本机上的服务，只接受本机请求（Host 检查），
 * 写操作还要求 Origin 与 Host 一致（防止其他网页跨站伪造请求）。
 *
 * SSE（Server-Sent Events）：服务器向浏览器单向推送的长连接。每条事件带递增 id，
 * 浏览器断线重连时带上 Last-Event-ID，服务器从该序号之后补发，消息不丢不重。
 */
import { z } from "zod"; // 校验库
import { requestLanguage, translate } from "@/lib/i18n"; // 从请求取语言、翻译
import { openMcpTools } from "@/lib/mcp"; // 连接MCP（检查连接用）
import { createSession, decideInstallation, deleteSession, getSession, listSessions, startTurn, summarizeEvaluations } from "@/lib/sessions"; // 会话管理各函数
import { createProject, getProject, listProjects, projectRepository, ProjectInputError } from "@/lib/projects"; // 项目管理
import { parseMcpServer, readSettings, readSettingsView, saveSettings, settingsSummary, SettingsInputError } from "@/lib/settings"; // 设置读写
import { buildRepositoryIndex, indexStatus, RepositoryIndexError } from "@/lib/rag"; // 索引建/查
import { importPersonalSkill, SkillInputError } from "@/lib/skills"; // 导入Skill
import { describeTaskReview, pendingTaskReview } from "@/lib/task-review"; // 方案文本化、待处理卡片
import type { AgentEvent } from "@/lib/types"; // 事件类型

export const runtime = "nodejs"; // 本路由跑在Node运行时（要用fs/子进程）
export const dynamic = "force-dynamic"; // 强制每次请求动态处理，不缓存

// 同一文件处理 /api/agent 下的多个路径。例如 /api/agent/abc/stream 的 parts 是 ["abc", "stream"]。
type Params = { params: Promise<{ parts?: string[] }> }; // Next.js传入的路径参数（Promise）
// 请求体的校验规则：任务文本 1~12000 字；mode 是任务模式（auto 自动/review 先理清需求/direct 直接执行）。
const message = z.object({ prompt: z.string().trim().min(1).max(12_000), mode: z.enum(["auto", "review", "direct"]).optional() }); // 继续聊天的请求体
const newTask = message.extend({ workspace: z.enum(["demo", "repository"]), projectId: z.uuid().optional() }); // 新建会话：再加工作区和项目ID
const installationDecision = z.strictObject({ approve: z.boolean() }); // 安装决定：批准/取消
const planApproval = z.strictObject({ planId: z.number().int().positive() }); // 方案批准：方案事件ID
const evaluationQuery = z.object({
  projectId: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(100),
});

// Host 头必须是 localhost/127.0.0.1：服务只为本机页面服务，局域网/公网请求一律拒绝。
function local(request: Request) { // 检查是否本机请求
  return /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(request.headers.get("host") ?? ""); // Host须是localhost或127.0.0.1（可带端口）
}

// 写操作会检查本机 Host 和浏览器的 Origin，确保请求来自同一来源的本机页面。
function localMutation(request: Request) { // 检查写操作来源（防跨站伪造）
  const host = request.headers.get("host"); // 取Host
  const origin = request.headers.get("origin"); // 取Origin
  return local(request) && (origin === "http://" + host || origin === "https://" + host); // 本机且Origin与Host一致
}

// 索引接口按 projectId 找到仓库路径，再合并已保存的向量和数据库设置。
async function indexSettings(request: Request) { // 组装索引所需配置
  const projectId = new URL(request.url).searchParams.get("projectId"); // 从查询参数取项目ID
  const project = projectId ? await getProject(projectId) : null; // 查项目
  if (project?.kind !== "git") throw new RepositoryIndexError("请选择一个关联了 Git 仓库的项目。"); // 非Git项目→报错
  const settings = await readSettings(); // 读设置
  return { ...settings, repositoryPath: project.folderPath }; // 用项目路径覆盖仓库路径
}

function json(content: unknown, status = 200) { // 返回JSON响应
  return Response.json(content, { status, headers: { "Cache-Control": "no-store" } }); // 禁缓存
}

function problem(text: string, status: number) { // 返回错误响应
  return json({ error: text }, status); // 包成{error}
}

// ★ SSE 事件流的实现。ReadableStream 是"可以持续往外吐数据的响应体"。
// 两条数据来源共用 push：先订阅 emitter 的实时事件，再补发磁盘历史；
// push 按 id 去重（<= lastId 的跳过），所以重叠部分不会发两次。
function stream(request: Request, session: NonNullable<Awaited<ReturnType<typeof getSession>>>) { // 入参：请求、会话
  const url = new URL(request.url); // 解析URL
  let lastId = Math.max(0, Number(url.searchParams.get("after")) || 0, Number(request.headers.get("last-event-id")) || 0); // 已收最大序号：取after参数和Last-Event-ID头的较大值
  const encoder = new TextEncoder(); // 文本→字节编码器
  let cleanup = () => {}; // 清理函数（下面赋值）
  const body = new ReadableStream<Uint8Array>({ // 创建可读流作为响应体
    start(controller) { // 流启动时调用
      let closed = false; // 是否已关闭
      const push = (event: AgentEvent) => { // 推送一条事件
        if (closed || event.id <= lastId) return; // 已关闭或序号不新→跳过（去重）
        lastId = event.id; // 更新已发序号
        controller.enqueue(encoder.encode("id: " + event.id + "\ndata: " + JSON.stringify(event) + "\n\n")); // 按SSE格式写入：id行+data行+空行
      };
      const heartbeat = setInterval(() => { // 每15秒心跳
        // 空闲时也发心跳。以冒号开头的 SSE 行是注释，浏览器不会把它当作聊天事件。
        if (!closed) controller.enqueue(encoder.encode(": keep-alive\n\n")); // 发注释行保活
      }, 15_000);
      cleanup = () => { // 清理：停心跳、退订、移监听
        if (closed) return; // 已清理→跳过
        closed = true; // 标记关闭
        clearInterval(heartbeat); // 停心跳
        session.emitter.off("event", push); // 退订实时事件
        session.emitter.off("deleted", onDeleted); // 退订删除事件
        request.signal.removeEventListener("abort", onAbort); // 移除断开监听
      };
      function onAbort() { // 客户端断开
        cleanup(); // 清理
        controller.close(); // 关流
      }
      function onDeleted() { // 会话被删除
        controller.enqueue(encoder.encode("event: deleted\ndata: {}\n\n")); // 发deleted事件通知前端
        onAbort(); // 然后关闭
      }
      // 先订阅实时事件，再补发历史。两条路径共用 push，旧序号会被跳过。
      session.emitter.on("event", push); // 订阅实时事件
      session.emitter.once("deleted", onDeleted); // 订阅一次删除事件
      for (const event of session.events) push(event); // 补发磁盘历史
      if (request.signal.aborted) onAbort(); // 已断开→立即关
      else request.signal.addEventListener("abort", onAbort, { once: true }); // 否则监听断开（一次）
    },
    cancel() { // 流被取消时
      cleanup(); // 清理
    },
  });
  return new Response(body, { // 返回SSE响应
    headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" }, // SSE类型+禁缓存+禁代理缓冲
  });
}

// GET 用来读取工作台、会话快照或事件流；客户端用快照还原界面，再订阅后续变化。
export async function GET(request: Request, { params }: Params) { // GET入口
  if (!local(request)) return problem("请从本机访问。", 403); // 非本机→403
  const parts = (await params).parts ?? []; // 取路径段
  if (parts.length === 0) { // 根路径：工作台初始化数据
    return json({
      sessions: await listSessions(), // 会话列表
      projects: await listProjects(), // 项目列表
      settings: settingsSummary(await readSettings()), // 设置摘要
    });
  }
  if (parts.length === 1 && parts[0] === "settings") { // 读设置视图
    try {
      return json(await readSettingsView()); // 脱敏视图
    } catch {
      return problem("无法读取本机设置。请检查设置文件及其权限。", 500); // 失败→500
    }
  }
  if (parts.length === 1 && parts[0] === "evaluations") {
    const query = evaluationQuery.safeParse(Object.fromEntries(new URL(request.url).searchParams));
    if (!query.success) return problem("评估查询参数无效。", 400);
    return json(await summarizeEvaluations(query.data.limit, query.data.projectId));
  }
  if (parts.length === 1 && parts[0] === "index") { // 查索引状态
    try {
      return json({ index: await indexStatus(await indexSettings(request)) }); // 组装配置后查
    } catch (error) {
      if (error instanceof RepositoryIndexError) return problem(error.message, 400); // 配置错→400
      return problem("无法读取索引。请检查本机 Git 仓库和 PostgreSQL 连接。", 503); // 其他→503
    }
  }
  const session = await getSession(parts[0]); // 其余路径首段是会话ID
  if (!session) return problem("找不到该会话。", 404); // 不存在→404
  if (parts.length === 1) return json({ session: session.info, events: session.events }); // 单段：会话快照
  if (parts.length === 2 && parts[1] === "stream") return stream(request, session); // /stream：SSE流
  return problem("找不到该接口。", 404); // 兜底404
}

// POST 接受用户操作并转给相应模块。读聊天主流程可直接看下面创建会话和调用 startTurn 的分支。
export async function POST(request: Request, { params }: Params) { // POST入口
  if (!localMutation(request)) { // 写操作来源检查
    return problem("请通过本机网页提交任务。", 403); // 不合法→403
  }
  const parts = (await params).parts ?? []; // 取路径段
  // 带请求体时试连这份草稿配置；不带时检查已保存的全部服务。
  if (parts.length === 1 && parts[0] === "mcp") { // 检查MCP连接
    if (request.body && !request.headers.get("content-type")?.startsWith("application/json")) return problem("请求需要使用 JSON。", 415); // 有体但非JSON→415
    try {
      const mcpServers = request.body ? [parseMcpServer(await request.json().catch(() => null))] : (await readSettings()).mcpServers; // 有体→解析草稿；无体→读已保存
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]); // 合并请求取消与15秒超时
      const mcp = await openMcpTools(mcpServers, signal, true); // 检查模式连接
      try {
        return json({ servers: mcp.checks }); // 返回各服务检查结果
      } finally {
        await mcp.close(); // 无论成败关闭连接
      }
    } catch (error) {
      if (error instanceof SettingsInputError) return problem(error.message, 400); // 配置错→400
      return problem("无法检查 MCP 服务，请稍后重试。", 500); // 其他→500
    }
  }
  if (parts.length === 1 && parts[0] === "index") { // 建索引
    try {
      const settings = await indexSettings(request); // 组装配置
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(240_000)]); // 合并取消与4分钟超时
      return json({ index: await buildRepositoryIndex(settings, signal) }); // 建索引并返回元数据
    } catch (error) {
      if (request.signal.aborted || (error instanceof Error && error.name === "TimeoutError")) { // 取消或超时
        return problem("索引已中断或超时。", 408); // →408
      }
      if (error instanceof RepositoryIndexError) return problem(error.message, 400); // 配置错→400
      return problem("索引失败。请检查仓库和连接设置。", 500); // 其他→500
    }
  }
  // 取消只触发会话的 AbortController；最终状态由 sessions.ts 写入事件流。
  if (parts.length === 2 && parts[1] === "cancel") { // 取消运行
    const session = await getSession(parts[0]); // 取会话
    if (!session) return problem("找不到该会话。", 404); // 不存在→404
    session.controller?.abort(new Error("用户停止了运行。")); // 触发取消信号
    return json({ ok: true }); // 立即返回（终态走SSE）
  }
  if (!request.headers.get("content-type")?.startsWith("application/json")) return problem("请求需要使用 JSON。", 415); // 以下分支都要JSON体
  const raw = await request.json().catch(() => null); // 解析请求体（失败置null）
  if (parts.length === 3 && parts[1] === "install") { // 安装决定：/ID/install/requestId
    const parsed = installationDecision.safeParse(raw); // 校验决定
    if (!parsed.success || !z.uuid().safeParse(parts[2]).success) return problem("安装请求格式不正确。", 400); // 决定或ID格式错→400
    const session = await getSession(parts[0]); // 取会话
    if (!session) return problem("找不到该会话。", 404); // 不存在→404
    try {
      const outcome = await decideInstallation(session, parts[2], parsed.data.approve); // 处理安装决定
      if (outcome === "missing") return problem("找不到该安装请求。", 404); // 请求不存在→404
      if (outcome === "conflict") return problem("对话仍在运行，或该安装请求已处理。", 409); // 冲突→409
      return json({ session: session.info, events: session.events }, 202); // 已接受→202
    } catch {
      return problem("无法处理安装请求，请检查本机数据目录。", 500); // 异常→500
    }
  }
  if (parts.length === 1 && parts[0] === "skills") { // 导入Skill
    try {
      return json({ skill: await importPersonalSkill(raw?.document) }, 201); // 导入并返回元数据
    } catch (error) {
      if (error instanceof SkillInputError) return problem(error.message, 400); // 输入错→400
      return problem("无法导入 Skill。请检查个人 Skills 目录的写入权限。", 500); // 其他→500
    }
  }
  if (parts.length === 1 && parts[0] === "projects") { // 创建项目
    try {
      return json({ project: await createProject(raw) }, 201); // 创建并返回
    } catch (error) {
      if (error instanceof ProjectInputError) return problem(error.message, 400); // 输入错→400
      return problem("无法保存项目，请检查本机数据目录和 Git 配置。", 500); // 其他→500
    }
  }
  if (parts.length === 1 && parts[0] === "settings") { // 保存设置
    try {
      return json(await saveSettings(raw)); // 保存并返回视图
    } catch (error) {
      if (error instanceof SettingsInputError) return problem(error.message, 400); // 输入错→400
      return problem("无法保存到本机。请检查项目数据目录的写入权限。", 500); // 其他→500
    }
  }
  // 新建会话分支：校验输入 → 找项目 → 检查模型配置 → createSession 建档 → startTurn 后台开跑。
  // 返回 201 和当前已有事件；之后的进展靠 SSE 推送，HTTP 不会等任务跑完。
  if (parts.length === 0) { // 根路径：新建会话
    const parsed = newTask.safeParse(raw); // 校验请求体
    if (!parsed.success) return problem("请输入 1 到 12,000 字的任务。", 400); // 格式错→400
    const project = parsed.data.projectId ? await getProject(parsed.data.projectId) : null; // 查项目
    if (parsed.data.projectId && !project) return problem("找不到该项目。", 404); // 填了ID但查不到→404
    const workspace = project ? "repository" : parsed.data.workspace; // 有项目→repository；否则用请求的工作区
    const settings = workspace === "repository" ? await readSettings() : undefined; // repository才读设置
    if (settings && !settings.model) return problem("请先在网页设置中填写模型名称和 API 地址。", 400); // 没配模型→400
    const repository = project ? projectRepository(project) : // 有项目→取项目仓库设置
      workspace === "repository" ? { repositoryPath: "", testCommand: "" } : undefined; // 无项目的repository→空设置；demo→undefined
    const session = await createSession(workspace, parsed.data.prompt, repository, project ?? undefined); // 建档
    await startTurn(session, parsed.data.prompt, settings, requestLanguage(request), parsed.data.mode); // 后台开跑
    return json({ session: session.info, events: session.events }, 201); // 返回会话+已有事件
  }
  // 批准方案只接收方案编号；服务端从自己的事件记录取出内容，并检查这仍是当前待确认的方案。
  if (parts.length === 2 && parts[1] === "plan") { // 批准方案：/ID/plan
    const parsed = planApproval.safeParse(raw); // 校验方案ID
    if (!parsed.success) return problem("方案编号无效。", 400); // 格式错→400
    const session = await getSession(parts[0]); // 取会话
    if (!session || session.info.workspace !== "repository") return problem("找不到该会话。", 404); // 不存在或非repository→404
    const settings = await readSettings(); // 读设置
    if (!settings.model) return problem("请先在网页设置中填写模型名称和 API 地址。", 400); // 没配模型→400
    const pending = pendingTaskReview(session.events); // 找待处理卡片
    if (pending?.id !== parsed.data.planId || pending.review.kind !== "plan") return problem("这份方案已更新或已处理。", 409); // ID不符或非方案→409
    const language = requestLanguage(request); // 取语言
    const prompt = translate(language, "请执行我确认的方案。") + "\n\n" + describeTaskReview(pending.review, language); // 组装执行提示词
    if (!await startTurn(session, prompt, settings, language, "direct", pending.id)) return problem("这条会话仍在运行。", 409); // 开跑（direct模式+方案ID）；忙→409
    return json({ session: session.info, events: session.events }, 202); // 返回202
  }
  // 继续聊天分支：会话必须存在且空闲（startTurn 返回 false = 正在运行，回 409 冲突）。
  if (parts.length !== 1) return problem("找不到该接口。", 404); // 路径段数不对→404
  const session = await getSession(parts[0]); // 取会话
  if (!session) return problem("找不到该会话。", 404); // 不存在→404
  const parsed = message.safeParse(raw); // 校验消息
  if (!parsed.success) return problem("请输入 1 到 12,000 字的任务。", 400); // 格式错→400
  const settings = session.info.workspace === "repository" ? await readSettings() : undefined; // repository才读设置
  if (settings && !settings.model) return problem("请先在网页设置中填写模型名称和 API 地址。", 400); // 没配模型→400
  if (!await startTurn(session, parsed.data.prompt, settings, requestLanguage(request), parsed.data.mode)) return problem("这条会话仍在运行。", 409); // 开跑；忙→409
  return json({ session: session.info, events: session.events }, 202); // 返回202
}

// 删除入口只接受一个会话 ID。是否正在运行、记录要移到哪里，由 sessions.ts 判断。
export async function DELETE(request: Request, { params }: Params) { // DELETE入口
  if (!localMutation(request)) return problem("请通过本机网页删除对话。", 403); // 来源检查
  const parts = (await params).parts ?? []; // 取路径段
  if (parts.length !== 1) return problem("找不到该接口。", 404); // 须单段
  const session = await getSession(parts[0]); // 取会话
  if (!session) return problem("找不到该会话。", 404); // 不存在→404
  try {
    if (!await deleteSession(session)) return problem("对话正在运行或删除中，请稍后再试。", 409); // 删除失败（忙）→409
    return json({ ok: true }); // 成功
  } catch {
    return problem("无法删除对话，请检查本机数据目录的写入权限。", 500); // 异常→500
  }
}
