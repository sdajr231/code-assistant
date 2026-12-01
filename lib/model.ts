/*
 * 【文件导读】与模型供应商通信的"电话线"。把应用内部的消息格式转成 LangChain 消息对象，
 * 向 OpenAI 兼容接口（含 DeepSeek）发起流式请求，边接收边把文字交给界面，
 * 收齐后把完整的工具调用请求返回给 sessions.ts 执行。
 *
 * LangChain 是模型调用框架，这里用它的 ChatOpenAICompletions / ChatDeepSeek 客户端。
 * "流式"（streaming）指回复不是一次性返回，而是一小段一小段推送，用户看到打字机效果。
 * 另含 runDemo：内置演示的预设剧本，不调真实模型也能体验完整工具流程。
 */
import { z } from "zod"; // 参数校验库（这里用于把工具规则转 JSON Schema）
import { AIMessage, HumanMessage, SystemMessage, ToolMessage, type AIMessageChunk } from "@langchain/core/messages"; // LangChain 的四种消息对象 + 流式碎片类型
import { ChatDeepSeek } from "@langchain/deepseek"; // DeepSeek 专用客户端
import { ChatOpenAICompletions } from "@langchain/openai"; // OpenAI 兼容客户端
import { createModelTextFilter } from "./model-text"; // 正文过滤器（去掉混入的工具标记）
import type { ModelSettings } from "./settings"; // 模型连接设置类型
import type { TestResult, ToolFailureKind } from "./types";
import { demoFix, toolDescriptions, toolSchemas, type ToolName } from "./workspace"; // 演示修复方案、工具说明、工具规则、工具名类型

// 三个基础数据形状：ToolCall 是模型发来的工具调用请求（arguments 是 JSON 字符串）；
// ModelTool 是发给模型的工具说明书；ToolResult 是工具执行结果。
export type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } }; // 工具调用：编号+函数名+JSON参数
export type ModelTool = { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }; // 工具说明书：名+描述+参数Schema
export type ToolResult = { text: string; ok: boolean; testResult?: TestResult; failure?: ToolFailureKind };
// Dialogue 是应用内部的消息格式。工具请求带调用 ID，工具回复用同一 ID 指明自己回答的是哪次调用。
export type Dialogue = // 内部消息联合类型
  | { role: "system" | "user" | "assistant"; content: string } // 普通消息：系统/用户/助手 + 正文
  | { role: "assistant"; content: string | null; tool_calls: ToolCall[]; reasoning_content?: string } // 助手的工具请求：可带推理内容
  | { role: "tool"; content: string; tool_call_id: string }; // 工具回执：正文 + 对应的调用ID

// 由同一套 Zod 定义生成模型可见的参数说明，真正执行时 workspace.ts 会再次校验输入。
export const workspaceModelTools: ModelTool[] = (Object.keys(toolSchemas) as ToolName[]).map((name) => ({ // 遍历7个内置工具名生成说明书数组
  type: "function" as const, // 固定为 function 类型
  function: {
    name, // 工具名
    description: toolDescriptions[name], // 英文说明
    parameters: z.toJSONSchema(toolSchemas[name]), // 把 Zod 规则转成 JSON Schema
  },
}));

// 把内部消息转成 LangChain 的消息对象，在模型请求里保留各条消息的角色和工具调用关系。
function langChainMessage(message: Dialogue) { // 入参：一条内部消息
  if (message.role === "system") return new SystemMessage(message.content); // 系统消息
  if (message.role === "user") return new HumanMessage(message.content); // 用户消息
  if (message.role === "tool") return new ToolMessage({ content: message.content, tool_call_id: message.tool_call_id }); // 工具回执（带调用ID）
  if ("tool_calls" in message) { // 助手消息且带工具调用
    return new AIMessage({
      content: message.content ?? "", // 正文（可能为空）
      tool_calls: message.tool_calls.map((call) => ({ // 转换每个工具调用
        id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments), type: "tool_call", // 编号/名/解析后的参数/类型标记
      })),
    });
  }
  return new AIMessage(message.content); // 普通助手消息
}

// ★ 向模型发一次流式请求。参数：完整上下文消息、可用工具、取消信号、连接设置、
// onText 回调（每收到一段文字就交给界面）、toolChoice（auto=允许调工具，none=只要文字）。
// 返回：完整正文、工具调用列表、推理内容（DeepSeek）、Token 用量。
export async function askModel(
  messages: Dialogue[], // 完整上下文消息
  tools: ModelTool[], // 可用工具说明书
  signal: AbortSignal, // 取消信号（用户停止/整轮超时）
  settings: ModelSettings, // 连接设置（地址/模型/密钥）
  onText: (text: string) => Promise<void>, // 文字回调：每段交给界面
  toolChoice: "auto" | "none" = "auto", // 是否允许调工具，默认 auto
) {
  const { model, baseUrl, apiKey } = settings; // 解构连接设置
  if (!model) throw new Error("请先在网页设置中填写模型名称和 API 地址。"); // 没配模型→报错引导
  const endpoint = new URL(baseUrl); // 解析服务地址
  if (!["https:", "http:"].includes(endpoint.protocol)) throw new Error("模型服务地址需要使用 HTTP 或 HTTPS。"); // 协议必须是 http/https
  const deepSeek = endpoint.hostname === "api.deepseek.com"; // 判断是否 DeepSeek 官方
  // DeepSeek 在连续工具调用中需要回传先前的 reasoning_content；这里按调用 ID 保存对应关系。
  const reasoningByCall = new Map<string, string>(); // 调用ID → 推理内容 的映射
  for (const message of messages) { // 遍历历史消息
    if (message.role === "assistant" && "tool_calls" in message && message.reasoning_content) { // 带推理内容的助手工具请求
      for (const call of message.tool_calls) reasoningByCall.set(call.id, message.reasoning_content); // 每个调用ID都记下对应推理
    }
  }
  // 自定义 fetch：没有密钥时去掉认证头；DeepSeek 请求体按调用 ID 补回 reasoning_content。
  const configuration = {
    baseURL: baseUrl, // 服务基础地址
    fetch: ((input, init) => { // 包装 fetch，在发出前改写请求
      const headers = new Headers(init?.headers); // 复制请求头
      if (!apiKey) headers.delete("authorization"); // 免密钥服务→删掉认证头
      let body = init?.body; // 请求体
      if (deepSeek && reasoningByCall.size && typeof body === "string") { // DeepSeek 且有推理记录且body是字符串
        const payload = JSON.parse(body) as { messages: { // 解析请求体
          role: string; tool_calls?: { id: string }[]; reasoning_content?: string;
        }[] };
        for (const message of payload.messages) { // 遍历请求里的消息
          const firstCall = message.role === "assistant" ? message.tool_calls?.[0] : undefined; // 取助手消息的首个工具调用
          if (firstCall) message.reasoning_content = reasoningByCall.get(firstCall.id); // 按调用ID补回推理内容
        }
        body = JSON.stringify(payload); // 重新序列化
        headers.delete("content-length"); // 长度变了，删掉旧的 content-length 让 fetch 重算
      }
      return fetch(input, { ...init, body, headers, redirect: "error" }); // 发出请求；禁止重定向防密钥转发
    }) as typeof fetch,
  };
  // 只对已确认支持的服务请求流式用量统计，其他兼容接口仍能走普通流式回复。
  const streamUsage = deepSeek || endpoint.hostname === "api.openai.com"; // 仅 DeepSeek/OpenAI 官方请求流式用量
  const options = { model, apiKey: apiKey || "local", configuration, maxRetries: 0, timeout: 90_000, streamUsage }; // 客户端选项：不重试、90秒超时
  const client = deepSeek ? new ChatDeepSeek(options) : new ChatOpenAICompletions(options); // 按服务选客户端
  const runner = tools.length && toolChoice === "auto" ? client.bindTools(tools, { tool_choice: "auto" }) : client; // 有工具且允许→绑定工具；否则纯文本
  const providerSignal = AbortSignal.any([signal, AbortSignal.timeout(90_000)]); // 合并取消信号：用户取消 或 90秒超时
  const filter = createModelTextFilter(); // 本次回复的正文过滤器
  let content = ""; // 累积的完整正文
  async function publish(text: string) { // 把一段文字推给界面
    if (!text) return; // 空段跳过
    content += text; // 累加到完整正文
    await onText(text); // 回调交给界面（写事件）
  }
  let reply: AIMessageChunk | undefined; // 累积的完整响应（含工具调用）
  try {
    // 流式接收：chunk 是回复的一小片。reply.concat 把碎片拼成完整响应（工具调用参数可能横跨多片）；
    // 文字部分经过滤器（去掉混入的工具协议标记）后立即推给界面。
    const stream = await runner.stream(messages.map(langChainMessage), { signal: providerSignal }); // 发起流式请求
    for await (const chunk of stream) { // 逐片接收
      reply = reply ? reply.concat(chunk) : chunk; // 拼接碎片成完整响应
      if (chunk.text) await publish(filter.push(chunk.text)); // 有文字→过滤后立即推送
    }
    providerSignal.throwIfAborted(); // 流结束后再查一次取消/超时
    await publish(filter.finish()); // 推送过滤器收尾的剩余文字
  } catch (error) {
    // 错误分类：用户取消→原样抛出取消原因；超时/HTTP 状态码/连接中断→各自的可读提示。
    signal.throwIfAborted(); // 用户取消→抛出取消原因
    if (providerSignal.aborted) throw new Error("模型服务请求超时。"); // 超时→可读提示
    const status = typeof error === "object" && error !== null && "status" in error ? error.status : null; // 尝试取 HTTP 状态码
    if (typeof status === "number") throw new Error("模型服务返回 HTTP " + status + "。请检查服务地址、模型名称和密钥。"); // 有状态码→引导排查
    throw new Error("模型服务连接中断或未返回有效的流式回复。"); // 兜底：连接问题
  }
  // 完整性检查：残缺的工具调用、缺名称/编号、finish_reason 异常都视为坏响应，
  // 宁可报错也不执行半个调用。这是防"JSON 格式崩坏"的第一道闸。
  if (!reply) throw new Error("模型服务没有返回回复。"); // 完全没响应
  if (reply.invalid_tool_calls?.length) throw new Error("模型返回了格式不完整的工具调用。"); // 有残缺调用
  const toolCalls = (reply.tool_calls ?? []).map((call): ToolCall => { // 转换每个完整工具调用
    if (!call.id || !call.name) throw new Error("模型返回的工具调用缺少名称或编号。"); // 缺关键字段→报错
    return { id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }; // 参数重新序列化为JSON字符串
  });
  const finishReason = reply.response_metadata.finish_reason; // 取结束原因
  if (toolCalls.length && finishReason !== "tool_calls" && finishReason !== "stop") { // 有调用但结束原因异常
    throw new Error("模型尚未完成工具调用。"); // 视为未完成
  }
  const reasoning = reply.additional_kwargs.reasoning_content; // 取推理内容（DeepSeek）
  const usage = reply.usage_metadata; // 取 Token 用量
  return {
    content, // 完整正文
    containsToolMarkup: filter.containsToolMarkup, // 是否混入过工具标记
    tool_calls: toolCalls, // 工具调用列表
    reasoning_content: typeof reasoning === "string" ? reasoning : undefined, // 推理内容（是字符串才保留）
    usage: usage ? { input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, total_tokens: usage.total_tokens } : undefined, // Token 用量
  };
}

type CallTool = (tool: ToolName, input: unknown) => Promise<boolean>; // 演示用的工具调用函数类型：返回是否成功

// 内置演示的"剧本"：按用户话里的关键词选择一条预设路径，依次调用真实工具。
// 除了不调模型，读文件/改文件/跑测试与正常会话完全相同，所以能演示完整工作流程。
export async function runDemo(prompt: string, call: CallTool) { // 入参：用户的话、工具调用函数
  // 按关键词把演示请求分到修复、建文件、介绍仓库三条预设路径。
  const wantsFix = /修复|修一下|帮我改|改掉|修改|fix|patch/i.test(prompt); // 是否想修复
  const wantsFile = /新建|添加|创建|写一个|create/i.test(prompt); // 是否想建文件
  const wantsRepo = /仓库|代码|测试|去重|空字符串|list utils|repository|\b(?:repo|code|tests?|deduplication)\b/i.test(prompt); // 是否想了解仓库
  if (wantsFix) { // 修复路径
    await call("search_files", { query: "uniqueEntries" }); // 先搜索定位函数
    await call("read_file", { path: demoFix.path }); // 读取目标文件
    if (await call("run_tests", {})) return "示例仓库当前测试已通过。右侧可以查看此会话的文件改动。"; // 测试本来就过→无需修改
    const edited = await call("replace_text", demoFix); // 执行预设的替换修复
    if (!edited) return "尝试修改示例函数时遇到了问题。展开工具记录可以查看原因。"; // 替换失败→提示
    const passed = await call("run_tests", {}); // 修复后再跑测试
    return passed // 按测试结果返回不同总结
      ? "已修改 `src/unique-entries.mjs`，去重时会保留空字符串。`filter(Boolean)` 原先会在去重前把空字符串也过滤掉。修改后，保留空字符串和保持原顺序这两个测试均已通过。你可以在代码审查栏查看具体改动。"
      : "已修改去重函数，测试仍有失败。展开最近一次测试记录可以查看具体断言。";
  }
  if (wantsFile) { // 建文件路径
    const created = await call("create_file", { // 创建使用说明文档
      path: "docs/usage.md", // 目标路径
      content: "# Usage\n\nCall uniqueEntries(values) to remove repeated values while preserving their original order.\n", // 文档内容
    });
    return created ? "已在示例仓库创建 `docs/usage.md`，你可以在右侧查看新增内容。" : "示例文档 `docs/usage.md` 已存在，可以在右侧查看。"; // 按是否新建返回提示
  }
  if (wantsRepo) { // 介绍仓库路径
    await call("list_files", {}); // 列出文件
    await call("read_file", { path: demoFix.path }); // 读核心函数
    return "这是一个演示列表去重的 JavaScript 仓库。核心函数 `uniqueEntries` 位于 `src/unique-entries.mjs`，对应测试位于 `tests/unique-entries.test.mjs`。你可以继续让我修复空字符串被丢弃的问题。"; // 仓库介绍
  }
  return "你好，我是本机的代码助手。示例环境用内置回复演示工作流程，你可以问我这个仓库做什么、让我修复空字符串被丢弃的问题，或者让我创建一份使用说明。配置模型服务后，就能在同一个对话框里自由交流和处理自己的代码。"; // 兜底欢迎语
}
