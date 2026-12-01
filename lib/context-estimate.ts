import { Tiktoken } from "js-tiktoken/lite";
import cl100kBase from "js-tiktoken/ranks/cl100k_base";
import type { Dialogue, ModelTool } from "./model";

let tokenizer: Tiktoken | undefined;

// 把这次要发的消息和工具定义一起分词。cl100k_base 用于本地估算，实际用量以供应商回报为准。
export function estimateContextInput(messages: Dialogue[], tools: ModelTool[]) {
  tokenizer ??= new Tiktoken(cl100kBase);
  const payload = JSON.stringify({ messages, ...(tools.length ? { tools } : {}) });
  return tokenizer.encode(payload, [], []).length;
}
