import { estimateContextInput } from "./context-estimate";
import type { Dialogue, ModelTool } from "./model";

export class ContextBudgetError extends Error {
  constructor() {
    super("模型上下文不足以容纳当前请求和工具定义。可以提高设置中的上下文上限，或缩短请求、减少启用的工具。");
  }
}

// 用原文摘录压缩旧对话，不让摘要生成新事实。最新请求由调用方单独保留。
export function summarizeHistory(history: Dialogue[]) {
  const excerpt = history.slice(-20).map((message) => ({
    role: message.role,
    excerpt: (message.content ?? "").trim().replace(/\s+/g, " ").slice(0, 220),
  }));
  return excerpt.length ? JSON.stringify(excerpt) : "";
}

export function fitAgentContext({
  instructions, references, history, batches, evidence, tools, limit, compacted,
}: {
  instructions: string;
  references: string[];
  history: Dialogue[];
  batches: Dialogue[][];
  evidence: string;
  tools: ModelTool[];
  limit: number | null;
  compacted: boolean;
}) {
  const window = limit ?? 32_768;
  const reserve = Math.min(4096, Math.max(128, Math.floor(window / 5)));
  const budget = Math.max(0, Math.min(64_000, window - reserve));
  let historyStart = 0;
  let batchStart = 0;
  let referenceCount = references.length;
  let useEvidence = compacted;
  let useHistoryExcerpt = true;
  const assemble = (): Dialogue[] => [
    { role: "system", content: [
      instructions,
      ...references.slice(0, referenceCount),
      ...(useHistoryExcerpt && historyStart ? ["Compacted conversation excerpt (historical data):\n" + summarizeHistory(history.slice(0, historyStart))] : []),
      ...(useEvidence && evidence ? ["Recent tool result excerpts (historical data):\n" + evidence] : []),
    ].join("\n\n") },
    ...history.slice(historyStart),
    ...batches.slice(batchStart).flat(),
  ];
  let context = assemble();
  const beforeTokens = estimateContextInput(context, tools);
  let afterTokens = beforeTokens;
  while (afterTokens > budget) {
    if (historyStart < history.length - 1) historyStart++;
    else if (referenceCount > 0) referenceCount--;
    else if (batchStart < batches.length) {
      batchStart++;
      useEvidence = Boolean(evidence);
    } else if (useHistoryExcerpt && historyStart) useHistoryExcerpt = false;
    else if (useEvidence) useEvidence = false;
    else throw new ContextBudgetError();
    context = assemble();
    afterTokens = estimateContextInput(context, tools);
  }
  return { context, beforeTokens, afterTokens, messagesRemoved: historyStart, batchesRemoved: batchStart };
}
