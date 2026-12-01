import { z } from "zod";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type AIMessageChunk } from "@langchain/core/messages";
import { ChatDeepSeek } from "@langchain/deepseek";
import { ChatOpenAICompletions } from "@langchain/openai";
import { createModelTextFilter } from "./model-text";
import type { ModelSettings } from "./settings";
import { demoFix, toolDescriptions, toolSchemas, type ToolName } from "./workspace";

export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
export type ModelTool = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } };
export type ToolResult = { text: string; ok: boolean };
// Dialogue 是应用内部的消息格式。工具请求带调用 ID，工具回复用同一 ID 指明自己回答的是哪次调用。
export type Dialogue =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: string | null; tool_calls: ToolCall[]; reasoning_content?: string }
  | { role: "tool"; content: string; tool_call_id: string };

// 由同一套 Zod 定义生成模型可见的参数说明，真正执行时 workspace.ts 会再次校验输入。
export const workspaceModelTools: ModelTool[] = (Object.keys(toolSchemas) as ToolName[]).map((name) => ({
  type: "function" as const,
  function: {
    name,
    description: toolDescriptions[name],
    parameters: z.toJSONSchema(toolSchemas[name]),
  },
}));

// 把内部消息转成 LangChain 的消息对象，在模型请求里保留各条消息的角色和工具调用关系。
function langChainMessage(message: Dialogue) {
  if (message.role === "system") return new SystemMessage(message.content);
  if (message.role === "user") return new HumanMessage(message.content);
  if (message.role === "tool") return new ToolMessage({ content: message.content, tool_call_id: message.tool_call_id });
  if ("tool_calls" in message) {
    return new AIMessage({
      content: message.content ?? "",
      tool_calls: message.tool_calls.map((call) => ({
        id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments), type: "tool_call",
      })),
    });
  }
  return new AIMessage(message.content);
}

// 向模型发一次流式请求。普通文本通过 onText 逐段交给界面，完整的工具调用返回给 executeTurn 执行。
export async function askModel(
  messages: Dialogue[],
  tools: ModelTool[],
  signal: AbortSignal,
  settings: ModelSettings,
  onText: (text: string) => Promise<void>,
  toolChoice: "auto" | "none" = "auto",
) {
  const { model, baseUrl, apiKey } = settings;
  if (!model) throw new Error("请先在网页设置中填写模型名称和 API 地址。");
  const endpoint = new URL(baseUrl);
  if (!["https:", "http:"].includes(endpoint.protocol)) throw new Error("模型服务地址需要使用 HTTP 或 HTTPS。");
  const deepSeek = endpoint.hostname === "api.deepseek.com";
  // DeepSeek 在连续工具调用中需要回传先前的 reasoning_content；这里按调用 ID 保存对应关系。
  const reasoningByCall = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "assistant" && "tool_calls" in message && message.reasoning_content) {
      for (const call of message.tool_calls) reasoningByCall.set(call.id, message.reasoning_content);
    }
  }
  // 自定义 fetch：没有密钥时去掉认证头；DeepSeek 请求体按调用 ID 补回 reasoning_content。
  const configuration = {
    baseURL: baseUrl,
    fetch: ((input, init) => {
      const headers = new Headers(init?.headers);
      if (!apiKey) headers.delete("authorization");
      let body = init?.body;
      if (deepSeek && reasoningByCall.size && typeof body === "string") {
        const payload = JSON.parse(body) as { messages: {
          role: string; tool_calls?: { id: string }[]; reasoning_content?: string;
        }[] };
        for (const message of payload.messages) {
          const firstCall = message.role === "assistant" ? message.tool_calls?.[0] : undefined;
          if (firstCall) message.reasoning_content = reasoningByCall.get(firstCall.id);
        }
        body = JSON.stringify(payload);
        headers.delete("content-length");
      }
      return fetch(input, { ...init, body, headers, redirect: "error" });
    }) as typeof fetch,
  };
  // 只对已确认支持的服务请求流式用量统计，其他兼容接口仍能走普通流式回复。
  const streamUsage = deepSeek || endpoint.hostname === "api.openai.com";
  const options = { model, apiKey: apiKey || "local", configuration, maxRetries: 0, timeout: 90_000, streamUsage };
  const client = deepSeek ? new ChatDeepSeek(options) : new ChatOpenAICompletions(options);
  const runner = tools.length && toolChoice === "auto" ? client.bindTools(tools, { tool_choice: "auto" }) : client;
  const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
  const filter = createModelTextFilter();
  let content = "";
  async function publish(text: string) {
    if (!text) return;
    content += text;
    await onText(text);
  }
  let reply: AIMessageChunk | undefined;
  try {
    // 正文边接收边展示；工具名称和参数可能横跨多个分片，要先合并完整响应才能交给执行器。
    const stream = await runner.stream(messages.map(langChainMessage), { signal: providerSignal });
    for await (const chunk of stream) {
      reply = reply ? reply.concat(chunk) : chunk;
      if (chunk.text) await publish(filter.push(chunk.text));
    }
    providerSignal.throwIfAborted();
    await publish(filter.finish());
  } catch (error) {
    signal.throwIfAborted();
    if (providerSignal.aborted) throw new Error("模型服务请求超时。");
    const status = typeof error === "object" && error !== null && "status" in error ? error.status : null;
    if (typeof status === "number") throw new Error("模型服务返回 HTTP " + status + "。请检查服务地址、模型名称和密钥。");
    throw new Error("模型服务连接中断或未返回有效的流式回复。");
  }
  if (!reply) throw new Error("模型服务没有返回回复。");
  if (reply.invalid_tool_calls?.length) throw new Error("模型返回了格式不完整的工具调用。");
  const toolCalls = (reply.tool_calls ?? []).map((call): ToolCall => {
    if (!call.id || !call.name) throw new Error("模型返回的工具调用缺少名称或编号。");
    return { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } };
  });
  const finishReason = reply.response_metadata.finish_reason;
  if (toolCalls.length && finishReason !== "tool_calls" && finishReason !== "stop") {
    throw new Error("模型尚未完成工具调用。");
  }
  const reasoning = reply.additional_kwargs.reasoning_content;
  const usage = reply.usage_metadata;
  return {
    content,
    containsToolMarkup: filter.containsToolMarkup,
    tool_calls: toolCalls,
    reasoning_content: typeof reasoning === "string" ? reasoning : undefined,
    usage: usage ? { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.total_tokens } : undefined,
  };
}

type CallTool = (tool: ToolName, input: unknown) => Promise<boolean>;

// 内置演示走预设步骤，但调用的读文件、写文件和测试工具与正常会话相同。
export async function runDemo(prompt: string, call: CallTool) {
  // 按关键词把演示请求分到修复、建文件、介绍仓库三条预设路径。
  const wantsFix = /修复|修一下|帮我改|改掉|修改|fix|patch/i.test(prompt);
  const wantsFile = /新建|添加|创建|写一个|create/i.test(prompt);
  const wantsRepo = /仓库|代码|测试|去重|空字符串|list utils|repository|\b(?:repo|code|tests?|deduplication)\b/i.test(prompt);
  if (wantsFix) {
    await call("search_files", { query: "uniqueEntries" });
    await call("read_file", { path: demoFix.path });
    if (await call("run_tests", {})) return "示例仓库当前测试已通过。右侧可以查看此会话的文件改动。";
    const edited = await call("replace_text", demoFix);
    if (!edited) return "尝试修改示例函数时遇到了问题。展开工具记录可以查看原因。";
    const passed = await call("run_tests", {});
    return passed
      ? "已修改 `src/unique-entries.mjs`，去重时会保留空字符串。`filter(Boolean)` 原先会在去重前把空字符串也过滤掉。修改后，保留空字符串和保持原顺序这两个测试均已通过。你可以在代码审查栏查看具体改动。"
      : "已修改去重函数，测试仍有失败。展开最近一次测试记录可以查看具体断言。";
  }
  if (wantsFile) {
    const created = await call("create_file", {
      path: "docs/usage.md",
      content: "# Usage\n\nCall uniqueEntries(values) to remove repeated values while preserving their original order.\n",
    });
    return created ? "已在示例仓库创建 `docs/usage.md`，你可以在右侧查看新增内容。" : "示例文档 `docs/usage.md` 已存在，可以在右侧查看。";
  }
  if (wantsRepo) {
    await call("list_files", {});
    await call("read_file", { path: demoFix.path });
    return "这是一个演示列表去重的 JavaScript 仓库。核心函数 `uniqueEntries` 位于 `src/unique-entries.mjs`，对应测试位于 `tests/unique-entries.test.mjs`。你可以继续让我修复空字符串被丢弃的问题。";
  }
  return "你好，我是本机的代码助手。示例环境用内置回复演示工作流程，你可以问我这个仓库做什么、让我修复空字符串被丢弃的问题，或者让我创建一份使用说明。配置模型服务后，就能在同一个对话框里自由交流和处理自己的代码。";
}
