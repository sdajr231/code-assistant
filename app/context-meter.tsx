"use client";

import { useLanguage } from "./language";
import type { ContextUsage } from "@/lib/types";

// 输入框旁的小表只描述最近一次模型请求的用量；usage 中同时保存了当次请求使用的模型上限。
export function ContextMeter({ usage, limit, onConfigure }: {
  usage?: ContextUsage; limit: number | null; onConfigure: () => void;
}) {
  const { language, t } = useLanguage();
  const numbers = new Intl.NumberFormat(language);
  // 有用量记录时以该次请求保存的上限为准；还没有用量时显示设置里的上限。
  const windowTokens = usage ? usage.limitTokens : limit;
  const used = usage ? usage.inputTokens + (usage.outputTokens ?? 0) : undefined;
  const ratio = windowTokens && used !== undefined ? Math.min(100, used / windowTokens * 100) : undefined;
  const percent = ratio === undefined ? undefined : String(Math.floor(ratio * 10) / 10) + "%";
  // 进度条最多画满 100%，详情仍保留剩余量的正负号，可以显示估算超出了多少 Token。
  const headroom = windowTokens && used !== undefined ? windowTokens - used : undefined;

  return <details className="context-meter">
    <summary aria-label={t("上下文使用量") + (percent ? " · " + (usage?.source === "estimate" ? "~" : "") + percent : "")}>
      <span>{t("上下文")}</span>
      <span className="context-track" aria-hidden="true"><span className={ratio !== undefined && ratio >= 85 ? "is-near-limit" : ""}
        style={{ width: percent ?? "0%" }} /></span>
      {percent ? <span>{usage?.source === "estimate" ? "~" : ""}{percent}</span> : null}
    </summary>
    <div className="context-details">
      <strong>{t("最近一次模型请求")}</strong>
      {usage ? <p>{usage.model} · {t(usage.source === "provider" ? "供应商计数" : "估算")}</p>
        : <p>{t("发送消息后即可查看用量。")}</p>}
      <dl>
        {usage ? <><dt>{t("输入")}</dt><dd>{numbers.format(usage.inputTokens)}</dd></> : null}
        {usage?.outputTokens !== undefined ? <><dt>{t("输出")}</dt><dd>{numbers.format(usage.outputTokens)}</dd></> : null}
        <dt>{t("模型上限")}</dt><dd>{windowTokens ? numbers.format(windowTokens) : t("未知")}</dd>
        {headroom !== undefined ? <><dt>{t(headroom < 0 ? "超出上限" : "剩余空间")}</dt>
          <dd>{usage?.source === "estimate" ? "~" : ""}{numbers.format(Math.abs(headroom))}</dd></> : null}
      </dl>
      {usage && usage.outputTokens === undefined ? <p>{t("当前仅统计输入 Token。")}</p> : null}
      {usage ? <p>{t("单位为 Token。下一次请求的用量会随对话和工具结果变化。")}</p> : null}
      {limit === null ? <button type="button" className="source-button" onClick={onConfigure}>{t("设置上下文上限")}</button>
        : usage && limit !== usage.limitTokens ? <p>{t("新上限会用于下一次请求。")}</p> : null}
    </div>
  </details>;
}
