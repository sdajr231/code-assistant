import type { AgentEvent, TurnEvaluation } from "./types";
import { toolSchemas } from "./workspace";

export function summarizeExecution(events: AgentEvent[]) {
  const toolResults = events.filter((event) => event.type === "tool-end");
  const test = toolResults.findLast((event) => event.name === "run_tests" && event.testResult && event.testResult !== "not-run");
  const lastEdit = toolResults.findLast((event) => (event.ok || event.uncertain) && (event.name === "replace_text" || event.name === "create_file"));
  const testStatus: TurnEvaluation["test"] = test && lastEdit && lastEdit.id > test.id ? "stale" : test?.testResult ?? "not-run";
  const skippedModels = new Set(events.flatMap((event) => event.type === "agent-team" && event.modelCalled === false ? [event.role] : []));
  const models = events.filter((event) =>
    (event.type === "execution-phase" && ["model", "summary"].includes(event.phase)) ||
    (event.type === "agent-team" && event.state === "running" && !skippedModels.has(event.role)));
  return {
    modelCalls: models.length,
    toolCalls: events.filter((event) => event.type === "tool-start").length,
    failedTools: toolResults.filter((event) => !event.ok).length,
    retryAttempts: toolResults.reduce((sum, event) => sum + Math.max(0, (event.attempts?.length ?? 1) - 1), 0),
    recoveredCalls: toolResults.filter((event) => event.ok && (event.attempts?.length ?? 0) > 1).length,
    rejectedCalls: events.filter((event) => event.type === "tool-rejected").length,
    test: testStatus,
    testEventId: test?.id,
  };
}

export function recordedEvidence(events: AgentEvent[], initialPatch: string, execution: ReturnType<typeof summarizeExecution>) {
  const diff = events.findLast((event) => event.type === "diff");
  const answer = events.findLast((event) => event.type === "assistant");
  const results = events.flatMap((event) => event.type === "tool-end" && event.name && Object.hasOwn(toolSchemas, event.name)
    ? [{ ...event, name: event.name }] : []);
  const excerpt = (text: string) => text.length > 920 ? text.slice(0, 460) + "\n…\n" + text.slice(-460) : text;
  return [
    ...results.filter(({ name }) => name !== "run_tests").slice(-6).map((event) => ({
      id: event.id, type: event.name, text: (event.ok ? "ok" : "failed") + "\n" + excerpt(event.text),
    })),
    ...results.filter(({ id }) => id === execution.testEventId).map((event) => ({
      id: event.id, type: "run_tests", text: execution.test + "\n" + excerpt(event.text),
    })),
    ...(diff && diff.patch !== initialPatch ? [{
      id: diff.id, type: diff.type, text: diff.files.join(", ").slice(0, 600) + "\n" + diff.patch.slice(0, 4000),
    }] : []),
    ...(answer?.type === "assistant" ? [{ id: answer.id, type: answer.type, text: answer.text.slice(0, 4800) }] : []),
  ].sort((a, b) => a.id - b.id);
}

export function evaluationMetrics(evaluations: TurnEvaluation[]) {
  const settled = evaluations.filter((evaluation) => !evaluation.awaitingUser);
  const judged = settled.filter((evaluation) => evaluation.review === "judged" && evaluation.criteria.length);
  const criteria = judged.flatMap((evaluation) => evaluation.criteria);
  const durations = settled.map((evaluation) => evaluation.durationMs).sort((a, b) => a - b);
  const percentile = (ratio: number) => durations[Math.ceil(durations.length * ratio) - 1] ?? null;
  const sum = (key: "toolCalls" | "failedTools" | "rejectedCalls" | "modelCalls") => evaluations.reduce((total, evaluation) => total + evaluation[key], 0);
  const rate = (count: number, total: number) => total ? count / total : null;
  const completed = settled.filter(({ outcome }) => outcome === "done").length;
  const checked = settled.filter(({ test }) => test === "passed" || test === "failed");
  return {
    turns: evaluations.length,
    awaitingUser: evaluations.length - settled.length,
    completedTurns: completed,
    completionRate: rate(completed, settled.length),
    judgedTurns: judged.length,
    acceptanceRate: rate(judged.filter(({ criteria: checks }) => checks.every(({ status }) => status === "met")).length, judged.length),
    criterionCoverage: rate(criteria.filter(({ status }) => status === "met").length, criteria.length),
    verifiedTestRuns: checked.length,
    testPassRate: rate(checked.filter(({ test }) => test === "passed").length, checked.length),
    modelCalls: sum("modelCalls"),
    toolCalls: sum("toolCalls"),
    retryAttempts: evaluations.reduce((sum, item) => sum + (item.retryAttempts ?? 0), 0),
    recoveredCalls: evaluations.reduce((sum, item) => sum + (item.recoveredCalls ?? 0), 0),
    rejectedCalls: sum("rejectedCalls"),
    toolFailureRate: rate(sum("failedTools"), sum("toolCalls")),
    latencyMs: { p50: percentile(0.5), p95: percentile(0.95) },
  };
}
