/*
 * 【文件导读】右侧"执行过程"面板：把一轮任务里助手做的每件事按时间线列出来——
 * 第几次问模型、调了什么工具、结果成败、等待什么确认。用户不用盯着聊天猜，
 * 偏离目标时能立刻发现并点"停止并调整"。
 * 数据全部来自事件列表：按用户消息切分轮次，tool-start/tool-end 按 callId 配对。
 */
"use client"; // 浏览器端组件

import { Activity, Check, CircleAlert, CircleHelp, GitCompareArrows, LoaderCircle, Square } from "lucide-react"; // 图标库
import { useEffect, useRef, useState } from "react"; // React 钩子
import { useLanguage } from "./language"; // 语言与翻译
import { runStatusLabels, translateToolOutput } from "@/lib/i18n"; // 状态文案、工具输出翻译
import type { AgentEvent, TeamFailure, TeamRole } from "@/lib/types"; // 事件类型

type RequestEvent = Extract<AgentEvent, { type: "user" }>; // 从联合类型里提取"用户消息"事件
type ToolEnd = Extract<AgentEvent, { type: "tool-end" }>; // 提取"工具结束"事件
type Turn = { request: RequestEvent; events: AgentEvent[] }; // 一轮：用户请求 + 该轮所有事件

const roleLabels: Record<TeamRole, string> = {
  requirements: "需求评审 Agent", verification: "验收规划 Agent", reviewer: "结果复核 Agent",
};
const reviewFailures: Record<TeamFailure, string> = {
  context: "上下文预算不足", timeout: "评审超时", interrupted: "评审已中断", invalid: "评审结果格式无效", provider: "模型服务异常",
};
const testLabels = { "not-run": "未运行", passed: "通过", failed: "失败", stale: "改动后尚未重测" };
const criterionLabels = { met: "已满足", unmet: "未满足", unverified: "未验证" };
const failureLabels = {
  invalid: "参数无效", denied: "权限不足", timeout: "调用超时", transient: "临时故障", cancelled: "已停止",
  busy: "服务繁忙", "circuit-open": "服务暂时熔断", failed: "失败", unknown: "结果未知",
};

// 按用户消息切分轮次。一轮可以包含多次模型请求和工具调用；逐字输出留给聊天区显示。
function splitTurns(events: AgentEvent[]) { // 入参：全部事件
  const turns: Turn[] = []; // 轮次数组
  for (const event of events) { // 遍历事件
    if (event.type === "user") turns.push({ request: event, events: [] }); // 遇到用户消息→开新一轮
    else if (event.type !== "assistant-delta") turns.at(-1)?.events.push(event); // 非流式片段→归入当前轮（at(-1)取最后一轮）
  }
  return turns; // 返回切分结果
}

// 轮次下拉和目标摘要用单行预览；连续空白压成一个空格，超长截断。
function preview(text: string, limit: number) { // 入参：原文、长度上限
  const line = text.replace(/\s+/g, " ").trim(); // 连续空白压成单空格并去首尾
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line; // 超长截断加省略号
}

// 时间线和聊天区使用同一份事件列表。切换轮次只改变这里的查看范围，无需重新向模型提问。
export function ExecutionPanel({ events, onStopAndAdjust, onViewDiff }: { // 入参：事件、停止回调、看diff回调
  events: AgentEvent[]; onStopAndAdjust: () => void; onViewDiff: () => void;
}) {
  const { language, t } = useLanguage(); // 语言+翻译
  const [selected, setSelected] = useState<number>(); // 选中的轮次ID（undefined=看最新）
  const stepList = useRef<HTMLOListElement>(null); // 时间线DOM引用
  const followLatest = useRef(true); // 是否自动跟随最新（用户上滚时置false）
  const turns = splitTurns(events); // 切分轮次
  const latest = turns.at(-1); // 最新一轮
  const turn = turns.find(({ request }) => request.id === selected) ?? latest; // 当前查看的轮次（选中或最新）
  const turnId = turn?.request.id; // 当前轮ID
  const lastStepId = turn?.events.at(-1)?.id; // 当前轮最后一步ID（用于触发滚动）
  // 只有在跟随最新进度时才滚到底部，用户向上查旧结果时保留滚动位置。
  useEffect(() => { // 滚动副作用
    if (stepList.current && selected === undefined && followLatest.current) { // 看最新且跟随中
      stepList.current.scrollTop = stepList.current.scrollHeight; // 滚到底
    }
  }, [selected, turnId, lastStepId]); // 依赖：选中轮/轮ID/最后步ID变化时执行

  if (!turn) return <div className="inspector-empty"> {/* 无轮次→空状态 */}
    <div className="empty-icon"><Activity size={21} /></div> {/* 空状态图标 */}
    <p>{t("还没有执行记录")}</p> {/* 主提示 */}
    <span>{t("发送任务后，这里会显示助手的操作和结果。")}</span> {/* 副提示 */}
  </div>;

  // 本轮状态取最后一条 status 事件；还没有状态时按运行中显示。
  const lastStatus = turn.events.findLast((event) => event.type === "status"); // 最后一条状态事件
  const status = lastStatus?.status ?? "running"; // 状态值，缺省running
  const running = status === "running"; // 是否运行中
  const lastDiff = turn.events.findLast((event) => event.type === "diff"); // 最后一条diff事件
  const requests = new Map(turn.events.flatMap((event) => event.type === "install-request" ? [[event.requestId, event.installation] as const] : [])); // 安装提案：requestId→方案
  // 工具开始和结束是独立事件。按 callId 关联后，才能在同一行展示工具名称、执行状态和真实输出。
  const results = new Map<string, ToolEnd>(turn.events.flatMap((event) => event.type === "tool-end" ? [[event.callId, event] as const] : [])); // 工具结果：callId→结束事件
  const failedTools = [...results.values()].filter(({ ok }) => !ok).length; // 失败工具数
  const team = new Map(turn.events.flatMap((event) => event.type === "agent-team" ? [[event.role, event] as const] : []));
  // 如果本轮由“按方案执行”启动，按事件 ID 找出用户当时确认的那份目标与验收条件。
  const approved = events.find((event) => event.id === turn.request.approvedPlanId && event.type === "task-review"); // 按批准ID找方案事件
  const plan = approved?.type === "task-review" && approved.review.kind === "plan" ? approved.review : undefined; // 是方案卡才取内容

  return <div className="execution-panel"> {/* 面板根容器 */}
    <div className="execution-overview"> {/* 顶部概览区 */}
      {turns.length > 1 ? <label className="execution-picker"> {/* 多轮时显示轮次下拉 */}
        <span>{t("对话轮次")}</span> {/* 下拉标签 */}
        <select value={selected ?? ""} onChange={(event) => { // 切换轮次
          followLatest.current = true; // 恢复跟随
          setSelected(event.target.value ? Number(event.target.value) : undefined); // 空值=最新，否则转数字ID
          if (stepList.current) stepList.current.scrollTop = 0; // 切轮后滚到顶
        }}>
          <option value="">{t("最新一轮")}</option> {/* 默认选项：最新 */}
          {turns.slice(0, -1).map(({ request }, index) => <option key={request.id} value={request.id}> {/* 历史各轮（去掉最新） */}
            {t("第 ${round} 轮 · ${request}", { round: index + 1, request: preview(request.text, 38) })} {/* 轮次号+请求预览 */}
          </option>)}
        </select>
      </label> : null}
      <h3>{t(plan ? "已确认的目标" : "本轮请求")}</h3> {/* 标题：有方案显示"已确认的目标" */}
      <details className="execution-goal"> {/* 可折叠的目标详情 */}
        <summary>{preview(plan?.goal ?? turn.request.text, 130)}</summary> {/* 折叠态：目标或请求预览 */}
        {plan ? <><ol>{plan.steps.map((step, index) => <li key={index}>{step}</li>)}</ol> {/* 有方案：步骤列表 */}
          {plan.assumptions.length ? <><h4>{t("暂定假设")}</h4><ul>{plan.assumptions.map((item, index) => <li key={index}>{item}</li>)}</ul></> : null} {/* 假设（有则显示） */}
          <h4>{t("如何验收")}</h4><ul>{plan.acceptance.map((check, index) => <li key={index}>{check}</li>)}</ul> {/* 验收标准 */}
        </> : <p>{turn.request.text}</p>} {/* 无方案：显示原始请求全文 */}
      </details>
      <div className="execution-indicators" aria-live="polite"> {/* 状态指示区（aria-live让屏幕阅读器播报变化） */}
        <span className={"status-pill status-" + status}><span />{t(runStatusLabels[status])}</span> {/* 状态标签 */}
        {failedTools > 0 ? <span className="execution-failed"><CircleAlert size={13} aria-hidden="true" /> {/* 有失败工具→警示 */}
          {t("失败的工具调用：${count}", { count: failedTools })}</span> : null} {/* 失败数量 */}
      </div>
      {running && turn === latest ? <button type="button" className="source-button execution-stop" onClick={onStopAndAdjust}> {/* 运行中且看最新→停止按钮 */}
        <Square size={13} aria-hidden="true" />{t("停止并调整")} {/* 停止图标+文字 */}
      </button> : null}
      {status === "cancelled" && turn === latest ? <p className="execution-hint">{t("可以补充要求后继续。已生成的改动可在代码审查中查看。")}</p> : null} {/* 已取消→继续提示 */}
    </div>

    {/* 滚离底部超过 32px 视为用户在翻看历史，暂停自动跟随；滚回底部后恢复。 */}
    <ol className="execution-timeline" ref={stepList} aria-label={t("执行步骤")} onScroll={(event) => { // 时间线列表；onScroll检测是否跟随
      const list = event.currentTarget; // 列表DOM
      followLatest.current = list.scrollHeight - list.scrollTop - list.clientHeight < 32; // 距底<32px→跟随
    }}>
      {/* 时间线只渲染执行类事件；助手正文和逐字片段由聊天区显示。 */}
      {turn.events.map((event) => { // 遍历本轮事件按类型渲染
        switch (event.type) { // 事件类型分发
          case "execution-phase": { // 执行阶段
            const label = event.phase === "model" ? t("向模型发出第 ${round} 次请求", { round: event.round }) // model阶段：第N次请求
              : t(event.phase === "workspace" ? "准备工作目录" : event.phase === "summary" ? "整理当前进度" : "收集代码改动"); // 其他阶段文案
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>{label}</div></li>; // 阶段行
          }
          case "execution-note": // 助手说明
            return <li key={event.id}><div className="execution-note"><span>{t("助手说明")}</span><p>{event.text}</p></div></li>; // 说明行
          case "agent-team": {
            if (event.state !== "running") return null;
            const result = team.get(event.role) ?? event;
            const pending = result.state === "running" && running;
            const label = result.state === "done" ? "已完成评审" : pending ? "正在评审…" : "评审未返回";
            return <li key={event.id}>
              {pending ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : result.state === "done"
                ? <Check size={15} className="success" aria-hidden="true" /> : <CircleAlert size={15} className="warning" aria-hidden="true" />}
              <div><strong>{t(roleLabels[event.role])}</strong><span className="execution-hint">{t(label)}</span>
                {result.failure ? <span className="execution-hint">{t(reviewFailures[result.failure])}</span> : null}
                {result.summary ? <p>{result.summary}</p> : null}
                {result.observations?.length || result.checks?.length ? <details>
                  <summary>{t("查看评审意见")}</summary>
                  {result.observations?.length ? <ul>{result.observations.map((item, index) => <li key={index}>{item}</li>)}</ul> : null}
                  {result.checks?.length ? <><strong>{t("建议验收项")}</strong><ul>{result.checks.map((item, index) => <li key={index}>{item}</li>)}</ul></> : null}
                </details> : null}
              </div>
            </li>;
          }
          case "context-compressed":
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>
              <strong>{t("已压缩上下文")}</strong>
              <p>{t("压缩 ${messages} 条历史消息及 ${batches} 批工具记录", { messages: event.messagesRemoved, batches: event.batchesRemoved })}</p>
              {event.beforeTokens !== event.afterTokens ? <span className="execution-hint">
                {t("输入估算：${before} → ${after} Token", { before: event.beforeTokens, after: event.afterTokens })}
              </span> : null}
            </div></li>;
          case "memory":
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>
              {t(event.action === "recall" ? "已召回 ${count} 条长期记忆" : "已保存 ${count} 条长期记忆", { count: event.count })}
              <span className="execution-hint">{t(event.scope === "project" ? "当前项目" : "当前会话")}</span>
            </div></li>;
          case "tool-rejected":
            return <li key={event.id}><CircleAlert size={15} className="warning" aria-hidden="true" /><div>
              <strong>{t("已拒绝工具调用")}</strong><code>{event.name}</code><p>{t(event.reason)}</p>
            </div></li>;
          case "turn-evaluation": {
            const { evaluation } = event;
            const met = evaluation.criteria.filter((item) => item.status === "met").length;
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>
              <strong>{t("本轮评估")}</strong>
              <p>{t("本地测试：${result}", { result: t(testLabels[evaluation.test]) })}</p>
              <p>{t("${seconds} 秒 · ${models} 次模型请求 · ${tools} 次工具调用", {
                seconds: Math.round(evaluation.durationMs / 100) / 10, models: evaluation.modelCalls, tools: evaluation.toolCalls,
              })}</p>
              {evaluation.criteria.length ? <details>
                <summary>{t("验收项：${met}/${total} 已满足", { met, total: evaluation.criteria.length })}</summary>
                <p className="execution-hint">{t(evaluation.review === "judged" ? "验收项由复核 Agent 根据执行记录评估。"
                  : evaluation.awaitingUser ? "正在等待用户，验收尚未开始。" : "本轮没有可用的复核结果。")}</p>
                <ul>{evaluation.criteria.map((item, index) => <li key={index}>
                  {t(criterionLabels[item.status])} · {item.criterion}
                  {item.note ? <p>{item.note}</p> : null}
                  {item.evidence.length ? <span className="execution-hint">
                    {t("记录编号：${ids}", { ids: item.evidence.join(", ") })}
                  </span> : null}
                </li>)}</ul>
              </details> : null}
            </div></li>;
          }
          case "tool-retry":
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>
              <strong>{t(event.tool)}</strong>{t("等待 ${ms} 毫秒后重试", { ms: event.delayMs })}
            </div></li>;
          case "tool-start": { // 工具开始（配对结果一起显示）
            const result = results.get(event.callId); // 按callId取结果
            const outcome = result ? t(result.ok ? "工具执行成功" : "工具执行失败") : t(running ? "正在执行…" : "未记录工具结果"); // 状态文案
            return <li key={event.id}> {/* 工具行 */}
              {result?.ok ? <Check size={15} className="success" aria-hidden="true" /> : result || !running // 成功→对勾；有结果或已停→警示；否则→转圈
                ? <CircleAlert size={15} className="warning" aria-hidden="true" />
                : <LoaderCircle size={15} className="spin" aria-hidden="true" />}
              <div><strong>{t(event.tool)}</strong><span className={result && !result.ok ? "execution-failed" : "execution-hint"}>{outcome}</span> {/* 工具名+状态 */}
                {event.text ? <code>{event.text}</code> : null} {/* 参数摘要 */}
                {result?.text ? <details><summary>{t("查看工具结果")}</summary> {/* 有结果→可折叠输出 */}
                  <pre>{translateToolOutput(language, event.tool, result.text)}</pre> {/* 翻译后的真实输出 */}
                  {result.attempts?.map((attempt, index) => <p key={index}>
                    {t("第 ${index} 次尝试", { index: index + 1 })} · {attempt.durationMs} ms · {t(attempt.failure ? failureLabels[attempt.failure] : "通过")}
                  </p>)}
                </details> : null}
              </div>
            </li>;
          }
          case "task-review": // 需求/方案卡片
            return <li key={event.id}><CircleHelp size={15} aria-hidden="true" /> {/* 问号图标 */}
              <div><strong>{t(event.review.kind === "question" ? "确认需求" : "实施方案")}</strong> {/* 卡片类型标题 */}
                <p>{event.review.kind === "question" ? event.review.question : event.review.goal}</p> {/* 问题或目标 */}
              </div></li>;
          case "install-request": // 等待安装确认
            return <li key={event.id}><CircleHelp size={15} aria-hidden="true" /><div>{t("等待确认安装")}</div></li>; // 提示行
          case "install-result": { // 安装结果
            const installation = requests.get(event.requestId); // 取对应提案
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div> {/* 结果行 */}
              {installation?.kind === "mcp" ? <strong>{installation.server.id}</strong> : null}<p>{t(event.text)}</p> {/* MCP显示服务ID+结果文案 */}
            </div></li>;
          }
          case "error": // 错误
            return <li key={event.id}><CircleAlert size={15} className="warning" aria-hidden="true" /><div className="execution-failed">{t(event.text)}</div></li>; // 错误行
          case "status": // 状态（只显示最后一条且非运行中）
            return event === lastStatus && !running ? <li key={event.id}><Activity size={14} aria-hidden="true" /> {/* 终态行 */}
              <div>{t(event.text)}</div></li> : null;
          default: // 其他事件不显示
            return null;
        }
      })}
    </ol>
    {turn === latest && lastDiff?.files.length ? <button type="button" className="source-button execution-diff" onClick={onViewDiff}> {/* 看最新且有改动→跳转diff按钮 */}
      <GitCompareArrows size={15} aria-hidden="true" />{t("查看 ${count} 个已改文件", { count: lastDiff.files.length })} {/* 图标+改动文件数 */}
    </button> : null}
  </div>;
}
