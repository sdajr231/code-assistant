"use client";

import {
  Activity, ArrowUp, Bot, Check, ChevronDown, CircleAlert, Clipboard, Code2, Download, FileCode2,
  FolderGit2, FolderOpen, FolderPlus, GitBranch, GitCompareArrows, LoaderCircle, Menu, MessageSquare, PanelRight,
  Plus, Search, Settings2, Square, Terminal, Trash2, X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { McpSettings } from "./mcp-settings";
import { stripToolMarkup } from "@/lib/model-text";
import type { AgentEvent, McpServerCheck, McpServerConfig, Project, RepositoryIndex, RunStatus, SessionInfo, Settings, SettingsFields, SettingsView, WorkspaceKind } from "@/lib/types";

const endpoint = "/api/agent";
const starterPrompts = [
  { icon: Search, title: "了解仓库", text: "这个仓库做什么？请读代码后解释核心函数。" },
  { icon: GitCompareArrows, title: "修复一个问题", text: "修复去重函数丢掉空字符串的问题，并运行测试。" },
  { icon: FileCode2, title: "创建文件", text: "帮我创建一份使用说明文档。" },
];
const statusNames: Record<RunStatus, string> = {
  idle: "待发送", running: "运行中", done: "已完成", partial: "待继续", failed: "运行失败", cancelled: "已停止",
};
const settingsTabs = [
  { id: "model", label: "模型服务" },
  { id: "retrieval", label: "PostgreSQL 与仓库检索" },
  { id: "extensions", label: "MCP 与 Skills" },
  { id: "tracing", label: "LangSmith" },
] as const;

type SessionResponse = { session: SessionInfo; events: AgentEvent[] };

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "请求失败，请重试。");
  return data as T;
}

function SettingsDialog({ project, projects, onClose, onSave }: {
  project?: Project; projects: Project[]; onClose: () => void; onSave: (settings: Settings) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const skillFile = useRef<HTMLInputElement>(null);
  const [activeTab, setActiveTab] = useState<(typeof settingsTabs)[number]["id"]>("model");
  const [indexProjectId, setIndexProjectId] = useState(project?.kind === "git" ? project.id : "");
  const [settings, setSettings] = useState<SettingsView | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [databaseUrl, setDatabaseUrl] = useState("");
  const [clearDatabaseUrl, setClearDatabaseUrl] = useState(false);
  const [embeddingsApiKey, setEmbeddingsApiKey] = useState("");
  const [clearEmbeddingsApiKey, setClearEmbeddingsApiKey] = useState(false);
  const [langSmithKey, setLangSmithKey] = useState("");
  const [clearLangSmithKey, setClearLangSmithKey] = useState(false);
  const [workingOnExtension, setWorkingOnExtension] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const [dirty, setDirty] = useState(false);
  const locked = saving || indexing || workingOnExtension;
  const gitProjects = projects.filter((item) => item.kind === "git");
  const indexReady = indexProjectId && settings?.hasDatabaseUrl && settings.embeddingsBaseUrl && settings.embeddingsModel;

  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    const controller = new AbortController();
    request<SettingsView>(endpoint + "/settings", { signal: controller.signal })
      .then(setSettings)
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "无法加载设置。");
      });
    return () => controller.abort();
  }, []);

  function change(field: keyof SettingsFields, value: string) {
    setSettings((current) => current ? { ...current, [field]: value } : current);
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!settings || locked) return;
    setSaving(true);
    setError("");
    try {
      const { baseUrl, model, embeddingsBaseUrl, embeddingsModel, langSmith } = settings;
      const reply = await request<SettingsView>(endpoint + "/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl, model, apiKey, clearApiKey,
          databaseUrl, clearDatabaseUrl, embeddingsBaseUrl, embeddingsModel, embeddingsApiKey, clearEmbeddingsApiKey,
          langSmith: { ...langSmith, apiKey: langSmithKey, clearApiKey: clearLangSmithKey },
          mcpServers: settings.mcpServers, projectSkillsEnabled: settings.projectSkillsEnabled,
        }),
      });
      setSettings(reply);
      setApiKey("");
      setClearApiKey(false);
      setDatabaseUrl("");
      setClearDatabaseUrl(false);
      setEmbeddingsApiKey("");
      setClearEmbeddingsApiKey(false);
      setLangSmithKey("");
      setClearLangSmithKey(false);
      setDirty(false);
      setNotice("设置已保存。");
      onSave(reply.summary);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法保存设置。");
    } finally {
      setSaving(false);
    }
  }

  function changeLangSmith(fields: Partial<SettingsView["langSmith"]>) {
    setSettings((current) => current ? { ...current, langSmith: { ...current.langSmith, ...fields } } : current);
  }

  async function repositoryIndex(build: boolean) {
    if (!indexReady || locked || dirty) return;
    setIndexing(true);
    setError("");
    setNotice(build ? "正在读取仓库并生成向量…" : "正在检查仓库索引…");
    try {
      const url = endpoint + "/index?projectId=" + encodeURIComponent(indexProjectId);
      const { index } = await request<{ index: RepositoryIndex | null }>(url, { method: build ? "POST" : "GET" });
      setNotice(index
        ? `提交 ${index.commit.slice(0, 10)} 已索引 ${index.files} 个文件、${index.chunks} 个片段。`
        : "当前提交还没有索引。");
    } catch (failure) {
      setNotice("");
      setError(failure instanceof Error ? failure.message : "仓库索引操作失败。");
    } finally {
      setIndexing(false);
    }
  }

  async function checkMcp(server: McpServerConfig) {
    setWorkingOnExtension(true);
    setError("");
    setNotice("");
    try {
      const { servers } = await request<{ servers: McpServerCheck[] }>(endpoint + "/mcp", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(server),
      });
      if (!servers[0]) throw new Error("服务没有返回检查结果。");
      return servers[0];
    } finally {
      setWorkingOnExtension(false);
    }
  }

  async function importSkill(file: File) {
    setError("");
    setNotice("");
    if (file.size > 96_000) {
      setError("请选择小于 96 KB 的 UTF-8 SKILL.md 文件。");
      return;
    }
    setWorkingOnExtension(true);
    try {
      const { skill } = await request<{ skill: { name: string } }>(endpoint + "/skills", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ document: await file.text() }),
      });
      setNotice("已导入「" + skill.name + "」。回到模型对话，输入 /skill 查看。");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法导入 Skill。");
    } finally {
      setWorkingOnExtension(false);
    }
  }

  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="settings-title" onCancel={(event) => {
    event.preventDefault();
    if (!locked) onClose();
  }}>
    <div className="settings-heading">
      <Settings2 size={20} aria-hidden="true" /><h2 id="settings-title">设置</h2>
      <button className="icon-button" aria-label="关闭设置" onClick={onClose} disabled={locked}><X size={20} /></button>
    </div>
    <div className="settings-tabs" role="tablist" aria-label="设置分类" onKeyDown={(event) => {
      const index = settingsTabs.findIndex(({ id }) => id === activeTab);
      const last = settingsTabs.length - 1;
      const next = event.key === "ArrowRight" ? (index + 1) % settingsTabs.length
        : event.key === "ArrowLeft" ? (index + last) % settingsTabs.length
        : event.key === "Home" ? 0 : event.key === "End" ? last : -1;
      if (next === -1) return;
      event.preventDefault();
      const tab = settingsTabs[next].id;
      setActiveTab(tab);
      event.currentTarget.querySelector<HTMLButtonElement>("#settings-tab-" + tab)?.focus();
    }}>
      {settingsTabs.map(({ id, label }) => <button key={id} type="button" role="tab" id={"settings-tab-" + id}
        aria-controls="settings-panel" aria-selected={activeTab === id} tabIndex={activeTab === id ? 0 : -1}
        onClick={() => setActiveTab(id)}>{label}</button>)}
    </div>
    <form className="settings-form" onChange={() => { setDirty(true); setNotice(""); }} onSubmit={(event) => void save(event)}>
      <div className="settings-body" id="settings-panel" role="tabpanel" aria-labelledby={"settings-tab-" + activeTab}>
        {settings ? <>
          {activeTab === "model" ? <fieldset className="settings-group" disabled={locked}>
            <label className="settings-field">API 地址
              <input value={settings.baseUrl} inputMode="url" maxLength={2000} placeholder="https://api.deepseek.com/v1"
                onChange={(event) => change("baseUrl", event.target.value)} />
              <small>填写模型服务的基础地址，例如 https://api.deepseek.com/v1。</small>
            </label>
            <label className="settings-field">模型名称
              <input value={settings.model} maxLength={200} placeholder="填写服务商提供的模型名称"
                onChange={(event) => change("model", event.target.value)} />
            </label>
            <label className="settings-field">API 密钥
              <input type="password" autoComplete="new-password" value={apiKey} maxLength={8000} disabled={clearApiKey}
                placeholder={settings.hasApiKey ? "已保存密钥，留空继续使用" : "免密钥的服务可以留空"}
                onChange={(event) => setApiKey(event.target.value)} />
            </label>
            {settings.hasApiKey ? <label className="settings-checkbox">
              <input type="checkbox" checked={clearApiKey} onChange={(event) => {
                setClearApiKey(event.target.checked);
                if (event.target.checked) setApiKey("");
              }} />清除已保存的密钥
            </label> : null}
          </fieldset> : null}
          {activeTab === "retrieval" ? <fieldset className="settings-group" disabled={locked}>
            <label className="settings-field">PostgreSQL 连接串
              <input type="password" autoComplete="new-password" value={databaseUrl} maxLength={4000} disabled={clearDatabaseUrl}
                placeholder={settings.hasDatabaseUrl ? "已保存连接串，留空继续使用" : "postgresql://用户名:密码@主机:5432/数据库"}
                onChange={(event) => setDatabaseUrl(event.target.value)} />
            </label>
            {settings.hasDatabaseUrl ? <label className="settings-checkbox">
              <input type="checkbox" checked={clearDatabaseUrl} onChange={(event) => {
                setClearDatabaseUrl(event.target.checked);
                if (event.target.checked) setDatabaseUrl("");
              }} />清除已保存的连接串
            </label> : null}
            <label className="settings-field">向量 API 地址
              <input value={settings.embeddingsBaseUrl} maxLength={2000} inputMode="url" placeholder="填写兼容 Embeddings API 的基础地址"
                onChange={(event) => change("embeddingsBaseUrl", event.target.value)} />
            </label>
            <label className="settings-field">向量模型名称
              <input value={settings.embeddingsModel} maxLength={200} placeholder="填写向量服务商提供的模型名称"
                onChange={(event) => change("embeddingsModel", event.target.value)} />
            </label>
            <label className="settings-field">向量 API 密钥
              <input type="password" autoComplete="new-password" value={embeddingsApiKey} maxLength={8000} disabled={clearEmbeddingsApiKey}
                placeholder={settings.hasEmbeddingsApiKey ? "已保存密钥，留空继续使用" : "免密钥的服务可以留空"}
                onChange={(event) => setEmbeddingsApiKey(event.target.value)} />
            </label>
            {settings.hasEmbeddingsApiKey ? <label className="settings-checkbox">
              <input type="checkbox" checked={clearEmbeddingsApiKey} onChange={(event) => {
                setClearEmbeddingsApiKey(event.target.checked);
                if (event.target.checked) setEmbeddingsApiKey("");
              }} />清除已保存的向量密钥
            </label> : null}
            <label className="settings-field">索引项目
              <select value={indexProjectId} disabled={!gitProjects.length} onChange={(event) => {
                event.stopPropagation();
                setIndexProjectId(event.target.value);
                setNotice("");
                setError("");
              }}>
                <option value="">{gitProjects.length ? "选择一个 Git 项目" : "暂无 Git 项目"}</option>
                {gitProjects.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
              <small>{gitProjects.length ? "索引按项目建立。仓库片段会发送给向量服务，并保存在 PostgreSQL。"
                : "在左侧创建一个关联 Git 仓库的项目后，即可建立索引。"}</small>
            </label>
            <div className="settings-index-actions">
              <button type="button" className="settings-cancel" disabled={!indexReady || dirty} onClick={() => void repositoryIndex(false)}>检查索引</button>
              <button type="button" className="settings-cancel" disabled={!indexReady || dirty} onClick={() => void repositoryIndex(true)}>建立或更新索引</button>
            </div>
          </fieldset> : null}
          {activeTab === "extensions" ? <>
            <McpSettings servers={settings.mcpServers} locked={locked} onCheck={checkMcp} onChange={(mcpServers) => {
              setSettings((current) => current ? { ...current, mcpServers } : current);
              setDirty(true);
              setNotice("");
            }} />
            <fieldset className="settings-group extension-group" disabled={locked}>
              <div className="extension-heading">
                <div><h3>Skills</h3><p className="settings-hint">给 Agent 一份可重复使用的做事步骤，例如怎么审查代码。</p></div>
                <button className="settings-cancel mcp-button" type="button" onClick={() => skillFile.current?.click()}>导入 SKILL.md</button>
                <input ref={skillFile} type="file" hidden accept=".md,text/markdown" onChange={(event) => {
                  event.stopPropagation();
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (file) void importSkill(file);
                }} />
              </div>
              <p className="settings-hint">导入后，在模型对话里发 <code>/skill</code> 查看，或发 <code>/skill 名称 任务</code> 指定使用。</p>
              <details className="extension-details">
                <summary>查看 Skills 存放目录</summary>
                <label className="settings-field">个人 Skills 目录
                  <input readOnly value={settings.skillsDirectory} onFocus={(event) => event.currentTarget.select()} />
                  <small>如果 Skill 还带参考资料或脚本，将整个 Skill 文件夹放到这里。</small>
                </label>
                <p className="settings-hint">项目里的 Skill 放在 <code>.agents/skills</code> 或 <code>.claude/skills</code>，每个 Skill 使用自己的文件夹。</p>
              </details>
              <label className="settings-checkbox">
                <input type="checkbox" checked={settings.projectSkillsEnabled} onChange={(event) => {
                  const enabled = event.target.checked;
                  setSettings((current) => current ? { ...current, projectSkillsEnabled: enabled } : current);
                }} />读取项目中的 Skills
              </label>
            </fieldset>
          </> : null}
          {activeTab === "tracing" ? <fieldset className="settings-group" disabled={locked}>
            <label className="settings-checkbox">
              <input type="checkbox" checked={settings.langSmith.enabled} disabled={clearLangSmithKey}
                onChange={(event) => changeLangSmith({ enabled: event.target.checked })} />启用运行追踪
            </label>
            <label className="settings-field">LangSmith Agent ID
              <input value={settings.langSmith.agentId} maxLength={63} placeholder="例如 local-coding-agent"
                autoCapitalize="none" spellCheck={false} onChange={(event) => changeLangSmith({ agentId: event.target.value })} />
              <small>先在 LangSmith 点「Connect an agent」，填这里的是登记时的 Agent ID。</small>
            </label>
            <label className="settings-field">追踪环境
              <select value={settings.langSmith.environment} onChange={(event) =>
                changeLangSmith({ environment: event.target.value as SettingsView["langSmith"]["environment"] })}>
                <option value="local">Local（本机）</option>
                <option value="development">Development（开发）</option>
                <option value="staging">Staging（预发布）</option>
                <option value="production">Production（生产）</option>
              </select>
            </label>
            <label className="settings-field">数据地区
              <select value={settings.langSmith.region} onChange={(event) => changeLangSmith({ region: event.target.value === "eu" ? "eu" : "us" })}>
                <option value="us">美国</option>
                <option value="eu">欧盟</option>
              </select>
            </label>
            <label className="settings-field">工作区 ID（选填）
              <input value={settings.langSmith.workspaceId} maxLength={36} placeholder="组织级密钥请填写对应工作区 ID"
                onChange={(event) => changeLangSmith({ workspaceId: event.target.value })} />
            </label>
            <label className="settings-field">LangSmith API 密钥
              <input type="password" autoComplete="new-password" value={langSmithKey} maxLength={8000} disabled={clearLangSmithKey}
                placeholder={settings.langSmith.hasApiKey ? "已保存密钥，留空继续使用" : "填写 LangSmith API 密钥"}
                onChange={(event) => setLangSmithKey(event.target.value)} />
            </label>
            {settings.langSmith.hasApiKey ? <label className="settings-checkbox">
              <input type="checkbox" checked={clearLangSmithKey} onChange={(event) => {
                setClearLangSmithKey(event.target.checked);
                if (event.target.checked) {
                  setLangSmithKey("");
                  changeLangSmith({ enabled: false });
                }
              }} />清除已保存的 LangSmith 密钥
            </label> : null}
            <p className="settings-hint">发送模型名、工具名、耗时、结果状态和可用的 Token 计数。聊天正文和代码片段保留在本机记录中。</p>
          </fieldset> : null}
        </> : !error ? <p role="status">正在读取设置…</p> : null}
        {error ? <div className="notice error-notice" role="alert"><CircleAlert size={16} />{error}</div> : null}
      </div>
      <div className="settings-actions">
        <span className="settings-feedback" role="status">{notice}</span>
        <button type="button" className="settings-cancel" disabled={locked} onClick={onClose}>关闭</button>
        <button type="submit" className="settings-save" disabled={!settings || locked}>{saving ? "正在保存…" : "保存设置"}</button>
      </div>
    </form>
  </dialog>;
}

function ProjectDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (project: Project) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState("");
  const [folderPath, setFolderPath] = useState("");
  const [testCommand, setTestCommand] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (!folderPath.trim() || saving) return;
    setSaving(true);
    setError("");
    try {
      const { project } = await request<{ project: Project }>(endpoint + "/projects", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name, folderPath, testCommand }),
      });
      onCreate(project);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法创建项目。");
    } finally {
      setSaving(false);
    }
  }

  return <dialog ref={dialog} className="settings-dialog" aria-labelledby="project-title" onCancel={(event) => {
    event.preventDefault();
    if (!saving) onClose();
  }}>
    <div className="settings-heading"><FolderPlus size={20} aria-hidden="true" /><h2 id="project-title">新建项目</h2>
      <button className="icon-button" disabled={saving} aria-label="关闭" onClick={onClose}><X size={20} /></button>
    </div>
    <form className="settings-form" onSubmit={(event) => void create(event)}>
      <div className="settings-body">
        <label className="settings-field">本机文件夹
          <input autoFocus required value={folderPath} disabled={saving} maxLength={2000} placeholder={"例如 D:/projects/my-app"}
            onChange={(event) => setFolderPath(event.target.value)} />
          <small>粘贴文件夹的完整路径。支持普通文件夹和 Git 仓库。</small>
        </label>
        <label className="settings-field">项目名称（选填）
          <input value={name} disabled={saving} maxLength={80} placeholder="默认使用文件夹名称" onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="settings-field">测试命令（选填）
          <input value={testCommand} disabled={saving} maxLength={8000} placeholder={'例如 ["node","--test"]'} onChange={(event) => setTestCommand(event.target.value)} />
        </label>
        {error ? <div className="notice error-notice" role="alert"><CircleAlert size={16} />{error}</div> : null}
      </div>
      <div className="settings-actions">
        <button type="button" className="settings-cancel" disabled={saving} onClick={onClose}>取消</button>
        <button type="submit" className="settings-save" disabled={saving || !folderPath.trim()}>{saving ? "正在创建…" : "创建项目"}</button>
      </div>
    </form>
  </dialog>;
}

function DeleteConversationDialog({ session, onClose, onDelete }: { session: SessionInfo; onClose: () => void; onDelete: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);

  async function remove(event: FormEvent) {
    event.preventDefault();
    if (deleting) return;
    setDeleting(true);
    setError("");
    try {
      await request(endpoint + "/" + session.id, { method: "DELETE" });
      onDelete();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法删除对话。");
    } finally {
      setDeleting(false);
    }
  }

  return <dialog ref={dialog} className="settings-dialog compact-dialog" aria-labelledby="delete-title" onCancel={(event) => {
    event.preventDefault();
    if (!deleting) onClose();
  }}>
    <div className="settings-heading"><Trash2 size={19} aria-hidden="true" /><h2 id="delete-title">删除对话</h2></div>
    <form className="settings-form" onSubmit={(event) => void remove(event)}>
      <div className="settings-body">
        <p>将「{session.title}」移出历史对话？代码改动会保留在独立工作目录。</p>
        {error ? <div className="notice error-notice" role="alert"><CircleAlert size={16} />{error}</div> : null}
      </div>
      <div className="settings-actions">
        <button type="button" className="settings-cancel" autoFocus disabled={deleting} onClick={onClose}>取消</button>
        <button type="submit" className="settings-danger" disabled={deleting}>{deleting ? "正在删除…" : "删除对话"}</button>
      </div>
    </form>
  </dialog>;
}

function updateList(list: SessionInfo[], info: SessionInfo) {
  return [info, ...list.filter((item) => item.id !== info.id)]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function mergeEvents(current: AgentEvent[], incoming: AgentEvent[]) {
  const events = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) events.set(event.id, event);
  return [...events.values()].sort((a, b) => a.id - b.id);
}

function prettyTime(date: string) {
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(date));
}

function ToolActivity({ event, result }: {
  event: Extract<AgentEvent, { type: "tool-start" }>;
  result?: Extract<AgentEvent, { type: "tool-end" }>;
}) {
  return <details className="activity-card">
    <summary>
      {result ? result.ok ? <Check size={15} className="success" /> : <CircleAlert size={15} className="warning" /> :
        <LoaderCircle size={15} className="spin muted" />}
      <span className="activity-name">{event.tool}</span>
      <span className="activity-path">{event.text}</span>
      <ChevronDown size={14} className="activity-chevron" />
    </summary>
    <pre>{result?.text || "正在执行…"}</pre>
  </details>;
}

function InstallationCard({ event, result, disabled, onDecision }: {
  event: Extract<AgentEvent, { type: "install-request" }>;
  result?: Extract<AgentEvent, { type: "install-result" }>;
  disabled: boolean;
  onDecision: (approve: boolean) => void;
}) {
  const installation = event.installation;
  const server = installation.kind === "mcp" ? installation.server : undefined;
  const launch = server?.transport === "stdio";
  return <section className="installation-card" aria-label="扩展安装方案">
    <div className="installation-title">
      <Download size={16} aria-hidden="true" />
      <h3>{server ? `安装 MCP · ${server.id}` : "安装 Skill"}</h3>
    </div>
    <dl>
      <dt>{launch ? "本机启动命令" : "来源"}</dt>
      <dd>{installation.kind === "skill" ? installation.source
        : installation.server.transport === "http" ? installation.server.url
        : [installation.server.command, ...(installation.server.args ?? []).map((arg) => JSON.stringify(arg))].join(" ")}</dd>
      {server?.transport === "http" && server.tokenEnv ? <><dt>读取令牌变量</dt><dd>{server.tokenEnv}</dd></> : null}
      {server?.transport === "stdio" && server.env?.length ? <><dt>传递环境变量</dt><dd>{server.env.join("、")}</dd></> : null}
      {server ? <><dt>开启工具</dt><dd>{server.tools.includes("*") ? "开启此次发现的可用工具，可能包括写入操作" : server.tools.join("、")}</dd></> : null}
    </dl>
    {!result ? <>
      <p>{launch ? "确认后会下载或使用本机缓存中的 npm 包，并以当前系统用户运行服务。"
        : server ? "确认后会连接此地址并保存服务配置。" : "确认后会下载到个人 Skills 目录。"}</p>
      <div className="settings-index-actions">
        <button type="button" className="settings-save" disabled={disabled} onClick={() => onDecision(true)}>确认安装</button>
        <button type="button" className="settings-cancel" disabled={disabled} onClick={() => onDecision(false)}>取消</button>
      </div>
    </> : <p className={result.state === "failed" ? "extension-error" : ""} role="status">
      {result.state === "installing" ? <LoaderCircle size={15} className="spin" aria-hidden="true" /> : null}{result.text}
    </p>}
  </section>;
}

function ChatMessage({ event }: { event: Extract<AgentEvent, { type: "user" | "assistant" | "error" }> }) {
  const isUser = event.type === "user";
  const error = event.type === "error";
  const replyText = event.type === "assistant" ? stripToolMarkup(event.text) : event.text;
  const displayText = event.type === "assistant" && !replyText.trim() && event.text.trim()
    ? "模型返回了无法显示的工具标记。可以在同一对话里继续。" : replyText;
  return <article className={"message " + (isUser ? "message-user" : "")}>
    <div className={"avatar " + (isUser ? "avatar-user" : error ? "avatar-error" : "")}>
      {isUser ? "你" : error ? <CircleAlert size={16} /> : <Bot size={17} />}
    </div>
    <div className="message-content">
      <div className="message-label">{isUser ? "你" : "代码助手"} <time dateTime={event.at}>{prettyTime(event.at)}</time></div>
      {isUser || error ? <div className={error ? "message-error" : "message-text"}>{event.text}</div> :
        <div className="markdown"><Markdown remarkPlugins={[remarkGfm]} disallowedElements={["img"]} components={{
          a: ({ children, href }) => <a href={href} target="_blank" rel="noreferrer">{children}</a>,
          table: ({ children }) => <div className="markdown-table-scroll" role="region" aria-label="表格" tabIndex={0}>
            <table>{children}</table>
          </div>,
        }}>{displayText}</Markdown></div>}
    </div>
  </article>;
}

function diffSections(patch: string) {
  return patch.split(/(?=^diff --git )/m).filter(Boolean);
}

function DiffView({ patch, files }: { patch: string; files: string[] }) {
  const [file, setFile] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const activeFile = file && files.includes(file) ? file : null;
  const shown = activeFile ? diffSections(patch).find((section) =>
    section.startsWith("diff --git a/" + activeFile + " b/" + activeFile + "\n")
    || section.includes("\n+++ b/" + activeFile + "\n") || section.includes("\n--- a/" + activeFile + "\n"),
  ) ?? patch : patch;
  if (!files.length) {
    return <div className="inspector-empty">
      <div className="empty-icon"><GitCompareArrows size={23} strokeWidth={1.55} /></div>
      <p>暂无文件改动</p>
      <span>助手修改的文件会显示在这里。</span>
    </div>;
  }
  return <div className="diff-body">
    <div className="diff-meta">
      <button className={!activeFile ? "diff-all is-selected" : "diff-all"} onClick={() => setFile(null)}>全部文件 <span>{files.length}</span></button>
      <button className="icon-button" title="复制当前改动" aria-label="复制当前改动" disabled={!shown}
        onClick={() => {
          void navigator.clipboard.writeText(shown).then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1200);
          }).catch(() => setCopied(false));
        }}>{copied ? <Check size={16} /> : <Clipboard size={16} />}</button>
    </div>
    <div className="file-list">
      {files.map((name) => <button key={name} className={activeFile === name ? "file is-selected" : "file"}
        onClick={() => setFile(name)} title={name}><FileCode2 size={15} /><span>{name}</span></button>)}
    </div>
    <div className="diff-code" aria-label="代码改动对比">
      {shown.split("\n").map((line, index) => <div key={index} className={
        line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@") || line.startsWith("diff ")
          ? "diff-line diff-context" : line.startsWith("+") ? "diff-line diff-added" : line.startsWith("-")
            ? "diff-line diff-deleted" : "diff-line"
      }>{line || " "}</div>)}
    </div>
  </div>;
}

export function Workbench() {
  const [sessions, setSessions] = useState<SessionInfo[]>([]);
  const [projects, setProjects] = useState<Project[]>([]);
  const [draftProjectId, setDraftProjectId] = useState<string>();
  const [projectOpen, setProjectOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SessionInfo | null>(null);
  const [settings, setSettings] = useState<Settings>({ model: null });
  const [active, setActive] = useState<SessionInfo | null>(null);
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [workspace, setWorkspace] = useState<WorkspaceKind>("demo");
  const [input, setInput] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [decidingInstall, setDecidingInstall] = useState<string>();
  const [navOpen, setNavOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [sourceOpen, setSourceOpen] = useState(false);
  const operation = useRef(0);
  const openSession = useRef<string | undefined>(undefined);
  const deletedSessions = useRef(new Set<string>());
  const textarea = useRef<HTMLTextAreaElement>(null);
  const transcript = useRef<HTMLDivElement>(null);

  const id = active?.id;
  const status = active?.status ?? "idle";
  const project = projects.find((item) => item.id === (active ? active.projectId : draftProjectId));
  const selectedWorkspace = active?.workspace ?? (project ? "repository" : workspace);
  const repository = active ? active.repositoryName : project?.name;
  const workspaceLabel = project?.name ?? (selectedWorkspace === "demo" ? "示例仓库" : repository ?? "通用对话");
  const diff = events.findLast((event) => event.type === "diff");
  const toolResults = new Map(events.flatMap((event) => event.type === "tool-end" ? [[event.callId, event] as const] : []));
  const installResults = new Map(events.flatMap((event) => event.type === "install-result" ? [[event.requestId, event] as const] : []));
  const partialMessages = new Map<string, { id: number; text: string }>();
  const finalMessages = new Map<string, string>();
  for (const event of events) {
    if (event.type === "assistant-delta") {
      const partial = partialMessages.get(event.messageId);
      if (partial) partial.text += event.text;
      else partialMessages.set(event.messageId, { id: event.id, text: event.text });
    } else if (event.type === "assistant" && event.messageId) {
      finalMessages.set(event.messageId, event.text);
    }
  }
  const lastEvent = events.at(-1);

  useEffect(() => {
    const controller = new AbortController();
    request<{ sessions: SessionInfo[]; projects: Project[]; settings: Settings }>(endpoint, { signal: controller.signal })
      .then((reply) => {
        setSessions((current) => current.reduce(updateList, reply.sessions.filter((session) => !deletedSessions.current.has(session.id))));
        setProjects((current) => [...current, ...reply.projects.filter((item) => !current.some(({ id }) => id === item.id))]);
        setSettings(reply.settings);
        if (reply.settings.model) setWorkspace("repository");
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "读取工作台失败。");
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!id) return;
    const connection = new EventSource(endpoint + "/" + id + "/stream");
    connection.addEventListener("deleted", () => {
      connection.close();
      forgetSession(id);
    });
    connection.onmessage = (message) => {
      if (openSession.current !== id) return;
      const event = JSON.parse(message.data) as AgentEvent;
      setEvents((current) => mergeEvents(current, [event]));
      if (event.type === "status") {
        setActive((current) => current?.id === id ? { ...current, status: event.status, updatedAt: event.at } : current);
        setSessions((current) => {
          const session = current.find((entry) => entry.id === id);
          return session ? updateList(current, { ...session, status: event.status, updatedAt: event.at }) : current;
        });
      }
    };
    return () => connection.close();
  }, [id]);

  useEffect(() => {
    const container = transcript.current;
    if (container) container.scrollTop = container.scrollHeight;
  }, [events.length]);

  function newChat(projectId?: string) {
    operation.current += 1;
    openSession.current = undefined;
    setDraftProjectId(projectId);
    setActive(null);
    setEvents([]);
    setInput("");
    setError("");
    setBusy(false);
    setSourceOpen(false);
    setNavOpen(false);
    textarea.current?.focus();
  }

  function forgetSession(sessionId: string) {
    deletedSessions.current.add(sessionId);
    setSessions((current) => current.filter((session) => session.id !== sessionId));
    if (openSession.current === sessionId) newChat(draftProjectId);
  }

  async function chooseSession(info: SessionInfo) {
    const version = ++operation.current;
    setError("");
    setNavOpen(false);
    setSourceOpen(false);
    setBusy(true);
    try {
      const reply = await request<SessionResponse>(endpoint + "/" + info.id);
      if (operation.current !== version || deletedSessions.current.has(info.id)) return;
      openSession.current = reply.session.id;
      setDraftProjectId(reply.session.projectId);
      setEvents(reply.events);
      setActive(reply.session);
      setInput("");
      setSessions((current) => updateList(current, reply.session));
    } catch (failure) {
      if (operation.current === version) setError(failure instanceof Error ? failure.message : "无法打开会话。");
    } finally {
      if (operation.current === version) setBusy(false);
    }
  }

  async function send(event: FormEvent) {
    event.preventDefault();
    const prompt = input.trim();
    if (!prompt || busy || decidingInstall || status === "running") return;
    const version = ++operation.current;
    setError("");
    setBusy(true);
    setSourceOpen(false);
    try {
      const reply = await request<SessionResponse>(id ? endpoint + "/" + id : endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt, workspace: selectedWorkspace, projectId: project?.id }),
      });
      if (deletedSessions.current.has(reply.session.id)) return;
      setSessions((current) => updateList(current, reply.session));
      if (operation.current !== version) return;
      openSession.current = reply.session.id;
      if (!id) setEvents(reply.events);
      else setEvents((current) => mergeEvents(current, reply.events));
      setActive((current) => current?.id === reply.session.id && current.updatedAt > reply.session.updatedAt ? current : reply.session);
      setInput("");
    } catch (failure) {
      if (operation.current === version) setError(failure instanceof Error ? failure.message : "发送失败。");
    } finally {
      if (operation.current === version) setBusy(false);
    }
  }

  function stop() {
    if (!id) return;
    void request(endpoint + "/" + id + "/cancel", { method: "POST" }).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : "停止运行失败。");
    });
  }

  async function decideInstall(requestId: string, approve: boolean) {
    if (!id || busy || decidingInstall || status === "running") return;
    setDecidingInstall(requestId);
    setError("");
    try {
      const reply = await request<SessionResponse>(endpoint + "/" + id + "/install/" + requestId, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approve }),
      });
      if (deletedSessions.current.has(id) || openSession.current !== id) return;
      setEvents((current) => mergeEvents(current, reply.events));
      setActive((current) => current?.id === id && current.updatedAt <= reply.session.updatedAt ? reply.session : current);
      setSessions((current) => current.some((item) => item.id === id && item.updatedAt > reply.session.updatedAt)
        ? current : updateList(current, reply.session));
    } catch (failure) {
      if (openSession.current === id) setError(failure instanceof Error ? failure.message : "处理安装请求失败。");
    } finally {
      setDecidingInstall(undefined);
    }
  }

  function sessionRow(session: SessionInfo) {
    return <div key={session.id} className={"session-row" + (id === session.id ? " is-selected" : "")}>
      <button className="session-item" onClick={() => void chooseSession(session)} title={session.title}
        aria-current={id === session.id ? "true" : undefined}>
        <MessageSquare size={15} aria-hidden="true" /><span>{session.title}</span>
        {session.status === "running" ? <span className="running-dot" /> : null}
      </button>
      <button className="icon-button session-delete" aria-label={"删除对话：" + session.title}
        title="删除对话" onClick={() => setDeleteTarget(session)}><Trash2 size={14} /></button>
    </div>;
  }

  const standaloneSessions = sessions.filter((session) => !session.projectId);

  return <div className="workbench">
    {navOpen || inspectorOpen ? <button className="mobile-backdrop" aria-label="关闭侧栏" onClick={() => {
      setNavOpen(false); setInspectorOpen(false);
    }} /> : null}
    <aside className={"sidebar" + (navOpen ? " is-open" : "")} aria-label="项目和对话">
      <div className="brand"><span className="brand-icon"><Terminal size={20} strokeWidth={2.25} /></span><span>代码助手</span></div>
      <div className="sidebar-actions">
        <button className="new-chat" onClick={() => newChat()}><Plus size={17} /><span>新建对话</span></button>
        <button className="new-chat" onClick={() => setProjectOpen(true)}><FolderPlus size={17} /><span>新建项目</span></button>
      </div>
      <div className="sessions">
        {projects.length ? <section className="project-list" aria-labelledby="sidebar-projects">
          <h2 id="sidebar-projects">项目</h2>
          {projects.map((item) => <div key={item.id} className="project-group">
            <div className={"project-row" + (project?.id === item.id ? " is-selected" : "")}>
              <button className="project-item" onClick={() => { if (project?.id !== item.id) newChat(item.id); else setNavOpen(false); }}
                title={item.folderPath} aria-current={project?.id === item.id ? "true" : undefined}>
                <FolderOpen size={16} aria-hidden="true" /><span>{item.name}</span>
              </button>
              <button className="icon-button project-add-chat" title="在项目中开启对话"
                aria-label={"在项目中开启对话：" + item.name} onClick={() => newChat(item.id)}><Plus size={16} /></button>
            </div>
            <div className="project-sessions">{sessions.filter((session) => session.projectId === item.id).map(sessionRow)}</div>
          </div>)}
        </section> : null}
        <h2>历史对话</h2>
        {standaloneSessions.length ? standaloneSessions.map(sessionRow) : <p className="empty-sessions">暂无独立对话</p>}
      </div>
      <div className="sidebar-bottom">
        <div className="local-label"><span className="local-dot" /> 本机运行</div>
        <button className="settings-trigger" onClick={() => setConfigOpen(true)}><Settings2 size={17} aria-hidden="true" />设置</button>
      </div>
    </aside>

    <main className="main-pane">
      <header className="topbar">
        <button className="icon-button mobile-only" aria-label="打开会话" onClick={() => setNavOpen(true)}><Menu size={20} /></button>
        <div className="topbar-title"><span>{[project?.name, active?.title || "新建对话"].filter(Boolean).join(" / ")}</span></div>
        {active ? <div className={"status-pill status-" + status}><span />{statusNames[status]}</div> : null}
        <button className="icon-button mobile-only inspector-toggle" aria-label="打开代码审查" onClick={() => setInspectorOpen(true)}><PanelRight size={19} /></button>
      </header>

      <div className={"transcript" + (events.length ? "" : " transcript-home")} ref={transcript}>
        {events.length ? <div className="conversation">
          {events.map((event) => {
            if (event.type === "tool-start") return <ToolActivity key={event.id} event={event} result={toolResults.get(event.callId)} />;
            if (event.type === "install-request") return <InstallationCard key={event.id} event={event}
              result={installResults.get(event.requestId)} disabled={busy || Boolean(decidingInstall) || status === "running"}
              onDecision={(approve) => void decideInstall(event.requestId, approve)} />;
            if (event.type === "assistant-delta") {
              const partial = partialMessages.get(event.messageId);
              if (partial?.id !== event.id) return null;
              return <ChatMessage key={event.id} event={{ ...event, type: "assistant", text: finalMessages.get(event.messageId) ?? partial.text }} />;
            }
            if (event.type === "assistant" || event.type === "user" || event.type === "error") {
              if (event.type === "assistant" && event.messageId && partialMessages.has(event.messageId)) return null;
              return <ChatMessage key={event.id} event={event} />;
            }
            if (event.type === "status" && (event.traceUpload || event.traceId || event.status === "partial" || event.text.startsWith("服务曾中断"))) {
              const upload = event.traceUpload;
              return <div className="notice trace-notice" key={event.id}>
                {event.text}
                {upload?.status === "uploaded" ? <span>
                  <a href={upload.region === "eu" ? "https://eu.smith.langchain.com/" : "https://smith.langchain.com/"}
                    target="_blank" rel="noreferrer">LangSmith 已接收</a>
                  {" · "}{upload.agentId} / {upload.environment} · <code>{upload.id}</code>
                </span> : null}
                {upload?.status === "failed" ? <span className="trace-failed">LangSmith 上传失败。{upload.message}</span> : null}
                {event.traceId && !upload ? <span>历史追踪 ID <code>{event.traceId}</code> · 上传结果未知</span> : null}
              </div>;
            }
            return null;
          })}
          {status === "running" && lastEvent?.type !== "tool-start" && lastEvent?.type !== "assistant-delta" ?
            <div className="processing"><LoaderCircle size={15} className="spin" /> 正在处理任务</div> : null}
        </div> : <section className="welcome">
          <span className="welcome-icon"><Code2 size={29} strokeWidth={1.8} /></span>
          <h1>今天想改点什么？</h1>
          <p>{selectedWorkspace === "demo" ? "可以提问、读代码，也可以请助手修改文件。" : "可以提问、修改代码，也可以请助手安装 MCP 或 Skill。"}</p>
          {selectedWorkspace === "demo" ? <div className="starter-grid">
            {starterPrompts.map(({ icon: Icon, title, text }) => <button key={title}
              onClick={() => { setInput(text); textarea.current?.focus(); }}>
              <Icon size={18} /><span>{title}</span>
            </button>)}
          </div> : null}
        </section>}
      </div>

      <div className="composer-area">
        {error ? <div className="notice error-notice" role="alert"><CircleAlert size={16} />{error}
          <button className="icon-button" aria-label="关闭错误提示" onClick={() => setError("")}><X size={15} /></button>
        </div> : null}
        <form className="composer" onSubmit={(event) => void send(event)}>
          <textarea ref={textarea} rows={2} maxLength={12000} aria-label="输入消息"
            placeholder={id ? "继续对话…" : "问一个问题，或说说你想改哪里…"}
            value={input} onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
            }} />
          <div className="composer-toolbar">
            <div className="source-picker">
              <button type="button" className="source-button" onClick={() => setSourceOpen(!sourceOpen)} disabled={Boolean(active || project)}
                aria-expanded={sourceOpen} title={project?.folderPath || (active ? "新建对话可切换工作区" : "选择工作区")}>
                {project?.kind === "folder" ? <FolderOpen size={15} /> : <GitBranch size={15} />}
                <span>{workspaceLabel}</span>{active || project ? null : <ChevronDown size={13} />}
              </button>
              {sourceOpen ? <div className="source-menu">
                <button type="button" onClick={() => { setWorkspace("demo"); setSourceOpen(false); }}>示例仓库{workspace === "demo" ? <Check size={15} /> : null}</button>
                <button type="button" onClick={() => {
                  setSourceOpen(false);
                  if (settings.model) setWorkspace("repository");
                  else setConfigOpen(true);
                }}>{settings.model ? "通用对话" : "配置模型"}{workspace === "repository" ? <Check size={15} /> : null}</button>
              </div> : null}
            </div>
            <div className="composer-actions">
              <span className="key-hint">回车发送</span>
              {status === "running" ? <button type="button" className="send-button" onClick={stop} title="停止运行" aria-label="停止运行"><Square size={16} fill="currentColor" /></button> :
                <button type="submit" className="send-button" disabled={!input.trim() || busy || Boolean(decidingInstall)} title="发送消息" aria-label="发送消息">
                  {busy ? <LoaderCircle size={19} className="spin" /> : <ArrowUp size={22} />}
                </button>}
            </div>
          </div>
        </form>
        <div className="composer-caption">{selectedWorkspace === "demo" ? "示例使用内置回复和可运行的测试仓库" :
          [settings.model, repository ? "独立工作目录" : "当前会话没有关联文件夹", "/skill 查看 Skills"].filter(Boolean).join(" · ")}</div>
      </div>
    </main>

    <aside className={"inspector" + (inspectorOpen ? " is-open" : "")} aria-label="代码审查">
      <header className="inspector-header"><GitCompareArrows size={19} /><h2>代码审查</h2>
        <button className="icon-button mobile-only" aria-label="关闭代码审查" onClick={() => setInspectorOpen(false)}><X size={19} /></button>
      </header>
      <div className="inspector-content"><DiffView key={id} patch={diff?.type === "diff" ? diff.patch : ""}
        files={diff?.type === "diff" ? diff.files : []} /></div>
      <div className="inspector-footer">{project?.kind === "folder" ? <FolderOpen size={17} /> : <FolderGit2 size={17} />}<div><strong>{workspaceLabel}</strong>
        <span>{selectedWorkspace === "demo" ? "列表去重示例" : repository ? "修改保存到独立工作目录" : settings.model}</span></div>
        <Activity size={16} className={status === "running" ? "active-signal" : "muted"} />
      </div>
    </aside>

    {configOpen ? <SettingsDialog project={project} projects={projects} onClose={() => setConfigOpen(false)} onSave={(saved) => {
      setSettings(saved);
      setWorkspace(saved.model ? "repository" : "demo");
    }} /> : null}
    {projectOpen ? <ProjectDialog onClose={() => setProjectOpen(false)} onCreate={(created) => {
      setProjects((current) => [created, ...current]);
      setProjectOpen(false);
      newChat(created.id);
    }} /> : null}
    {deleteTarget ? <DeleteConversationDialog session={deleteTarget} onClose={() => setDeleteTarget(null)} onDelete={() => {
      forgetSession(deleteTarget.id);
      setDeleteTarget(null);
    }} /> : null}
  </div>;
}
