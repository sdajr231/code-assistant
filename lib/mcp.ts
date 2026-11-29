import { createHash } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/client/stdio";
import Ajv, { type ValidateFunction } from "ajv";
import Ajv2020 from "ajv/dist/2020.js";
import type { ModelTool, ToolResult } from "./model";
import type { McpServerCheck, McpServerConfig } from "./types";

type McpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];
type RemoteTool = { definition: ModelTool; label: string; execute: (input: unknown, signal: AbortSignal) => Promise<ToolResult> };

const schemaOptions = { strict: false, validateFormats: false, addUsedSchema: false };
const draft7 = new Ajv(schemaOptions);
const draft2020 = new Ajv2020(schemaOptions);
const toolLimit = 24;
const perToolSchemaLimit = 8_000;
const schemaBudget = 32_000;

function modelName(id: string, name: string) {
  const prefix = "mcp__" + id + "__";
  if (/^[A-Za-z0-9_-]+$/.test(name) && prefix.length + name.length <= 64) return prefix + name;
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 12);
  const short = name.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 51 - prefix.length);
  return prefix + short + "_" + digest;
}

function transportFor(config: McpServerConfig) {
  if (config.transport === "stdio") {
    const env = getDefaultEnvironment();
    for (const name of config.env ?? []) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    return new StdioClientTransport({ command: config.command, args: config.args, env, stderr: "ignore", maxBufferSize: 2_000_000 });
  }
  const token = config.tokenEnv ? process.env[config.tokenEnv] : undefined;
  if (config.tokenEnv && !token) throw new Error("启动环境中没有设置「" + config.tokenEnv + "」。");
  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: { headers: token ? { Authorization: "Bearer " + token } : {}, redirect: "error" },
    fetch: (input, init) => {
      const timeout = AbortSignal.timeout(init?.method === "DELETE" ? 2_500 : 32_000);
      return fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    },
  });
}

async function connect(config: McpServerConfig, signal: AbortSignal, timeout: number) {
  const check: McpServerCheck = { id: config.id, tools: [] };
  let transport: ReturnType<typeof transportFor>;
  try {
    transport = transportFor(config);
  } catch (error) {
    check.error = error instanceof Error ? error.message : "无法读取连接设置。";
    return { config, check };
  }
  const client = new Client({ name: "local-coding-agent", version: "0.1.0" }, { listMaxPages: 8 });
  const close = async () => {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      await transport.terminateSession().catch(() => undefined);
    }
    await client.close().catch(() => undefined);
  };
  try {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    await client.connect(transport, { signal: deadline, timeout });
    const { tools } = await client.listTools(undefined, { signal: deadline, timeout });
    return { config, check, close, client, tools };
  } catch {
    await close();
    check.error = config.transport === "stdio"
      ? "无法读取工具列表。请检查启动命令、参数和 MCP 服务输出。"
      : "无法读取工具列表。请检查 Streamable HTTP 地址、认证和服务状态。";
    return { config, check };
  }
}

function remoteTool(client: Client, id: string, tool: McpTool, validate: ValidateFunction, parameters: Record<string, unknown>): RemoteTool {
  const label = "MCP · " + id + "/" + tool.name;
  return {
    label,
    definition: { type: "function", function: {
      name: modelName(id, tool.name), description: ("[MCP " + id + "] " + (tool.description || tool.name)).slice(0, 700), parameters,
    } },
    async execute(input, signal) {
      if (!input || typeof input !== "object" || Array.isArray(input) || !validate(input)) {
        const issue = validate.errors?.[0];
        return { ok: false, text: "参数不符合 MCP 工具定义。" + (issue ? ` ${issue.instancePath || "/"} ${issue.message ?? ""}` : "") };
      }
      try {
        const result = await client.callTool({ name: tool.name, arguments: input as Record<string, unknown> }, {
          signal, timeout: 30_000, toolDefinition: tool,
        });
        const content = result.content.map((item) => {
          if (item.type === "text") return item.text;
          if (item.type === "resource" && "text" in item.resource) return item.resource.text;
          return "[MCP 返回了 " + item.type + " 内容]";
        }).join("\n");
        const data = result.structuredContent && JSON.stringify(result.structuredContent);
        const text = [content, data].filter(Boolean).join("\n") || "MCP 工具未返回文本。";
        return { ok: !result.isError, text: text.length > 10_000 ? text.slice(0, 10_000) + "\n…输出已截断。" : text };
      } catch {
        signal.throwIfAborted();
        return { ok: false, text: "MCP 工具调用失败或超时。请检查服务状态。" };
      }
    },
  };
}

export async function openMcpTools(configs: McpServerConfig[], signal: AbortSignal, inspect = false, timeout = 12_000) {
  const connections = await Promise.all(configs.filter(({ tools }) => inspect || tools.length > 0).map((config) => connect(config, signal, timeout)));
  const tools = new Map<string, RemoteTool>();
  let remaining = schemaBudget;
  for (const connection of connections) {
    if (!connection.client || !connection.tools) continue;
    const { config, check, client } = connection;
    const allowed = new Set(config.tools);
    for (const tool of connection.tools) {
      const choice = { name: tool.name, enabled: false };
      if (check.tools.length < 100) check.tools.push(choice);
      if (tools.size >= toolLimit || (!allowed.has("*") && !allowed.has(tool.name))) continue;
      const { $schema, ...parameters } = tool.inputSchema;
      const size = JSON.stringify(parameters).length;
      if (size > perToolSchemaLimit || size > remaining) continue;
      try {
        const validator = typeof $schema === "string" && $schema.includes("2020-12") ? draft2020 : draft7;
        const validate = validator.compile(tool.inputSchema);
        const remote = remoteTool(client, config.id, tool, validate, parameters);
        const name = remote.definition.function.name;
        if (tools.has(name)) continue;
        tools.set(name, remote);
        remaining -= size;
        choice.enabled = true;
      } catch {
        continue;
      }
    }
  }
  return { tools, checks: connections.map(({ check }) => check), close: () => Promise.all(connections.map(({ close }) => close?.())) };
}
