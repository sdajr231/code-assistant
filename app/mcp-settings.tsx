"use client";

import { Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { useLanguage } from "./language";
import type { McpServerCheck, McpServerConfig } from "@/lib/types";

// 一个输入框对应一个命令参数或环境变量名，含空格的值也会作为同一项传给后端。
function ParameterList({ label, values, limit, multiline = false, onChange }: {
  label: string; values: string[]; limit: number; multiline?: boolean; onChange: (values: string[]) => void;
}) {
  const { t } = useLanguage();
  return <div className="mcp-parameters">
    {values.map((value, index) => {
      const name = t(label) + " " + (index + 1);
      const change = (next: string) => onChange(values.map((entry, i) => i === index ? next : entry));
      return <div className="mcp-parameter settings-field" key={index}>
        {multiline ? <textarea rows={1} aria-label={name} placeholder={name} value={value} maxLength={2000}
          spellCheck={false} onChange={(event) => change(event.target.value)} />
          : <input aria-label={name} placeholder={t("例如 SERVICE_API_KEY")} value={value} maxLength={128}
            spellCheck={false} onChange={(event) => change(event.target.value)} />}
        <button type="button" className="icon-button" aria-label={t("移除") + name}
          onClick={() => onChange(values.filter((_, i) => i !== index))}><Trash2 size={15} /></button>
      </div>;
    })}
    <button className="settings-cancel mcp-button" type="button" disabled={values.length >= limit}
      onClick={() => onChange([...values, ""])}><Plus size={14} /> {t("添加")}{t(label)}</button>
  </div>;
}

// 表单编辑的是待保存的服务配置。检查连接可以先预览服务提供的工具，再决定开放哪些。
export function McpSettings({ servers, locked, onChange, onCheck }: {
  servers: McpServerConfig[]; locked: boolean;
  onChange: (servers: McpServerConfig[]) => void;
  onCheck: (server: McpServerConfig) => Promise<McpServerCheck>;
}) {
  const { t } = useLanguage();
  const [checks, setChecks] = useState<Record<number, McpServerCheck | undefined>>({});
  const [checking, setChecking] = useState<number | null>(null);

  // 连接参数一旦改变，旧的工具检查结果可能已失效；仅更改勾选项时仍可沿用该结果。
  function edit(index: number, next: McpServerConfig, keepTools = false) {
    onChange(servers.map((server, i) => i === index ? next : server));
    if (!keepTools) setChecks((current) => ({ ...current, [index]: undefined }));
  }

  // 新服务默认 HTTP 方式，名称自动取不重复的 mcp-序号。
  function add() {
    let number = 1;
    while (servers.some(({ id }) => id === `mcp-${number}`)) number++;
    onChange([...servers, { id: `mcp-${number}`, tools: [], transport: "http", url: "" }]);
  }

  // 检查连接把当前草稿发给后端试连，结果只留在本页；保存设置后才对会话生效。
  async function check(index: number, server: McpServerConfig) {
    if (locked) return;
    setChecking(index);
    try {
      const result = await onCheck(server);
      setChecks((current) => ({ ...current, [index]: result }));
    } catch (error) {
      const result = { id: server.id, tools: [], error: error instanceof Error ? error.message : "无法检查连接。" };
      setChecks((current) => ({ ...current, [index]: result }));
    } finally {
      setChecking(null);
    }
  }

  return <fieldset className="settings-group extension-group" disabled={locked}>
    <div className="extension-heading">
      <div><h3>{t("MCP 服务")}</h3><p className="settings-hint">{t("给 Agent 接入外部工具，例如工单查询或知识库。")}</p></div>
      <button className="settings-cancel mcp-button" type="button" disabled={servers.length >= 6} onClick={add}>
        <Plus size={15} /> {t("添加服务")}
      </button>
    </div>
    {servers.length === 0 ? <p className="extension-empty">{t("还没有连接 MCP 服务。有服务网址或启动命令时，点「添加服务」。")}</p> : null}
    {servers.map((server, index) => {
      const result = checks[index];
      // 候选工具来自最近一次检查；已保存的勾选即使不在候选里也保留，「*」表示开放全部。
      const tools = [...new Set([...(result?.tools ?? []).map(({ name }) => name), ...server.tools.filter((name) => name !== "*")])];
      const allTools = server.tools.includes("*");
      const label = server.id || t("服务") + " " + (index + 1);
      return <section className="mcp-card" key={index} aria-label={label}>
        <div className="mcp-card-fields">
          <label className="settings-field">{t("服务名称（英文）")}
            <input value={server.id} maxLength={24} spellCheck={false} autoCapitalize="none" placeholder={t("例如 docs")}
              onChange={(event) => edit(index, { ...server, id: event.target.value })} />
          </label>
          <label className="settings-field">{t("连接方式")}
            <select value={server.transport} onChange={(event) => {
              const { id } = server;
              edit(index, event.target.value === "http" ? { id, tools: [], transport: "http", url: "" }
                : { id, tools: [], transport: "stdio", command: "", args: [] });
            }}>
              <option value="http">{t("已有服务网址")}</option>
              <option value="stdio">{t("在本机用命令启动")}</option>
            </select>
          </label>
          <button className="icon-button mcp-remove" type="button" aria-label={t("移除 ") + label} title={t("移除服务")} onClick={() => {
            onChange(servers.filter((_, i) => index !== i));
            setChecks({});
          }}><Trash2 size={16} /></button>
        </div>
        {server.transport === "http" ? <label className="settings-field">{t("MCP 服务网址")}
          <input value={server.url} maxLength={2000} spellCheck={false} placeholder="https://example.com/mcp"
            onChange={(event) => edit(index, { ...server, url: event.target.value, tools: [] })} />
        </label> : <>
          <label className="settings-field">{t("启动命令")}
            <input value={server.command} maxLength={600} spellCheck={false} placeholder={t("例如 npx 或 node")}
              onChange={(event) => edit(index, { ...server, command: event.target.value, tools: [] })} />
          </label>
          <ParameterList label="命令参数" values={server.args ?? []} limit={32} multiline
            onChange={(args) => edit(index, { ...server, args, tools: [] })} />
          <p className="settings-hint">{t("例如服务给出 npx -y 包名，命令填 npx，再分别添加 -y 和包名。检查连接会在本机运行这条命令。")}</p>
        </>}
        <details className="extension-details">
          <summary>{t("连接认证与环境变量")}</summary>
          {server.transport === "http" ? <label className="settings-field">{t("令牌所在的环境变量（选填）")}
            <input value={server.tokenEnv ?? ""} maxLength={128} spellCheck={false} placeholder={t("例如 MCP_TOKEN")}
              onChange={(event) => edit(index, { ...server, tokenEnv: event.target.value || undefined, tools: [] })} />
            <small>{t("这里填写变量名，令牌值放在本机的 .env.local 或启动环境里。")}</small>
          </label> : <ParameterList label="环境变量名" values={server.env ?? []} limit={24}
            onChange={(env) => edit(index, { ...server, env, tools: [] })} />}
        </details>
        <div className="settings-index-actions">
          <button className="settings-cancel" type="button"
            disabled={!server.id.trim() || !(server.transport === "http" ? server.url.trim() : server.command.trim())}
            onClick={() => void check(index, server)}>{checking === index ? t("正在检查连接…") : t("检查连接")}</button>
        </div>
        {result?.error ? <p className="extension-error" role="alert">{t(result.error)}</p> : result ? <p className="settings-hint" role="status">
          {result.tools.length ? t("连接成功。勾选要交给 Agent 使用的工具，再保存设置。") : t("连接成功。服务没有提供工具。")}
        </p> : null}
        {allTools ? <label className="settings-checkbox">
          <input type="checkbox" checked onChange={() => edit(index, { ...server, tools: [] }, true)} />{t("开放全部工具")}
        </label> : null}
        {tools.length ? <div className="mcp-tool-list" role="group" aria-label={t("${name}的可用工具", { name: label })}>
          {tools.map((name) => <label className="settings-checkbox" key={name}>
            <input type="checkbox" checked={allTools || server.tools.includes(name)}
              disabled={allTools || !server.tools.includes(name) && server.tools.length >= 24}
              onChange={(event) => edit(index, { ...server, tools: event.target.checked
                ? [...server.tools, name] : server.tools.filter((entry) => entry !== name) }, true)} />{name}
          </label>)}
        </div> : null}
      </section>;
    })}
  </fieldset>;
}
