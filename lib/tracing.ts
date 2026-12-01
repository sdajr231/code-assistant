import { AgentAddress, Client, RunTree } from "langsmith";
import { withRunTree } from "langsmith/traceable";
import type { LangSmithSettings } from "./settings";
import type { RunStatus, WorkspaceKind } from "./types";

type TraceFields = Record<string, string | number | boolean | undefined | object>;
type AgentTrace = {
  root: RunTree;
  delivery: { accepted: boolean; error?: unknown };
};

// 启用 LangSmith 时，每一轮建一条根记录；模型、检索和工具调用挂在它下面，方便按步骤查看耗时。
export function createAgentTrace(settings: LangSmithSettings | undefined, sessionId: string, workspace: WorkspaceKind): AgentTrace | undefined {
  if (!settings?.enabled || !settings.apiKey || !settings.agentId) return;
  const delivery: AgentTrace["delivery"] = { accepted: false };
  const client = new Client({
    apiKey: settings.apiKey,
    apiUrl: settings.region === "eu" ? "https://eu.api.smith.langchain.com" : "https://api.smith.langchain.com",
    workspaceId: settings.workspaceId || undefined,
    tracingMode: "langsmith",
    timeout_ms: 5_000,
    callerOptions: { maxRetries: 0 },
    fetchOptions: { redirect: "error" },
    // 拦截上传响应：只有 /runs/multipart 被确认接收才算成功；403 时区分缺工作区还是权限不足。
    fetchImplementation: async (input, init) => {
      try {
        const response = await fetch(input, init);
        const url = input instanceof Request ? input.url : String(input);
        if (new URL(url).pathname !== "/runs/multipart") return response;
        if (response.ok) {
          delivery.accepted = true;
          return response;
        }
        const body = response.status === 403 ? await response.json().catch(() => null) : null;
        const hint = body?.error === "org_scoped_key_requires_workspace" ? "requires_workspace" : "upload_rejected";
        delivery.error = Object.assign(new Error(hint), { status: response.status });
        if (!response.bodyUsed) void response.body?.cancel().catch(() => undefined);
        return new Response(hint, { status: response.status });
      } catch (error) {
        delivery.error = error;
        throw new Error("LangSmith connection failed.");
      }
    },
    hideInputs: true,
    omitTracedRuntimeInfo: true,
  });
  const root = new RunTree({
    name: "agent.turn",
    run_type: "chain",
    address: new AgentAddress(settings.agentId, settings.environment),
    client,
    metadata: { thread_id: sessionId, workspace },
  });
  return { root, delivery };
}

// 托管 SDK 调用时关闭自动追踪，只由本项目挑选要发送到 LangSmith 的字段。
export function withoutAutomaticTracing<T>(operation: () => Promise<T>) {
  return withRunTree(new RunTree({ name: "local", project_name: "local", tracingEnabled: false }), operation);
}

// operation 产生真正的结果，summarize 挑出追踪所需信息。调用方仍能拿到原始结果。
export async function traceOperation<T>(
  root: RunTree | undefined,
  name: string,
  kind: "tool" | "retriever" | "llm",
  operation: () => Promise<T>,
  summarize: (result: T) => TraceFields,
  metadata?: TraceFields,
) {
  if (!root) return operation();
  const child = root.createChild({ name, run_type: kind, metadata });
  try {
    const result = await operation();
    const metrics = summarize(result);
    await child.end(metrics, metrics.ok === false ? "operation_failed" : undefined);
    return result;
  } catch (error) {
    await child.end({}, "operation_failed");
    throw error;
  }
}

// 一次提交本轮的根记录和子步骤，并检查服务端是否确认接收，再向页面报告上传状态。
export async function uploadAgentTrace(trace: AgentTrace, outcome: RunStatus) {
  const { root, delivery } = trace;
  delivery.accepted = false;
  delivery.error = undefined;
  await root.end({ outcome }, outcome === "failed" ? "turn_failed" : undefined);
  const runCreates = [root, ...root.child_runs].map((run) => {
    const { child_runs: _children, ...record } = run.toJSON();
    return {
      ...record,
      end_time: run.end_time === undefined ? undefined : new Date(run.end_time).toISOString(),
    };
  });
  // The SDK can resolve after logging a rejected multipart request.
  await root.client.multipartIngestRuns({ runCreates }).catch((error: unknown) => {
    throw delivery.error ?? error;
  });
  if (delivery.error || !delivery.accepted) throw delivery.error ?? new Error("LangSmith did not acknowledge the upload.");
}

export function langSmithUploadError(error: unknown) {
  const detail = error instanceof Error ? error.message : "";
  const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
    ? error.status : Number(detail.match(/Received status \[(\d{3})\]/)?.[1]);
  if (status === 401) return "HTTP 401，检查 LangSmith 密钥和数据地区。";
  if (status === 403 && /workspace specification|requires_workspace/i.test(detail)) {
    return "HTTP 403，此密钥需要填写 LangSmith 工作区 ID。";
  }
  if (status === 403) return "HTTP 403，检查密钥是否有目标工作区的追踪写入权限。";
  if (status === 404) return "HTTP 404，确认已在这个工作区登记 Agent，并核对 Agent ID 和环境。";
  if (status === 409) return "HTTP 409，检查目标 Agent 是否已归档。";
  if (status === 400 || status === 422) return `HTTP ${status}，LangSmith 拒绝了追踪数据，请核对 Agent ID、环境和工作区。`;
  if (status === 429) return "HTTP 429，LangSmith 请求达到频率限制，请稍后再试。";
  if (Number.isFinite(status)) return `LangSmith 返回 HTTP ${status}，请稍后再试。`;
  if (error instanceof Error && (error.name === "TimeoutError" || /timed? ?out|timeout/i.test(detail))) {
    return "连接 LangSmith 超时，请检查网络和数据地区。";
  }
  return "未收到 LangSmith 的成功响应，请检查网络和数据地区。";
}
