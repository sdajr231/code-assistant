/*
 * 【文件导读】MCP 客户端：把外部工具服务接进 Agent。
 * MCP（Model Context Protocol）是一个开放协议，规定了"工具服务如何自我介绍、如何被调用"。
 * 任何实现了 MCP 的服务（查数据库、查工单、搜文档……）都能接进来，模型像用内置工具一样用它。
 *
 * 流程：连接服务（transportFor）→ 列出它提供的工具（connect）→ 按白名单和容量预算筛选 →
 * 包装成模型可调用的函数（remoteTool）→ 模型调用时先校验参数再转发给服务。
 *
 * 两种连接方式：stdio 在本机启动一个程序、通过标准输入输出通信；
 * Streamable HTTP 连接一个网址。令牌从本机环境变量读取，不写进配置。
 */
import { createHash } from "node:crypto"; // 哈希工具：给超长工具名生成稳定短名
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"; // MCP 客户端 + HTTP 传输
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio"; // stdio 传输 + 默认环境变量
import Ajv, { type ValidateFunction } from "ajv"; // JSON Schema 校验库（draft-7）+ 校验函数类型
import Ajv2020 from "ajv/dist/2020.js"; // JSON Schema 校验库（2020-12 版）
import type { ModelTool, ToolResult } from "./model"; // 工具说明书、工具结果类型
import { acquireService, classify, ToolFault } from "./tool-policy";
import type { McpServerCheck, McpServerConfig } from "./types"; // 检查结果、服务配置类型

type McpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number]; // 从 SDK 推导单个远程工具的类型
type RemoteTool = { definition: ModelTool; label: string; service: string; readOnly: boolean; execute: (input: unknown, signal: AbortSignal) => Promise<ToolResult> };

const schemaOptions = { strict: false, validateFormats: false, addUsedSchema: false }; // Ajv 选项：宽松模式，不校验格式、不缓存schema
const draft7 = new Ajv(schemaOptions); // draft-7 校验器实例
const draft2020 = new Ajv2020(schemaOptions); // 2020-12 校验器实例
// 工具数量和 Schema 字符预算限制发给模型的定义体积；超出的工具本轮不开放。
const toolLimit = 24; // 最多开放 24 个 MCP 工具
const perToolSchemaLimit = 8_000; // 单个工具 Schema 最多 8000 字符
const schemaBudget = 32_000; // 所有工具 Schema 总预算 32000 字符

// 不同服务可能都提供名为 search 的工具。发给模型的名称加服务 ID 前缀防冲突（mcp__服务__工具），
// 调用服务器时仍用原始工具名。名称超长或含非法字符时，用哈希摘要生成稳定的短名。
function modelName(id: string, name: string) { // 入参：服务ID、原始工具名
  const prefix = "mcp__" + id + "__"; // 名称前缀
  if (/^[A-Za-z0-9_-]+$/.test(name) && prefix.length + name.length <= 64) return prefix + name; // 合法且不超长→直接拼接
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 12); // 否则取原名哈希的前12位
  const short = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 51 - prefix.length); // 非法字符换下划线并截短
  return prefix + short + "_" + digest; // 前缀+短名+哈希，保证唯一且稳定
}

// stdio 在本机启动程序，HTTP 则连接远程地址。令牌在服务端从指定环境变量读取。
function transportFor(config: McpServerConfig) { // 按配置创建传输层
  if (config.transport === "stdio") { // 本机命令方式
    const env = getDefaultEnvironment(); // 取 SDK 默认的安全环境变量
    for (const name of config.env ?? []) { // 遍历配置里声明要传递的变量名
      const value = process.env[name]; // 从本机环境读值
      if (value !== undefined) env[name] = value; // 有值才加入（值不进配置文件）
    }
    return new StdioClientTransport({ command: config.command, args: config.args, env, stderr: "ignore", maxBufferSize: 2_000_000 }); // 启动程序，忽略stderr，缓冲上限2MB
  }
  const token = config.tokenEnv ? process.env[config.tokenEnv] : undefined; // HTTP 方式：从环境变量读令牌
  if (config.tokenEnv && !token) throw new Error("启动环境中没有设置「" + config.tokenEnv + "」。"); // 声明了变量却没值→报错
  // redirect 设为 error，避免认证头被转发到其他地址；DELETE 用于结束会话，超时更短。
  return new StreamableHTTPClientTransport(new URL(config.url), { // 创建 HTTP 传输
    requestInit: { headers: token ? { Authorization: "Bearer " + token } : {}, redirect: "error" }, // 有令牌加认证头；禁止重定向
    fetch: async (input, init) => {
      const timeout = AbortSignal.timeout(init?.method === "DELETE" ? 2_500 : 32_000); // DELETE（结束会话）2.5秒，其余32秒
      const response = await fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new ToolFault("denied", "工具权限不足。");
      }
      if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
        const header = response.headers.get("retry-after")?.trim();
        const delay = header && /^\d+$/.test(header) ? Number(header) * 1000 : Math.max(0, Date.parse(header ?? "") - Date.now()) || 0;
        await response.body?.cancel().catch(() => undefined);
        throw new ToolFault("transient", "MCP HTTP " + response.status, delay);
      }
      return response;
    },
  });
}

// 连接与列举工具共用一个截止时间。单个服务不可用时，返回该服务的检查结果，其他连接仍可继续。
async function connect(config: McpServerConfig, signal: AbortSignal, timeout: number) { // 入参：配置、取消信号、超时
  const check: McpServerCheck = { id: config.id, tools: [] }; // 初始化检查结果
  const service = createHash("sha256").update(JSON.stringify({ ...config, tools: undefined })).digest("hex");
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  let permit: ReturnType<typeof acquireService> | undefined;
  let transport: ReturnType<typeof transportFor>; // 传输层变量
  try {
    deadline.throwIfAborted();
    permit = acquireService("discovery/" + service);
    transport = transportFor(config); // 创建传输层
  } catch (error) {
    permit?.release("failed");
    check.error = error instanceof Error ? error.message : "无法读取连接设置。"; // 创建失败→记录错误
    return { config, check }; // 提前返回（无 client）
  }
  const client = new Client({ name: "local-coding-agent", version: "0.1.0" }, { listMaxPages: 8 }); // 创建 MCP 客户端，列举最多8页
  const close = async () => { // 关闭连接的清理函数
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) { // HTTP 且有会话
      await transport.terminateSession().catch(() => undefined); // 先结束会话（失败忽略）
    }
    await client.close().catch(() => undefined); // 再关客户端（失败忽略）
  };
  try {
    await client.connect(transport, { signal: deadline, timeout }); // 连接服务
    const { tools } = await client.listTools(undefined, { signal: deadline, timeout }); // 列举工具
    permit.release();
    return { config, check, close, client, tools, service };
  } catch (error) {
    const fault = classify(error, deadline);
    permit.recordRetryAfter(fault.retryAfterMs);
    permit.release(fault.kind);
    await close(); // 失败→清理连接
    check.error = config.transport === "stdio" // 按连接方式给排查提示
      ? "无法读取工具列表。请检查启动命令、参数和 MCP 服务输出。"
      : "无法读取工具列表。请检查 Streamable HTTP 地址、认证和服务状态。";
    return { config, check }; // 返回带错误的检查结果
  }
}

// ★ 把远程工具包装成 Agent 能调用的函数。执行前按服务声明的 JSON Schema 校验参数
// （Ajv 是 JSON Schema 校验库），不合格直接打回，让模型下轮纠正；
// 调用结果整理成一段文本回填给模型，出错/超时返回可读原因而不是崩溃。
function remoteTool(client: Client, id: string, service: string, tool: McpTool, validate: ValidateFunction, parameters: Record<string, unknown>): RemoteTool {
  const label = "MCP · " + id + "/" + tool.name; // 界面显示名
  return {
    label, // 显示名
    service,
    readOnly: tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true,
    definition: { type: "function", function: { // 发给模型的说明书
      name: modelName(id, tool.name), description: ("[MCP " + id + "] " + (tool.description || tool.name)).slice(0, 700), parameters, // 防冲突名+描述(截700字)+参数Schema
    } },
    async execute(input, signal) { // 执行函数：入参是模型给的参数 + 取消信号
      if (!input || typeof input !== "object" || Array.isArray(input) || !validate(input)) { // 参数必须是对象且通过Schema校验
        const issue = validate.errors?.[0]; // 取第一条校验错误
        throw new ToolFault("invalid", "参数不符合 MCP 工具定义。" + (issue ? ` ${issue.instancePath || "/"} ${issue.message ?? ""}` : ""));
      }
      try {
        const result = await client.callTool({ name: tool.name, arguments: input as Record<string, unknown> }, { // 用原始工具名调用服务
          signal, timeout: 30_000, toolDefinition: tool, // 取消信号、30秒超时、工具定义
        });
        // 文本、资源和结构化数据合并为一段文字；超过一万字符时截断，避免占满上下文。
        const content = result.content.map((item) => { // 把各类返回内容转成文本
          if (item.type === "text") return item.text; // 文本项直接取
          if (item.type === "resource" && "text" in item.resource) return item.resource.text; // 资源项取其文本
          return "[MCP 返回了 " + item.type + " 内容]"; // 其他类型占位说明
        }).join("\n"); // 逐行拼接
        const data = result.structuredContent && JSON.stringify(result.structuredContent); // 结构化数据转JSON
        const text = [content, data].filter(Boolean).join("\n") || "MCP 工具未返回文本。"; // 合并；全空则占位
        return { ok: !result.isError, text: text.length > 10_000 ? text.slice(0, 10_000) + "\n…输出已截断。" : text }; // 成败取isError反；超1万字符截断
      } catch (error) {
        const fault = classify(error, signal);
        throw fault.kind === "failed" ? new ToolFault("unknown", "MCP 服务未返回可确认的结果。") : fault;
      }
    },
  };
}

// ★ 对外入口：连接所有配置的服务并收集可用工具。inspect=true 是设置页"检查连接"（列候选即可）；
// 正式运行时只有白名单内、且通过容量检查（单工具 Schema ≤8K 字符、总预算 32K、总数 ≤24）的工具
// 会交给模型。单个服务挂了不影响其他服务，错误记在各自的检查结果里。
export async function openMcpTools(configs: McpServerConfig[], signal: AbortSignal, inspect = false, timeout = 12_000) { // 入参：配置数组、信号、是否仅检查、超时
  const connections = await Promise.all(configs.filter(({ tools }) => inspect || tools.length > 0).map((config) => connect(config, signal, timeout))); // 并发连接（检查模式连全部，运行模式只连有白名单的）
  const tools = new Map<string, RemoteTool>(); // 收集可用工具：名→包装对象
  let remaining = schemaBudget; // 剩余Schema字符预算
  for (const connection of connections) { // 遍历每个连接
    if (!connection.client || !connection.tools) continue; // 连接失败→跳过
    const { config, check, client, service } = connection;
    const allowed = new Set(config.tools); // 白名单集合
    for (const tool of connection.tools) { // 遍历该服务的工具
      const choice = { name: tool.name, enabled: false }; // 候选项（默认未启用）
      if (check.tools.length < 100) check.tools.push(choice); // 检查结果最多列100个候选
      if (tools.size >= toolLimit || (!allowed.has("*") && !allowed.has(tool.name))) continue; // 超总数 或 不在白名单→跳过
      const { $schema, ...parameters } = tool.inputSchema; // 分离$schema声明，剩下是参数Schema
      const size = JSON.stringify(parameters).length; // 计算Schema字符数
      if (size > perToolSchemaLimit || size > remaining) continue; // 超单工具上限 或 超剩余预算→跳过
      try {
        // 按工具声明的 JSON Schema 版本选择校验器。无法编译的工具会被跳过。
        const validator = typeof $schema === "string" && $schema.includes("2020-12") ? draft2020 : draft7; // 选校验器版本
        const validate = validator.compile(tool.inputSchema); // 编译Schema成校验函数
        const remote = remoteTool(client, config.id, service, tool, validate, parameters);
        const name = remote.definition.function.name; // 取防冲突名
        if (tools.has(name)) continue; // 重名→跳过
        tools.set(name, remote); // 收入工具表
        remaining -= size; // 扣减预算
        choice.enabled = true; // 标记该候选已启用
      } catch {
        continue; // 编译失败→跳过该工具
      }
    }
  }
  return { tools, checks: connections.map(({ check }) => check), close: () => Promise.all(connections.map(({ close }) => close?.())) }; // 返回工具表、各服务检查结果、统一关闭函数
}
