import { setTimeout as sleep } from "node:timers/promises";
import type { ToolResult } from "./model";
import type { ToolAttempt, ToolFailureKind } from "./types";

export class ToolFault extends Error {
  readonly kind: ToolFailureKind;
  readonly retryAfterMs: number;
  constructor(kind: ToolFailureKind, message: string, retryAfterMs = 0) {
    super(message);
    this.kind = kind;
    this.retryAfterMs = retryAfterMs;
  }
}

export function classify(error: unknown, signal: AbortSignal): ToolFault {
  if (signal.aborted) {
    return signal.reason?.name === "TimeoutError" ? new ToolFault("timeout", "工具调用超时。") : new ToolFault("cancelled", "工具已中断。");
  }
  if (error instanceof ToolFault) return error;
  const issue = error as { name?: string; code?: string | number; cause?: unknown; status?: number } | null;
  if (issue?.cause && issue.cause !== error && issue.cause instanceof Error) return classify(issue.cause, signal);
  if (issue?.name === "TimeoutError" || issue?.code === "ETIMEDOUT" || issue?.code === "REQUEST_TIMEOUT" || issue?.code === -32001) return new ToolFault("timeout", "工具调用超时。");
  if (issue?.name === "ZodError" || issue?.code === -32602) return new ToolFault("invalid", error instanceof Error ? error.message : "工具参数无效。");
  if (issue?.name === "UnauthorizedError" || issue?.status === 403 || issue?.status === 401 || ["EPERM", "EACCES"].includes(String(issue?.code))) return new ToolFault("denied", "工具权限不足。");
  if (["ECONNRESET", "EPIPE", "ECONNREFUSED", "EAI_AGAIN", "UND_ERR_SOCKET", "EBUSY", "CONNECTION_CLOSED"].includes(String(issue?.code))) {
    return new ToolFault("transient", "工具暂时不可用。");
  }
  return new ToolFault("failed", error instanceof Error ? error.message : "工具执行失败。");
}

// 每个服务独立限流。熔断期间拒绝新调用，冷却后只允许一个探测请求。
type Gate = { active: number; failures: number; reopenAt: number; throttleUntil: number; generation: number; lastUsed: number };
const services = new Map<string, Gate>();
export function acquireService(key: string) {
  const now = Date.now();
  for (const [name, state] of services) if (!state.active && state.throttleUntil <= now && now - state.lastUsed > 300_000) services.delete(name);
  const state = services.get(key) ?? { active: 0, failures: 0, reopenAt: 0, throttleUntil: 0, generation: 0, lastUsed: now };
  services.set(key, state);
  if (state.throttleUntil > now) throw new ToolFault("busy", "MCP 服务要求稍后重试。");
  const probe = state.reopenAt > 0;
  if (state.reopenAt > now || (probe && state.active)) throw new ToolFault("circuit-open", "该 MCP 服务暂时熔断。");
  if (state.active >= 2) throw new ToolFault("busy", "该 MCP 服务已达到并发上限。");
  state.active++;
  const generation = state.generation;
  const cooldown = () => Math.max(0, state.throttleUntil - Date.now());
  const release = (failure?: ToolFailureKind) => {
    state.active--;
    state.lastUsed = Date.now();
    if (generation !== state.generation || failure === "cancelled" || failure === "invalid") return;
    if (failure === "timeout" || failure === "transient") {
      if (++state.failures >= 3 || probe) {
        state.reopenAt = Date.now() + 30_000;
        state.generation++;
      }
    } else {
      state.failures = 0;
      state.reopenAt = 0;
    }
  };
  return {
    release,
    cooldown,
    recordRetryAfter(ms: number) {
      if (ms > 0) state.throttleUntil = Math.max(state.throttleUntil, Date.now() + ms);
    },
    checkRetry() {
      if (probe || generation !== state.generation) throw new ToolFault("circuit-open", "该 MCP 服务暂时熔断。");
    },
    probe,
  };
}

type Policy = {
  signal: AbortSignal; deadline: number; timeoutMs: number; readonly: boolean; service?: string;
  onRetry: (delayMs: number, failure: ToolFailureKind) => Promise<void>;
};
export type DispatchedResult = ToolResult & { attempts: ToolAttempt[]; failure?: ToolFailureKind; uncertain?: boolean };

// SDK 和文件读取都收到同一个取消信号。即使外部适配器迟迟没有返回，调度器也能按时收尾。
async function untilAbort(operation: Promise<ToolResult>, signal: AbortSignal) {
  let abort = () => {};
  const stopped = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    return await Promise.race([operation, stopped]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function dispatchTool(policy: Policy, execute: (signal: AbortSignal) => Promise<ToolResult>): Promise<DispatchedResult> {
  const attempts: ToolAttempt[] = [];
  let permit: ReturnType<typeof acquireService> | undefined;
  let failure: ToolFailureKind | undefined;
  let inFlight = false;
  try {
    policy.signal.throwIfAborted();
    if (policy.service) permit = acquireService(policy.service);
    for (;;) {
      const remaining = policy.deadline - Date.now();
      if (remaining <= 0) throw new ToolFault("timeout", "工具调用预算已用完。");
      const signal = AbortSignal.any([policy.signal, AbortSignal.timeout(Math.min(remaining, policy.timeoutMs))]);
      signal.throwIfAborted();
      const start = Date.now();
      let fault: ToolFault;
      try {
        inFlight = true;
        const operation = execute(signal);
        const result = policy.readonly || policy.service ? await untilAbort(operation, signal) : await operation;
        inFlight = false;
        failure = result.ok ? undefined : result.failure ?? "failed";
        attempts.push({ durationMs: Date.now() - start, failure });
        return { ...result, attempts, failure };
      } catch (error) {
        fault = classify(error, signal);
        permit?.recordRetryAfter(fault.retryAfterMs);
        attempts.push({ durationMs: Date.now() - start, failure: fault.kind });
      }
      if (!policy.readonly || permit?.probe || !["timeout", "transient"].includes(fault.kind) || attempts.length >= 3) throw fault;
      inFlight = false;
      permit?.checkRetry();
      let delay = Math.max(permit?.cooldown() ?? 0, fault.retryAfterMs, Math.ceil(Math.random() * 350 * 2 ** (attempts.length - 1)));
      if (Date.now() + delay + 250 >= policy.deadline) throw fault;
      await policy.onRetry(delay, fault.kind);
      while (delay > 0) {
        if (Date.now() + delay + 250 >= policy.deadline) throw fault;
        await sleep(delay, undefined, { signal: policy.signal });
        permit?.checkRetry();
        delay = permit?.cooldown() ?? 0;
      }
    }
  } catch (error) {
    const fault = classify(error, policy.signal);
    failure = fault.kind;
    const uncertain = inFlight && !policy.readonly && ["timeout", "transient", "cancelled", "unknown"].includes(failure);
    return { ok: false, text: fault.message, attempts, failure, uncertain };
  } finally {
    permit?.release(failure);
  }
}
