import type { AgentEvent, TaskReview } from "./types";
import { translate, type Language } from "./i18n";

export function pendingTaskReview(events: AgentEvent[]) {
  const review = events.findLast((event) => event.type === "task-review" || event.type === "user");
  return review?.type === "task-review" ? review : undefined;
}

export function describeTaskReview(review: TaskReview, language: Language = "en") {
  if (review.kind === "question") return [review.question, review.reason, ...review.options].join("\n");
  const section = (label: string, items: string[]) => items.length
    ? `${translate(language, label)}\n${items.map((text) => `- ${text}`).join("\n")}` : "";
  return [section("目标", [review.goal]), section("建议方案", review.steps), section("方案取舍", review.tradeoff ? [review.tradeoff] : []),
    section("暂定假设", review.assumptions), section("如何验收", review.acceptance)].filter(Boolean).join("\n\n");
}
