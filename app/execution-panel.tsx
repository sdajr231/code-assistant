"use client";

import { Activity, Check, CircleAlert, CircleHelp, GitCompareArrows, LoaderCircle, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useLanguage } from "./language";
import { runStatusLabels, translateToolOutput } from "@/lib/i18n";
import type { AgentEvent } from "@/lib/types";

type RequestEvent = Extract<AgentEvent, { type: "user" }>;
type ToolEnd = Extract<AgentEvent, { type: "tool-end" }>;
type Turn = { request: RequestEvent; events: AgentEvent[] };

function splitTurns(events: AgentEvent[]) {
  const turns: Turn[] = [];
  for (const event of events) {
    if (event.type === "user") turns.push({ request: event, events: [] });
    else if (event.type !== "assistant-delta") turns.at(-1)?.events.push(event);
  }
  return turns;
}

function preview(text: string, limit: number) {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > limit ? line.slice(0, limit - 1) + "…" : line;
}

export function ExecutionPanel({ events, onStopAndAdjust, onViewDiff }: {
  events: AgentEvent[]; onStopAndAdjust: () => void; onViewDiff: () => void;
}) {
  const { language, t } = useLanguage();
  const [selected, setSelected] = useState<number>();
  const stepList = useRef<HTMLOListElement>(null);
  const followLatest = useRef(true);
  const turns = splitTurns(events);
  const latest = turns.at(-1);
  const turn = turns.find(({ request }) => request.id === selected) ?? latest;
  const turnId = turn?.request.id;
  const lastStepId = turn?.events.at(-1)?.id;
  useEffect(() => {
    if (stepList.current && selected === undefined && followLatest.current) {
      stepList.current.scrollTop = stepList.current.scrollHeight;
    }
  }, [selected, turnId, lastStepId]);

  if (!turn) return <div className="inspector-empty">
    <div className="empty-icon"><Activity size={21} /></div>
    <p>{t("还没有执行记录")}</p>
    <span>{t("发送任务后，这里会显示助手的操作和结果。")}</span>
  </div>;

  const lastStatus = turn.events.findLast((event) => event.type === "status");
  const status = lastStatus?.status ?? "running";
  const running = status === "running";
  const lastDiff = turn.events.findLast((event) => event.type === "diff");
  const requests = new Map(turn.events.flatMap((event) => event.type === "install-request" ? [[event.requestId, event.installation] as const] : []));
  const results = new Map<string, ToolEnd>(turn.events.flatMap((event) => event.type === "tool-end" ? [[event.callId, event] as const] : []));
  const failedTools = [...results.values()].filter(({ ok }) => !ok).length;
  const approved = events.find((event) => event.id === turn.request.approvedPlanId && event.type === "task-review");
  const plan = approved?.type === "task-review" && approved.review.kind === "plan" ? approved.review : undefined;

  return <div className="execution-panel">
    <div className="execution-overview">
      {turns.length > 1 ? <label className="execution-picker">
        <span>{t("对话轮次")}</span>
        <select value={selected ?? ""} onChange={(event) => {
          followLatest.current = true;
          setSelected(event.target.value ? Number(event.target.value) : undefined);
          if (stepList.current) stepList.current.scrollTop = 0;
        }}>
          <option value="">{t("最新一轮")}</option>
          {turns.slice(0, -1).map(({ request }, index) => <option key={request.id} value={request.id}>
            {t("第 ${round} 轮 · ${request}", { round: index + 1, request: preview(request.text, 38) })}
          </option>)}
        </select>
      </label> : null}
      <h3>{t(plan ? "已确认的目标" : "本轮请求")}</h3>
      <details className="execution-goal">
        <summary>{preview(plan?.goal ?? turn.request.text, 130)}</summary>
        {plan ? <><ol>{plan.steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
          {plan.assumptions.length ? <><h4>{t("暂定假设")}</h4><ul>{plan.assumptions.map((item, index) => <li key={index}>{item}</li>)}</ul></> : null}
          <h4>{t("如何验收")}</h4><ul>{plan.acceptance.map((check, index) => <li key={index}>{check}</li>)}</ul>
        </> : <p>{turn.request.text}</p>}
      </details>
      <div className="execution-indicators" aria-live="polite">
        <span className={"status-pill status-" + status}><span />{t(runStatusLabels[status])}</span>
        {failedTools > 0 ? <span className="execution-failed"><CircleAlert size={13} aria-hidden="true" />
          {t("失败的工具调用：${count}", { count: failedTools })}</span> : null}
      </div>
      {running && turn === latest ? <button type="button" className="source-button execution-stop" onClick={onStopAndAdjust}>
        <Square size={13} aria-hidden="true" />{t("停止并调整")}
      </button> : null}
      {status === "cancelled" && turn === latest ? <p className="execution-hint">{t("可以补充要求后继续。已生成的改动可在代码审查中查看。")}</p> : null}
    </div>

    <ol className="execution-timeline" ref={stepList} aria-label={t("执行步骤")} onScroll={(event) => {
      const list = event.currentTarget;
      followLatest.current = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
    }}>
      {turn.events.map((event) => {
        switch (event.type) {
          case "execution-phase": {
            const label = event.phase === "model" ? t("向模型发出第 ${round} 次请求", { round: event.round })
              : t(event.phase === "workspace" ? "准备工作目录" : event.phase === "summary" ? "整理当前进度" : "收集代码改动");
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>{label}</div></li>;
          }
          case "execution-note":
            return <li key={event.id}><div className="execution-note"><span>{t("助手说明")}</span><p>{event.text}</p></div></li>;
          case "tool-start": {
            const result = results.get(event.callId);
            const outcome = result ? t(result.ok ? "工具执行成功" : "工具执行失败") : t(running ? "正在执行…" : "未记录工具结果");
            return <li key={event.id}>
              {result?.ok ? <Check size={15} className="success" aria-hidden="true" /> : result || !running
                ? <CircleAlert size={15} className="warning" aria-hidden="true" />
                : <LoaderCircle size={15} className="spin" aria-hidden="true" />}
              <div><strong>{t(event.tool)}</strong><span className={result && !result.ok ? "execution-failed" : "execution-hint"}>{outcome}</span>
                {event.text ? <code>{event.text}</code> : null}
                {result?.text ? <details><summary>{t("查看工具结果")}</summary>
                  <pre>{translateToolOutput(language, event.tool, result.text)}</pre>
                </details> : null}
              </div>
            </li>;
          }
          case "task-review":
            return <li key={event.id}><CircleHelp size={15} aria-hidden="true" />
              <div><strong>{t(event.review.kind === "question" ? "确认需求" : "实施方案")}</strong>
                <p>{event.review.kind === "question" ? event.review.question : event.review.goal}</p>
              </div></li>;
          case "install-request":
            return <li key={event.id}><CircleHelp size={15} aria-hidden="true" /><div>{t("等待确认安装")}</div></li>;
          case "install-result": {
            const installation = requests.get(event.requestId);
            return <li key={event.id}><Activity size={14} aria-hidden="true" /><div>
              {installation?.kind === "mcp" ? <strong>{installation.server.id}</strong> : null}<p>{t(event.text)}</p>
            </div></li>;
          }
          case "error":
            return <li key={event.id}><CircleAlert size={15} className="warning" aria-hidden="true" /><div className="execution-failed">{t(event.text)}</div></li>;
          case "status":
            return event === lastStatus && !running ? <li key={event.id}><Activity size={14} aria-hidden="true" />
              <div>{t(event.text)}</div></li> : null;
          default:
            return null;
        }
      })}
    </ol>
    {turn === latest && lastDiff?.files.length ? <button type="button" className="source-button execution-diff" onClick={onViewDiff}>
      <GitCompareArrows size={15} aria-hidden="true" />{t("查看 ${count} 个已改文件", { count: lastDiff.files.length })}
    </button> : null}
  </div>;
}
