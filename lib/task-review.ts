import type { AgentEvent, TaskReview } from "./types";
import { translate, type Language } from "./i18n";

// 只在最近一次用户发言之后寻找待处理卡片，防止用户继续讨论后又执行旧方案。
export function pendingTaskReview(events: AgentEvent[]) {
  const review = events.findLast((event) => event.type === "task-review" || event.type === "user");
  return review?.type === "task-review" ? review : undefined;
}

// 把结构化卡片转换为对话文本，供后续模型请求引用；批准执行时也从这份内容生成任务。
export function describeTaskReview(review: TaskReview, language: Language = "en") {
  if (review.kind === "question") return [review.question, review.reason, ...review.options].join("\n");
  const section = (label: string, items: string[]) => items.length
    ? `${translate(language, label)}\n${items.map((text) => `- ${text}`).join("\n")}` : "";
  return [section("目标", [review.goal]), section("建议方案", review.steps), section("方案取舍", review.tradeoff ? [review.tradeoff] : []),
    section("暂定假设", review.assumptions), section("如何验收", review.acceptance)].filter(Boolean).join("\n\n");
}
