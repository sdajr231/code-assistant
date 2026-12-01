/*
 * 【文件导读】中英文双语支持（i18n = internationalization）。本项目以中文为"原文"：
 * 代码里直接写中文文案，英文界面通过本文件的字典和句式规则翻译。
 * 三层机制：1) english 字典——固定文案逐条对照；2) notices 正则——带动态值的通知
 * （如"已修改 xxx"）按句式匹配并保留实际数据；3) ${变量} 模板替换。
 * 工具输出里混着用户代码和日志，只翻译应用自己生成的提示部分，代码内容原样保留。
 * 本文件同时被前端和服务端引用（所以改它会触发开发模式整页刷新，属正常现象）。
 *
 * 注释方式说明：本文件的 english 字典本身就是"中文: English"对照表，逐行注释会与内容重复，
 * 因此字典按"使用区域"分组注释；字典之外的代码逐行注释。
 */
import type { RunStatus } from "./types"; // 运行状态类型（状态标签用）

// 页面和服务端共用语言设置。界面用它选择文案，创建新一轮会话时用它决定默认回复语言。
export type Language = "zh-CN" | "en"; // 语言联合类型：简体中文/英文

export const defaultLanguage: Language = "zh-CN"; // 默认语言：简体中文
export const languageCookie = "code-assistant-language"; // 存语言偏好的Cookie名
export const runStatusLabels: Record<RunStatus, string> = { // 六种运行状态的中文标签
  idle: "待发送", running: "运行中", done: "已完成", partial: "待继续", failed: "运行失败", cancelled: "已停止",
};

export function parseLanguage(value: string | undefined): Language { // 解析语言值
  return value === "en" ? "en" : defaultLanguage; // 只认"en"，其他一律回默认中文
}

// 从浏览器发来的 Cookie 恢复语言偏好；首次访问或值不受支持时回到简体中文。
export function requestLanguage(request: Request): Language { // 从HTTP请求取语言
  const entry = request.headers.get("cookie")?.split(";").map((cookie) => cookie.trim()) // 拆Cookie头为条目并去空白
    .find((cookie) => cookie.startsWith(languageCookie + "=")); // 找语言Cookie那条
  return parseLanguage(entry?.slice(languageCookie.length + 1)); // 截取"="后的值并解析
}

// 这些提示包含文件数、模型名或状态码等动态值，匹配固定句式后保留其中的实际数据。
// 每条 = [中文句式正则, 英文模板]；正则捕获组($1/$2…)对应模板里的占位，动态值原样带入英文。
const notices: [RegExp, string][] = [
  [/^提交 (\S+) 已索引 (\d+) 个文件、(\d+) 个片段。$/, "Indexed $2 files and $3 chunks at commit $1."], // 索引统计：提交号/文件数/片段数
  [/^已导入「(.+)」。回到模型对话，输入 \/skill 查看。$/, "Imported “$1”. Send /skill in a model-backed chat to find it."], // Skill导入成功
  [/^已安装 Skill「(.+)」。发送 \/skill \S+ 任务 即可使用。$/, "Installed Skill “$1”. Send /skill $1 followed by your task to use it."], // Skill安装成功
  [/^已安装 MCP「(.+)」，开启 (\d+) 个工具。下一条消息即可调用。$/, "Installed MCP server “$1” with $2 tools. You can use them in your next message."], // MCP安装成功
  [/^已启用 (\d+) 个工具$/, "$1 tools enabled"], // MCP连接检查：启用工具数
  [/^本轮已调用 (\d+) 次工具。可以查看上方工具结果和右侧改动，在同一对话里发「继续」。$/, "This run made $1 tool calls. Review the results and diff, then send “continue” in this conversation."], // 超时小结兜底文案
  [/^找不到 Skill「(.+)」。发送 \/skill 查看当前可用的 Skills。$/, "Skill “$1” not found. Send /skill to see the available Skills."], // Skill不存在（对话中）
  [/^找不到 Skill「(.+)」。请检查 Skill 名称和安装目录。$/, "Skill “$1” not found. Check its name and installation directory."], // Skill不存在（加载中）
  [/^已存在同名 Skill「(.+)」。请更改名称后再导入。$/, "A Skill named “$1” already exists. Rename the Skill before importing it."], // 导入重名
  [/^已存在同名 Skill「(.+)」。现有文件已保留。$/, "A Skill named “$1” already exists."], // 安装重名
  [/^已存在同名 MCP 服务「(.+)」。$/, "An MCP server named “$1” already exists."], // MCP重名（设置）
  [/^已存在名为「(.+)」的 MCP 服务，请在对话中指定另一个名称。$/, "An MCP server named “$1” already exists. Specify another name in the chat."], // MCP重名（安装）
  [/^模型服务返回 HTTP (\d+)。请检查服务地址、模型名称和密钥。$/, "The model provider returned HTTP $1. Check the endpoint, model ID, and API key."], // 模型HTTP错误
  [/^无法从 GitHub 读取 Skill 文件（HTTP (\d+)）。请确认链接、版本和访问权限。$/, "Could not read the Skill from GitHub (HTTP $1). Check the link, version, and access."], // GitHub下载失败
  [/^启动环境中没有设置「(.+)」。$/, "The launch environment does not contain “$1”."], // 环境变量缺失
  [/^服务无法提供这些请求的工具：(.+)$/, "The server could not provide these tools: $1"], // 请求的工具不存在
  [/^请检查 MCP 服务配置。(.*)$/s, "Check the MCP server configuration. $1"], // MCP配置错误（s标志让.匹配换行）
  [/^MCP 配置有误（(.+?)）。(.*)$/s, "Invalid MCP setting ($1). $2"], // MCP字段错误（带字段名）
  [/^更换(.+?)地址后，请填写新密钥，或勾选清除已保存的密钥。$/, "After changing the $1 URL, enter a new key or clear the saved key."], // 换地址须换密钥
  [/^HTTP (\d+)，LangSmith 拒绝了追踪数据，请核对 Agent ID、环境和工作区。$/, "HTTP $1. LangSmith rejected the trace. Check the agent ID, environment, and workspace."], // LangSmith拒收
  [/^LangSmith 返回 HTTP (\d+)。$/, "LangSmith returned HTTP $1."], // LangSmith其他HTTP码
  [/^参数不符合 MCP 工具定义。(.*)$/s, "The arguments do not match the MCP tool schema. $1"], // MCP参数校验失败（带详情）
  [/^\[MCP 返回了 (.+) 内容\]$/, "[MCP returned $1 content]"], // MCP返回非文本内容
  [/^退出码 (-?\d+)$/, "Exit code $1"], // 测试退出码
  [/^已修改 (.+)$/, "Edited $1"], // 修改文件成功
  [/^已创建 (.+)$/, "Created $1"], // 创建文件成功
  [/^路径匹配：(.+)$/, "Matching path: $1"], // 搜索的路径命中
  [/^命令执行失败：(.+)$/, "Command failed: $1"], // 子进程执行失败
  [/^(.*?)（项目）$/, "$1 (Project)"], // Skill来源：项目
  [/^(.*?)（个人）$/, "$1 (Personal)"], // Skill来源：个人
];

export type Translator = (message: string, values?: Record<string, string | number>) => string; // 翻译函数类型（可带模板变量）

// 静态文案先查字典，动态通知再匹配句式；最后把模板变量替换为本次的实际值。
export function translate(language: Language, message: string, values?: Record<string, string | number>) { // 核心翻译函数
  let result = message; // 默认原样返回（中文界面走这条）
  if (language === "en") { // 英文界面才翻译
    if (Object.hasOwn(english, message)) result = english[message]; // 第一层：字典精确命中
    else if (/\p{Script=Han}/u.test(message)) { // 没命中且含汉字（Unicode属性转义）
      const notice = notices.find(([pattern]) => pattern.test(message)); // 第二层：找匹配的句式
      if (notice) result = message.replace(...notice); // 命中→按正则替换成英文模板（捕获组自动带入）
    }
  }
  return values ? result.replace(/\$\{(\w+)\}/g, (placeholder, key: string) => String(values[key] ?? placeholder)) : result; // 第三层：${变量}替换；没给值保留占位符
}

// 工具结果里可能混有用户代码和日志。这里识别应用生成的提示，测试结果和 Skill 正文只处理首行状态。
export function translateToolOutput(language: Language, tool: string, text: string) { // 翻译工具输出（保护用户数据）
  if (language === defaultLanguage || tool.startsWith("MCP · ")) return text; // 中文界面或MCP外部工具→原样（外部内容不归我们翻译）
  if (tool === "连接 MCP 服务") { // MCP连接检查：每行"服务ID · 状态"
    return text.split("\n").map((line) => { // 逐行处理
      const separator = line.indexOf(" · "); // 找分隔符
      return separator < 0 ? translate(language, line) : line.slice(0, separator + 3) + translate(language, line.slice(separator + 3)); // 服务ID保留，只翻译状态部分
    }).join("\n");
  }
  if (tool === "运行测试" || tool === "加载 Skill") { // 测试/Skill正文：只有首行是应用生成的
    const lineEnd = text.indexOf("\n"); // 找首行结尾
    if (lineEnd >= 0) return translate(language, text.slice(0, lineEnd)) + text.slice(lineEnd); // 翻译首行，其余原样
  }
  return translate(language, text); // 其他内置工具→整体走translate
}

// 固定文案的中英对照字典：键是代码里写的中文原文，值是英文译文。新增界面文案时在这里补一条。
// 下面按"使用区域"分组；每条本身就是中英对照，不再逐行重复注释。
const english: Record<string, string> = {
  // ── 上下文用量（context-meter.tsx 进度条与设置里的上下文字段）──
  "上下文": "Context",
  "上下文使用量": "Context usage",
  "最近一次模型请求": "Latest model request",
  "估算": "Estimated",
  "供应商计数": "Provider count",
  "发送消息后即可查看用量。": "Send a message to see usage.",
  "输入": "Input",
  "输出": "Output",
  "模型上限": "Model limit",
  "未知": "Unknown",
  "超出上限": "Over the limit",
  "剩余空间": "Remaining",
  "当前仅统计输入 Token。": "This reading includes input tokens only.",
  "单位为 Token。下一次请求的用量会随对话和工具结果变化。": "Counts are in tokens. Usage can change on the next request as messages and tool results change.",
  "设置上下文上限": "Set context limit",
  "新上限会用于下一次请求。": "The new limit applies to the next request.",
  "上下文上限（Token，选填）": "Context Limit (tokens, optional)",
  "填服务商标注的模型上下文长度。已知模型留空会用默认值。": "Enter the context window listed by your provider. Leave it blank to use the default for a recognized model.",
  "上下文上限须为正整数，也可以留空。": "Enter a positive whole number for the context limit, or leave it blank.",
  // ── 执行过程面板（execution-panel.tsx）──
  "执行过程": "Execution",
  "打开执行过程与代码审查": "Open execution and code review",
  "关闭侧面板": "Close side panel",
  "还没有执行记录": "No execution history yet",
  "发送任务后，这里会显示助手的操作和结果。": "Send a task to see the agent's actions and results here.",
  "对话轮次": "Conversation turn",
  "最新一轮": "Latest turn",
  "第 ${round} 轮 · ${request}": "Turn ${round} · ${request}",
  "已确认的目标": "Approved goal",
  "本轮请求": "Current request",
  "失败的工具调用：${count}": "Failed tool calls: ${count}",
  "停止并调整": "Stop and adjust",
  "可以补充要求后继续。已生成的改动可在代码审查中查看。": "Send updated instructions to continue. Review existing changes in Code Review.",
  "执行步骤": "Execution steps",
  "向模型发出第 ${round} 次请求": "Model request ${round}",
  "准备工作目录": "Preparing the workspace",
  "整理当前进度": "Summarizing progress",
  "收集代码改动": "Collecting code changes",
  "助手说明": "Agent update",
  "需求评审 Agent": "Requirements agent",
  "验收规划 Agent": "Verification planner",
  "结果复核 Agent": "Outcome reviewer",
  "已完成评审": "Review complete",
  "正在评审…": "Reviewing…",
  "评审未返回": "Review unavailable",
  "上下文预算不足": "Context budget too small",
  "评审超时": "Review timed out",
  "评审已中断": "Review interrupted",
  "评审结果格式无效": "Invalid review response",
  "模型服务异常": "Model service error",
  "查看评审意见": "View review",
  "建议验收项": "Suggested checks",
  "已压缩上下文": "Context compacted",
  "压缩 ${messages} 条历史消息及 ${batches} 批工具记录": "Compacted ${messages} history messages and ${batches} tool batches",
  "输入估算：${before} → ${after} Token": "Estimated input: ${before} → ${after} tokens",
  "已召回 ${count} 条长期记忆": "Recalled ${count} long-term memories",
  "已保存 ${count} 条长期记忆": "Saved ${count} long-term memories",
  "当前项目": "Current project",
  "当前会话": "Current conversation",
  "已拒绝工具调用": "Tool call rejected",
  "等待 ${ms} 毫秒后重试": "Retrying in ${ms} ms",
  "第 ${index} 次尝试": "Attempt ${index}",
  "参数无效": "Invalid arguments",
  "权限不足": "Permission denied",
  "调用超时": "Timed out",
  "临时故障": "Transient failure",
  "服务繁忙": "Service busy",
  "服务暂时熔断": "Circuit open",
  "结果未知": "Outcome unknown",
  "工具操作结果待核对，已暂停。": "Paused to verify the outcome of a tool operation.",
  "工具操作可能已经生效。请先核对工作区或外部服务的实际状态，再继续。": "The operation may have taken effect. Check the workspace or the external service before continuing.",
  "该工具连续两次参数无效，本轮已停止调用。": "Two calls to this tool had invalid arguments. It is disabled for the rest of this turn.",
  "工具调用超时。": "The tool timed out.",
  "工具暂时不可用。": "The tool is temporarily unavailable.",
  "工具权限不足。": "Permission denied for this tool.",
  "工具调用预算已用完。": "The tool call reached its time budget.",
  "该 MCP 服务暂时熔断。": "The circuit for this MCP service is open.",
  "该 MCP 服务已达到并发上限。": "This MCP service is at its concurrency limit.",
  "MCP 服务未返回可确认的结果。": "The MCP service did not confirm the outcome.",
  "必要工具不可用，已保留当前进度。": "A required tool is unavailable. Progress has been saved.",
  "MCP 服务要求稍后重试。": "The MCP service requested a cooldown.",
  "本轮评估": "Turn evaluation",
  "本地测试：${result}": "Local tests: ${result}",
  "未运行": "Not run",
  "通过": "Passed",
  "失败": "Failed",
  "改动后尚未重测": "Not rerun after edits",
  "${seconds} 秒 · ${models} 次模型请求 · ${tools} 次工具调用": "${seconds}s · ${models} model requests · ${tools} tool calls",
  "验收项：${met}/${total} 已满足": "Acceptance checks: ${met}/${total} met",
  "验收项由复核 Agent 根据执行记录评估。": "The reviewer assessed these checks against the execution records.",
  "正在等待用户，验收尚未开始。": "Waiting for the user before evaluating the outcome.",
  "本轮没有可用的复核结果。": "No review verdict is available for this turn.",
  "已满足": "Met",
  "未满足": "Unmet",
  "未验证": "Unverified",
  "记录编号：${ids}": "Evidence IDs: ${ids}",
  "满足本轮请求": "Fulfill this request",
  "等待用户确认": "Awaiting user confirmation",
  "服务重启前已记录本轮结果。": "The turn result was recorded before the server restarted.",
  "已达到本轮模型请求上限，已保留执行进度。": "The turn reached its model request limit. Progress has been saved.",
  "已达到本轮工具调用上限，已保留执行进度。": "The turn reached its tool call limit. Progress has been saved.",
  "模型上下文不足以容纳当前请求和工具定义。可以提高设置中的上下文上限，或缩短请求、减少启用的工具。": "The current request and tool definitions exceed the context budget. Set a higher context limit, shorten the request, or enable fewer tools.",
  "评估查询参数无效。": "Invalid evaluation query parameters.",
  "工具执行成功": "Succeeded",
  "工具执行失败": "Failed",
  "未记录工具结果": "No result recorded",
  "查看工具结果": "View tool result",
  "查看 ${count} 个已改文件": "View changed files (${count})",
  // ── 需求澄清与方案卡片（TaskReviewCard / review-tools）──
  "理清需求": "Clarify request",
  "先补全需求并讨论方案": "Clarify the request and discuss a plan first",
  "直接发送": "Send directly",
  "跳过需求确认，直接发送当前消息": "Skip clarification and send the current message",
  "确认需求": "Clarify the request",
  "实施方案": "Proposed plan",
  "目标": "Goal",
  "建议方案": "Proposed steps",
  "方案取舍": "Trade-offs",
  "暂定假设": "Assumptions",
  "如何验收": "Acceptance checks",
  "按方案执行": "Run this plan",
  "有要调整的地方，可以直接在下方回复。": "Reply below to request changes.",
  "等待补充需求": "Waiting for clarification",
  "等待确认方案": "Waiting for plan approval",
  "方案编号无效。": "Invalid plan ID.",
  "这份方案已更新或已处理。": "This plan was updated or already handled.",
  "请执行我确认的方案。": "Please implement the plan I approved.",
  // ── 页面描述与 Skill 来源标签 ──
  "在浏览器里与本地代码助手对话、修改代码和审查改动。": "Chat with a local coding agent in your browser, edit code, and review changes.",
  "项目 Skill": "Project Skill",
  "个人 Skill": "Personal Skill",
  "移除 ": "Remove ",
  // ── 通用页 / 演示任务 / 运行状态标签 ──
  "通用": "General",
  "界面语言": "Interface language",
  "简体中文": "简体中文",
  "了解仓库": "Explore the repository",
  "这个仓库做什么？请读代码后解释核心函数。": "What does this repository do? Read the code and explain the main function.",
  "修复一个问题": "Fix a bug",
  "修复去重函数丢掉空字符串的问题，并运行测试。": "Fix the deduplication bug that drops empty strings, then run the tests.",
  "创建文件": "Create a file",
  "帮我创建一份使用说明文档。": "Create a usage guide for this repository.",
  "待发送": "Ready",
  "运行中": "Running",
  "已完成": "Completed",
  "待继续": "Paused",
  "运行失败": "Run failed",
  "已停止": "Stopped",
  // ── 设置弹窗：标签名 / 加载保存反馈 / 索引操作 ──
  "模型服务": "Model Service",
  "PostgreSQL 与仓库检索": "PostgreSQL & Repository Search",
  "MCP 与 Skills": "MCP & Skills",
  "请求失败，请重试。": "The request failed. Try again.",
  "无法加载设置。": "Could not load settings.",
  "设置已保存。": "Settings saved.",
  "无法保存设置。": "Could not save settings.",
  "正在读取仓库并生成向量…": "Reading the repository and generating embeddings…",
  "正在检查仓库索引…": "Checking the repository index…",
  "当前提交还没有索引。": "This commit has not been indexed yet.",
  "仓库索引操作失败。": "Could not update or check the repository index.",
  "服务没有返回检查结果。": "The server did not return a check result.",
  "请选择小于 96 KB 的 UTF-8 SKILL.md 文件。": "Choose a UTF-8 SKILL.md file smaller than 96 KB.",
  "无法导入 Skill。": "Could not import the Skill.",
  "设置": "Settings",
  "关闭设置": "Close settings",
  "设置分类": "Settings categories",
  // ── 设置弹窗：模型服务页 ──
  "API 地址": "API Base URL",
  "填写模型服务的基础地址，例如 https://api.deepseek.com/v1。": "Enter your model provider's base URL, such as https://api.deepseek.com/v1.",
  "模型名称": "Model",
  "填写服务商提供的模型名称": "Enter your provider's model ID",
  "API 密钥": "API Key",
  "已保存密钥，留空继续使用": "Leave blank to keep the saved key",
  "免密钥的服务可以留空": "Leave blank if your provider requires no key",
  "清除已保存的密钥": "Clear the saved key",
  // ── 设置弹窗：检索页（数据库/向量/索引项目）──
  "PostgreSQL 连接串": "PostgreSQL Connection String",
  "已保存连接串，留空继续使用": "Leave blank to keep the saved connection string",
  "postgresql://用户名:密码@主机:5432/数据库": "postgresql://user:password@host:5432/database",
  "清除已保存的连接串": "Clear the saved connection string",
  "向量 API 地址": "Embeddings API Base URL",
  "填写兼容 Embeddings API 的基础地址": "Enter the base URL of a compatible embeddings API",
  "向量模型名称": "Embedding Model",
  "填写向量服务商提供的模型名称": "Enter your embeddings provider's model ID",
  "向量 API 密钥": "Embeddings API Key",
  "清除已保存的向量密钥": "Clear the saved embeddings API key",
  "索引项目": "Project to Index",
  "选择一个 Git 项目": "Select a Git project",
  "暂无 Git 项目": "No Git projects yet",
  "索引按项目建立。仓库片段会发送给向量服务，并保存在 PostgreSQL。": "Each project has its own index. Repository excerpts are sent to the embedding service and stored in PostgreSQL.",
  "在左侧创建一个关联 Git 仓库的项目后，即可建立索引。": "Add a Git repository as a project in the sidebar to build an index.",
  "检查索引": "Check Index",
  "建立或更新索引": "Build or Update Index",
  // ── 设置弹窗：扩展页（Skills 导入与目录说明）──
  "给 Agent 一份可重复使用的做事步骤，例如怎么审查代码。": "Give the agent reusable instructions for tasks such as code review.",
  "导入 SKILL.md": "Import SKILL.md",
  "导入后，在模型对话里发 /skill 查看，或发 /skill 名称 任务 指定使用。": "After importing, send /skill in a model-backed chat to list Skills, or /skill name task to use one.",
  "查看 Skills 存放目录": "Show Skills directories",
  "个人 Skills 目录": "Personal Skills Directory",
  "如果 Skill 还带参考资料或脚本，将整个 Skill 文件夹放到这里。": "If a Skill includes references or scripts, copy its entire folder here.",
  "项目里的 Skill 放在 .agents/skills 或 .claude/skills，每个 Skill 使用自己的文件夹。": "Put project Skills under .agents/skills or .claude/skills. Give each Skill its own folder.",
  "读取项目中的 Skills": "Read project Skills",
  // ── 设置弹窗：LangSmith 追踪页 ──
  "启用运行追踪": "Enable tracing",
  "例如 local-coding-agent": "e.g. local-coding-agent",
  "先在 LangSmith 点「Connect an agent」，填这里的是登记时的 Agent ID。": "Select “Connect an agent” in LangSmith, then enter the Agent ID you registered.",
  "追踪环境": "Tracing Environment",
  "Local（本机）": "Local",
  "Development（开发）": "Development",
  "Staging（预发布）": "Staging",
  "Production（生产）": "Production",
  "数据地区": "Data Region",
  "美国": "United States",
  "欧盟": "European Union",
  "工作区 ID（选填）": "Workspace ID (optional)",
  "组织级密钥请填写对应工作区 ID": "Enter the workspace ID for an organization-level key",
  "LangSmith API 密钥": "LangSmith API Key",
  "填写 LangSmith API 密钥": "Enter your LangSmith API key",
  "清除已保存的 LangSmith 密钥": "Clear the saved LangSmith API key",
  "发送模型名、工具名、耗时、结果状态和可用的 Token 计数。聊天正文和代码片段保留在本机记录中。": "Traces include model and tool names, timings, status, and available token counts. Chat text and code excerpts stay in the local logs.",
  // ── 设置弹窗：底部按钮 / 新建项目弹窗 / 删除确认弹窗 ──
  "正在读取设置…": "Loading settings…",
  "关闭": "Close",
  "正在保存…": "Saving…",
  "保存设置": "Save Settings",
  "无法创建项目。": "Could not create the project.",
  "新建项目": "New Project",
  "本机文件夹": "Local Folder",
  "例如 D:/projects/my-app": "e.g. D:/projects/my-app",
  "粘贴文件夹的完整路径。支持普通文件夹和 Git 仓库。": "Paste the full path to a local folder or Git repository.",
  "项目名称（选填）": "Project Name (optional)",
  "默认使用文件夹名称": "Defaults to the folder name",
  "测试命令（选填）": "Test Command (optional)",
  "例如 [\"node\",\"--test\"]": "e.g. [\"node\",\"--test\"]",
  "取消": "Cancel",
  "正在创建…": "Creating…",
  "创建项目": "Create Project",
  "无法删除对话。": "Could not delete the conversation.",
  "删除对话": "Delete Conversation",
  "正在删除…": "Deleting…",
  // ── 工具活动卡片 / 安装确认卡片 / 聊天气泡 / 代码审查视图 ──
  "正在执行…": "Running…",
  "扩展安装方案": "Extension installation",
  "安装 MCP ·": "Install MCP ·",
  "安装 Skill": "Install Skill",
  "本机启动命令": "Local launch command",
  "来源": "Source",
  "读取令牌变量": "Read token from",
  "传递环境变量": "Environment variables",
  "开启工具": "Tools to enable",
  "开启此次发现的可用工具，可能包括写入操作": "Enable the tools found on this server, including any that can make changes",
  "确认后会下载或使用本机缓存中的 npm 包，并以当前系统用户运行服务。": "Confirm to download or reuse the npm package and run the server under your operating system account.",
  "确认后会连接此地址并保存服务配置。": "Confirm to connect to this address and save the server configuration.",
  "确认后会下载到个人 Skills 目录。": "Confirm to download the Skill to your personal Skills directory.",
  "确认安装": "Confirm Install",
  "模型返回了无法显示的工具标记。可以在同一对话里继续。": "The model returned tool markup that couldn't be displayed. You can continue in this conversation.",
  "你": "You",
  "代码助手": "Code Assistant",
  "表格": "Table",
  "暂无文件改动": "No file changes yet",
  "助手修改的文件会显示在这里。": "Files changed by the agent will appear here.",
  "全部文件": "All files",
  "复制当前改动": "Copy the current diff",
  "代码改动对比": "Code diff",
  // ── 工作台主界面：工作区标签 / 错误反馈 / 侧栏 / 顶栏 / 追踪提示 ──
  "示例仓库": "Example Repository",
  "通用对话": "General Chat",
  "读取工作台失败。": "Could not load the workspace.",
  "无法打开会话。": "Could not open the conversation.",
  "发送失败。": "Could not send the message.",
  "停止运行失败。": "Could not stop the run.",
  "处理安装请求失败。": "Could not process the installation request.",
  "删除对话：": "Delete conversation: ",
  "关闭侧栏": "Close sidebar",
  "项目和对话": "Projects and conversations",
  "新建对话": "New Chat",
  "项目": "Projects",
  "在项目中开启对话": "Start a chat in this project",
  "在项目中开启对话：": "Start a chat in project: ",
  "历史对话": "Chat History",
  "暂无独立对话": "No standalone chats yet",
  "本机运行": "Running locally",
  "打开会话": "Open conversations",
  "打开代码审查": "Open code review",
  "LangSmith 已接收": "Uploaded to LangSmith",
  "LangSmith 上传失败。": "LangSmith upload failed. ",
  "历史追踪 ID": "Saved trace ID",
  "· 上传结果未知": "· Upload status unknown",
  // ── 工作台主界面：欢迎页 / 输入区 / 右栏底部 ──
  "正在处理任务": "Working on the task",
  "今天想改点什么？": "What would you like to work on?",
  "关闭错误提示": "Dismiss error",
  "输入消息": "Enter a message",
  "继续对话…": "Continue the conversation…",
  "问一个问题，或说说你想改哪里…": "Ask a question or describe what you'd like to change…",
  "新建对话可切换工作区": "Start a new chat to switch workspaces",
  "选择工作区": "Choose workspace",
  "配置模型": "Set up a model",
  "试用演示": "Try the demo",
  "回车发送": "Enter to send",
  "停止运行": "Stop run",
  "发送消息": "Send message",
  "示例使用内置回复和可运行的测试仓库": "The demo uses scripted replies and a local test repository.",
  "独立工作目录": "Separate workspace",
  "当前会话没有关联文件夹": "No folder linked to this chat",
  "/skill 查看 Skills": "/skill lists available Skills",
  "代码审查": "Code Review",
  "关闭代码审查": "Close code review",
  "列表去重示例": "Deduplication example",
  "修改保存到独立工作目录": "Changes are saved in a separate workspace",
  // ── MCP 设置子组件（mcp-settings.tsx）──
  "例如 SERVICE_API_KEY": "e.g. SERVICE_API_KEY",
  "移除": "Remove ",
  "添加": "Add ",
  "无法检查连接。": "Could not check the connection.",
  "MCP 服务": "MCP Servers",
  "给 Agent 接入外部工具，例如工单查询或知识库。": "Connect tools such as issue trackers and knowledge bases.",
  "添加服务": "Add Server",
  "还没有连接 MCP 服务。有服务网址或启动命令时，点「添加服务」。": "No MCP servers yet. Select Add Server if you have a URL or launch command.",
  "服务": "Server",
  "服务名称（英文）": "Server Name (English)",
  "例如 docs": "e.g. docs",
  "连接方式": "Connection Method",
  "已有服务网址": "Connect by URL",
  "在本机用命令启动": "Run a local command",
  "移除服务": "Remove server",
  "MCP 服务网址": "MCP Server URL",
  "启动命令": "Launch Command",
  "例如 npx 或 node": "e.g. npx or node",
  "命令参数": "Argument",
  "例如服务给出 npx -y 包名，命令填 npx，再分别添加 -y 和包名。检查连接会在本机运行这条命令。": "For npx -y package-name, enter npx as the command and add -y and the package name as separate arguments. Checking the connection runs the command locally.",
  "连接认证与环境变量": "Authentication and Environment Variables",
  "令牌所在的环境变量（选填）": "Token Environment Variable (optional)",
  "例如 MCP_TOKEN": "e.g. MCP_TOKEN",
  "这里填写变量名，令牌值放在本机的 .env.local 或启动环境里。": "Enter the variable name here. Set its value in .env.local or in the environment that starts the app.",
  "环境变量名": "Environment Variable",
  "正在检查连接…": "Checking connection…",
  "检查连接": "Check Connection",
  "连接成功。勾选要交给 Agent 使用的工具，再保存设置。": "Connected. Select the tools the agent can use, then save your settings.",
  "连接成功。服务没有提供工具。": "Connected. This server did not provide any tools.",
  "开放全部工具": "Enable all tools",
  "的可用工具": "Tools",
  // ── 带 ${变量} 的模板文案（translate 第三层替换）──
  "将「${title}」移出历史对话？代码改动会保留在独立工作目录。": "Remove “${title}” from chat history? Its code changes will remain in the workspace.",
  "安装 MCP · ${id}": "Install MCP · ${id}",
  "${name}的可用工具": "Tools for ${name}",
  // ── 后端接口错误（route.ts）与安装流程状态（sessions.ts / installations.ts）──
  "请选择一个关联了 Git 仓库的项目。": "Select a project linked to a Git repository.",
  "请从本机访问。": "Access this app from the same computer.",
  "无法读取本机设置。请检查设置文件及其权限。": "Could not read local settings. Check the settings file and its permissions.",
  "无法读取索引。请检查本机 Git 仓库和 PostgreSQL 连接。": "Could not read the index. Check the local Git repository and PostgreSQL connection.",
  "找不到该会话。": "Conversation not found.",
  "找不到该接口。": "Endpoint not found.",
  "请通过本机网页提交任务。": "Submit tasks from the local web app.",
  "请求需要使用 JSON。": "This request requires JSON.",
  "无法检查 MCP 服务，请稍后重试。": "Could not check the MCP server. Try again.",
  "索引已中断或超时。": "Indexing was interrupted or timed out.",
  "索引失败。请检查仓库和连接设置。": "Indexing failed. Check the repository and connection settings.",
  "用户停止了运行。": "The user stopped the run.",
  "安装请求格式不正确。": "The installation request is invalid.",
  "找不到该安装请求。": "Installation request not found.",
  "对话仍在运行，或该安装请求已处理。": "The conversation is still running or this installation request has already been handled.",
  "无法处理安装请求，请检查本机数据目录。": "Could not process the installation request. Check the local data directory.",
  "无法导入 Skill。请检查个人 Skills 目录的写入权限。": "Could not import the Skill. Check write permissions for your personal Skills directory.",
  "无法保存项目，请检查本机数据目录和 Git 配置。": "Could not save the project. Check the local data directory and Git settings.",
  "无法保存到本机。请检查项目数据目录的写入权限。": "Could not save locally. Check write permissions for the app data directory.",
  "请输入 1 到 12,000 字的任务。": "Enter a task between 1 and 12,000 characters.",
  "找不到该项目。": "Project not found.",
  "请先在网页设置中填写模型名称和 API 地址。": "Enter a model ID and API base URL in Settings first.",
  "这条会话仍在运行。": "This conversation is still running.",
  "请通过本机网页删除对话。": "Delete conversations from the local web app.",
  "对话正在运行或删除中，请稍后再试。": "This conversation is running or being deleted. Try again shortly.",
  "无法删除对话，请检查本机数据目录的写入权限。": "Could not delete the conversation. Check write permissions for the local data directory.",
  "服务在安装过程中重启了。请从设置或 /skill 核对结果后再发起安装。": "The server restarted during installation. Check Settings or /skill before trying again.",
  "服务曾中断。可以发送一条新消息，在已有改动的基础上继续。": "The server was interrupted. Send a new message to continue from the existing changes.",
  "已取消安装。": "Installation canceled.",
  "正在安装，请在此查看结果。": "Installing. The result will appear here.",
  "正在安装扩展": "Installing extension",
  "安装完成": "Installation complete",
  "安装已停止或超时。请核对已安装的扩展后再试。": "Installation stopped or timed out. Check the installed extensions before trying again.",
  "安装失败。": "Installation failed.",
  // ── 工具中文名（toolLabels）与 Agent 主流程提示（sessions.ts）──
  "查看文件列表": "List files",
  "搜索仓库": "Search repository",
  "读取文件": "Read file",
  "批量读取文件": "Read multiple files",
  "修改文件": "Edit file",
  "运行测试": "Run tests",
  "无法初始化追踪，请检查 LangSmith 设置。": "Could not start tracing. Check your LangSmith settings.",
  "请在 LangSmith 登记 Agent，再在网站设置里填写 Agent ID 和密钥。": "Register an agent in LangSmith, then enter its Agent ID and API key in Settings.",
  "连接 MCP 服务": "Connect to MCP servers",
  "加载 Skill": "Load Skill",
  "读取 Skill 资料": "Read Skill reference",
  "准备安装": "Prepare installation",
  "未知工具": "Unknown tool",
  "本轮最多可以提出 4 项安装。": "You can request up to four installations per turn.",
  "已准备安装方案，等待用户在对话中确认。": "The installation is ready to review and is waiting for confirmation in the chat.",
  "此操作在当前会话中不可用。": "This operation is unavailable in this conversation.",
  "工具已中断。": "The tool was interrupted.",
  "工具执行失败。": "The tool failed.",
  "当前可用的 Skills": "Available Skills",
  "个人": "Personal",
  "当前没有可用的 Skills。请在设置的「MCP 与 Skills」查看存放目录。": "No Skills are available. See Settings → MCP & Skills for the directory.",
  "按指定 Skill 开始。若缺少任务信息，请先询问。": "Start with the selected Skill. Ask a question if the task needs more information.",
  "检索仓库索引": "Search the repository index",
  "当前提交没有匹配的索引片段，助手仍可直接搜索和读取文件。": "No indexed excerpts matched this commit. The agent can still search and read files directly.",
  "索引暂时不可用，助手将使用仓库工具。": "The index is unavailable. The agent will use the repository tools.",
  "模型返回了未结构化的工具调用，可以在同一对话里继续。": "The model returned an unstructured tool call. You can continue in this conversation.",
  "模型未返回最终回复，可以查看已有工具记录。": "The model did not return a final answer. You can review the tool records.",
  "助手连续重复相同的工具操作，已暂停并保留进度。": "The agent repeated the same operations, so the run paused and saved its progress.",
  "先处理这轮安装请求，其他工具可在下一轮调用。": "Handle this installation request first. Other tools can be used in the next turn.",
  "等待确认安装": "Waiting for installation confirmation",
  "安装方案已准备好。请在卡片上确认后开始安装。": "The installation is ready. Confirm it on the card to begin.",
  "安装方案已准备好。请在下方逐项确认。": "The installations are ready. Review and confirm each one below.",
  "接近本轮运行时限，可以在同一对话里继续。": "This run is near its time limit. You can continue in this conversation.",
  "本轮运行超时。可以发送一条新消息继续。": "The run timed out. Send a new message to continue.",
  "运行失败。": "The run failed.",
  "正在处理": "Working",
  // ── 设置校验错误（settings.ts）与模型服务错误（model.ts）──
  "MCP 地址须使用 HTTP 或 HTTPS，不能包含凭证、查询参数或片段。远程令牌须通过 HTTPS 发送。": "Use an HTTP or HTTPS MCP URL without credentials, a query string, or a fragment. Remote tokens require HTTPS.",
  "MCP 服务 ID 不能重复。": "MCP server IDs must be unique.",
  "测试命令应为 JSON 数组，例如 [\"node\",\"--test\"]。": "The test command must be a JSON array, such as [\"node\",\"--test\"].",
  "请检查 MCP 服务配置。": "Check the MCP server configuration.",
  "请输入有效的 HTTP 或 HTTPS API 地址，密钥请填在独立的密钥栏。": "Enter a valid HTTP or HTTPS API URL. Put the key in the separate key field.",
  "最多可保存 6 个 MCP 服务。": "You can save up to six MCP servers.",
  "请填写 LangSmith 中注册的 Agent ID，例如 local-coding-agent。ID 以小写字母开头，使用小写字母、数字和连字符。": "Enter the Agent ID registered in LangSmith, such as local-coding-agent. Start with a lowercase letter and use lowercase letters, digits, and hyphens.",
  "LangSmith 工作区 ID 应为 UUID。": "The LangSmith workspace ID must be a UUID.",
  "更换 LangSmith 地区时，请填写新密钥或清除原密钥。": "When changing the LangSmith region, enter a new key or clear the existing key.",
  "启用 LangSmith 前，请填写 LangSmith API 密钥。": "Enter a LangSmith API key before enabling tracing.",
  "设置字段格式有误，请检查输入内容。": "One or more settings are invalid. Check the fields and try again.",
  "数据库连接串应以 postgresql:// 或 postgres:// 开头。": "The database connection string must start with postgresql:// or postgres://.",
  "对话模型 API": "chat model API",
  "向量模型 API": "embeddings API",
  "模型服务地址需要使用 HTTP 或 HTTPS。": "The model API URL must use HTTP or HTTPS.",
  "模型服务请求超时。": "The model request timed out.",
  "模型服务连接中断或未返回有效的流式回复。": "The model connection dropped or returned an invalid stream.",
  "模型服务没有返回回复。": "The model returned no response.",
  "模型返回了格式不完整的工具调用。": "The model returned an incomplete tool call.",
  "模型返回的工具调用缺少名称或编号。": "The model returned a tool call without a name or ID.",
  "模型尚未完成工具调用。": "The model did not finish its tool call.",
  // ── 演示模式预设回复（model.ts 的 runDemo）──
  "示例仓库当前测试已通过。右侧可以查看此会话的文件改动。": "The example repository tests already pass. Use the panel on the right to review this conversation's changes.",
  "尝试修改示例函数时遇到了问题。展开工具记录可以查看原因。": "The agent could not edit the sample function. Expand the tool record for details.",
  "已修改 `src/unique-entries.mjs`，去重时会保留空字符串。`filter(Boolean)` 原先会在去重前把空字符串也过滤掉。修改后，保留空字符串和保持原顺序这两个测试均已通过。你可以在代码审查栏查看具体改动。": "I updated `src/unique-entries.mjs` to preserve empty strings during deduplication. Previously, `filter(Boolean)` dropped them before deduplication. Both tests passed, including the test that checks the original order. Open Code Review to see the diff.",
  "已修改去重函数，测试仍有失败。展开最近一次测试记录可以查看具体断言。": "I updated the deduplication function, but a test is still failing. Expand the latest test result to see the assertion.",
  "已在示例仓库创建 `docs/usage.md`，你可以在右侧查看新增内容。": "I created `docs/usage.md` in the example repository. Use the panel on the right to review it.",
  "示例文档 `docs/usage.md` 已存在，可以在右侧查看。": "The example already contains `docs/usage.md`. Use the panel on the right to review it.",
  "这是一个演示列表去重的 JavaScript 仓库。核心函数 `uniqueEntries` 位于 `src/unique-entries.mjs`，对应测试位于 `tests/unique-entries.test.mjs`。你可以继续让我修复空字符串被丢弃的问题。": "This example repository demonstrates list deduplication in JavaScript. The `uniqueEntries` function is in `src/unique-entries.mjs`, and its tests are in `tests/unique-entries.test.mjs`. Ask me to fix the bug that drops empty strings.",
  "你好，我是本机的代码助手。示例环境用内置回复演示工作流程，你可以问我这个仓库做什么、让我修复空字符串被丢弃的问题，或者让我创建一份使用说明。配置模型服务后，就能在同一个对话框里自由交流和处理自己的代码。": "Hello! The demo uses scripted responses to show the workflow. Ask what this repository does, request a fix for the bug that drops empty strings, or ask for a usage guide. Configure a model to work with your own code in this chat.",
  // ── Skill 加载与 MCP 运行时提示（skills.ts / mcp.ts）──
  "SKILL.md 开头的 YAML 无法读取。请检查 name 和 description。": "Could not read the YAML at the start of SKILL.md. Check name and description.",
  "SKILL.md 开头需包含有效的 name 和 description。名称可用小写英文字母、数字和连字符。": "SKILL.md must begin with a valid name and description. Use lowercase letters, digits, and hyphens for the name.",
  "本轮已加载 3 个 Skills。": "This turn has already loaded three Skills.",
  "SKILL.md 缺少 YAML 元数据。": "SKILL.md is missing its YAML front matter.",
  "…请用 read_skill_resource 分段读取 SKILL.md。": "…Use read_skill_resource to read SKILL.md in sections.",
  "请先加载这个 Skill。": "Load this Skill first.",
  "请选择 Skill 中的可见资源文件。": "Choose a visible file in the Skill directory.",
  "…请缩小读取范围。": "…Request a smaller range of lines.",
  "无法读取连接设置。": "Could not read the connection settings.",
  "无法读取工具列表。请检查启动命令、参数和 MCP 服务输出。": "Could not list tools. Check the launch command, arguments, and MCP server output.",
  "无法读取工具列表。请检查 Streamable HTTP 地址、认证和服务状态。": "Could not list tools. Check the Streamable HTTP URL, authentication, and server status.",
  "参数不符合 MCP 工具定义。": "The arguments do not match the MCP tool schema.",
  "MCP 工具未返回文本。": "The MCP tool did not return text.",
  "…输出已截断。": "…Output truncated.",
  "MCP 工具调用失败或超时。请检查服务状态。": "The MCP tool call failed or timed out. Check the server status.",
  // ── LangSmith 上传错误（tracing.ts）──
  "HTTP 401，检查 LangSmith 密钥和数据地区。": "HTTP 401. Check the LangSmith API key and region.",
  "HTTP 403，此密钥需要填写 LangSmith 工作区 ID。": "HTTP 403. This key requires a LangSmith workspace ID.",
  "HTTP 403，检查密钥是否有目标工作区的追踪写入权限。": "HTTP 403. Check that the key can write traces to the target workspace.",
  "HTTP 404，确认已在这个工作区登记 Agent，并核对 Agent ID 和环境。": "HTTP 404. Confirm the agent is registered in this workspace and check its ID and environment.",
  "HTTP 409，检查目标 Agent 是否已归档。": "HTTP 409. Check whether the target agent is archived.",
  "HTTP 429，LangSmith 请求达到频率限制，请稍后再试。": "HTTP 429. The LangSmith rate limit was reached. Try again later.",
  "连接 LangSmith 超时，请检查网络和数据地区。": "The LangSmith connection timed out. Check your network and region.",
  "未收到 LangSmith 的成功响应，请检查网络和数据地区。": "LangSmith did not confirm the upload. Check your network and region.",
  // ── Skill 安装链接校验（installations.ts）──
  "请提供公开 GitHub 仓库或 Skill 文件夹的 HTTPS 链接。": "Provide an HTTPS link to a public GitHub repository or Skill folder.",
  "Skill 链接中的路径无法读取。": "Could not read the path in the Skill link.",
  "请提供包含仓库名的 GitHub 链接。": "Provide a GitHub link that includes the repository name.",
  "请提供公开 GitHub 仓库、Skill 文件夹或直接指向 SKILL.md 的链接。": "Provide a public GitHub repository, a Skill folder, or a direct SKILL.md link.",
  "Skill 文件超过了下载大小限制。": "The Skill file exceeds the download size limit.",
  "这个 Skill 目录太大，无法一次安装。": "This Skill folder is too large to install at once.",
  "这个目录里没有 SKILL.md。请发包含该文件的具体 Skill 文件夹链接。": "This folder does not contain SKILL.md. Provide a link to the specific Skill folder.",
  "这个 Skill 包含超过 80 个文件。": "This Skill contains more than 80 files.",
  "服务已连接，但没有发现可用工具。": "The server connected, but no usable tools were found.",
  // ── 工作目录与内置工具错误（workspace.ts）──
  "Git 命令失败": "The Git command failed",
  "文件路径超出允许范围。": "The file path is outside the allowed area.",
  "文件路径超出工作目录。": "The file path is outside the workspace.",
  "工具只处理工作目录中的普通文件。": "Select a regular file inside the workspace.",
  "请选择小于 96 KB 的文本文件。": "Choose a text file smaller than 96 KB.",
  "工具支持 UTF-8 文本文件。": "The tool supports UTF-8 text files.",
  "文件已经存在。请先读取，再使用 replace_text。": "The file already exists. Read it first, then use replace_text.",
  "…输出已截断，请指定更小的行范围。": "…Output truncated. Request a smaller range of lines.",
  "没有匹配的文件。": "No matching files.",
  "结果达到上限，可按路径前缀缩小搜索范围。": "The result limit was reached. Narrow the search with a path prefix.",
  "没有找到匹配内容。": "No matches found.",
  "读取失败。": "Could not read the file.",
  "替换内容需要在文件中准确匹配一次。": "The text to replace must appear exactly once in the file.",
  "此仓库尚未配置测试命令。": "This repository has no test command configured.",
  "测试命令超时": "The test command timed out",
  // ── 项目创建与索引错误（projects.ts / rag.ts）──
  "请填写本机文件夹路径，项目名称最多 80 字。": "Enter a local folder path and a project name of up to 80 characters.",
  "请输入本机文件夹的完整路径。": "Enter the full path to a local folder.",
  "找不到该文件夹，或当前服务没有读取权限。": "The folder was not found or the app cannot read it.",
  "请先选择索引项目，并保存 PostgreSQL 连接串、向量 API 地址和向量模型。": "Select a project to index and save the PostgreSQL connection string, embeddings API URL, and model first.",
  "已有索引任务正在运行。": "An indexing task is already running.",
  "无法读取仓库提交。请检查路径并确认仓库已有提交。": "Could not read the repository commit. Check the path and make sure the repository has a commit.",
  "当前提交没有可索引的代码或文档。": "The current commit has no code or documents to index.",
  "向量生成失败。请检查向量 API 地址、模型名称和密钥。": "Could not generate embeddings. Check the API URL, model ID, and key.",
  "向量服务返回了不一致的数据。": "The embeddings service returned inconsistent data.",
  "无法写入 PostgreSQL。请检查连接串，以及数据库账户的建表和写入权限。": "Could not write to PostgreSQL. Check the connection string and the database user's permissions to create and write tables."
};
