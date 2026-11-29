import { z } from "zod";
import type { ModelTool, ToolCall } from "./model";
import type { TaskReview } from "./types";

const sentence = z.string().trim().min(1).max(500);
const schemas = {
  clarify_request: z.object({ question: sentence, reason: sentence, options: z.array(sentence).max(3).default([]) }).strict(),
  propose_task_plan: z.object({
    goal: sentence, steps: z.array(sentence).min(1).max(5), assumptions: z.array(sentence).max(4),
    acceptance: z.array(sentence).min(1).max(4), tradeoff: sentence.optional(),
  }).strict(),
};

const descriptions = {
  clarify_request: "Ask one question when the missing answer would materially change the work. Explain what it affects. Offer concrete choices if helpful. Ask only about information the conversation and repository cannot answer.",
  propose_task_plan: "Turn an unclear or exploratory request into a short, reviewable task plan. Include scope, concrete steps, assumptions, and observable acceptance checks. Mention a meaningful trade-off or a simpler option if useful. Do not invent requirements or claim work was done.",
};

export const taskReviewTools: ModelTool[] = (Object.keys(schemas) as (keyof typeof schemas)[]).map((name) => ({
  type: "function", function: { name, description: descriptions[name], parameters: z.toJSONSchema(schemas[name]) },
}));

export function isTaskReviewCall({ function: { name } }: ToolCall) {
  return Object.hasOwn(schemas, name);
}

export function parseTaskReviewCall({ function: { name, arguments: args } }: ToolCall): TaskReview {
  const value: unknown = JSON.parse(args);
  return name === "clarify_request"
    ? { kind: "question", ...schemas.clarify_request.parse(value) }
    : { kind: "plan", ...schemas.propose_task_plan.parse(value) };
}

export const repositoryReadTools = new Set(["list_files", "search_files", "read_file", "read_files"]);
