# Code Assistant

Code Assistant is a coding agent that you run locally and use in your browser. Like Codex, it can answer questions, explore a repository, create or edit files, and show you what changed and which tests it ran. It supports streaming responses and LangSmith tracing. The agent validates function calls with Zod and uses tool results to decide what to do next in a ReAct-style loop.

The interface supports **Simplified Chinese and English**. Switch languages under **Settings → General → Interface language**.

[简体中文 README](README.md)

If you have a rough idea, the assistant can help you pin down what to change before it starts editing.

- **Multi-agent collaboration.** Two agents review the request and plan acceptance checks in parallel. The primary agent handles execution, and an outcome reviewer checks the result against recorded evidence.
- **Long-term memory and context compaction.** Recall relevant project conventions in a new chat. When a conversation gets long, the app compacts older messages and tool records to make room for the current task.
- **Execution history and task evaluation.** See tool calls, retries, code changes, actual test results, and individual acceptance checks on the same page.

## Getting started

You need **Node.js 22.18 or later** and **Git**.

On Windows, double-click [start-local.cmd](start-local.cmd). It installs any missing dependencies and starts Next.js in a terminal. Leave that terminal open and visit the **Local** address it shows in your browser.

You can also start the app from the project directory.

```sh
npm ci
npm run dev
```

The default address is [http://127.0.0.1:3000](http://127.0.0.1:3000). If that port is in use, open the address printed in the terminal.

Before you configure a model, the welcome screen offers **Set up a model** and **Try the demo**. To see a sample run, choose **Try the demo** and send the prefilled request. The built-in example fixes a deduplication bug, runs tests, and shows the diff.

## Projects and conversation history

Click **New Project** in the sidebar and paste the full path to a local folder. If you leave the project name blank, the app uses the folder name. To let the assistant run tests, add a test command such as `["node","--test"]`. Click the **+** next to a project to start a conversation. Its chats appear under the project, and you can find standalone chats under **History**.

For a Git repository with at least one commit, the assistant works in a separate checkout called a Git worktree. For other folders, it makes a separate copy when you send the first message. The assistant edits files and runs tests in that workspace. The copy skips symbolic links, environment files that may contain secrets, and common dependency caches. If you need to install dependencies, follow the project's setup instructions in the session workspace.

Click the delete button next to a conversation and confirm to move its records to `.agent-data/deleted-sessions/<session-id>`. You can still find the code changes under `.agent-data/worktrees/<session-id>`.

## Connect your own model

Open **Settings** in the lower-left corner, fill in the **Model Service** settings, and click **Save Settings**. The new settings apply to your next message.

| Setting | What to enter |
| --- | --- |
| API URL | The base URL of an OpenAI Chat Completions-compatible service, such as `https://api.deepseek.com/v1`. |
| Model | The model ID from your provider. Repository tasks require a model that supports tool calling. |
| API key | Leave it blank if your provider needs no authentication. To keep a saved key, leave the field empty. Enter a new key to replace it, or use the clear option to remove it. |

New conversations use the configured model by default. A new Git conversation starts from the repository's `HEAD` and keeps its own checkout for later messages. If the project needs third-party dependencies, install them in that checkout. Tests run under the account that starts the app. Use test commands and repositories you trust. Your model provider receives your messages and the repository excerpts the assistant reads for the task.

Settings are saved locally in `.agent-data/settings.json`. API keys and database connection strings are stored in plaintext in that file. The settings page shows whether credentials have been saved. Environment variables provide the initial settings, and settings saved in the browser take precedence after the first save.

Copy the diff from the review panel, or open `.agent-data/worktrees/<session-id>` to inspect or edit the files yourself. You can find session IDs under `.agent-data/sessions/`. The app saves conversation events as JSONL. If the page reconnects, it uses event IDs to catch up on what it missed.

The assistant can search filenames and contents, then read specific lines from up to eight files in one call. A turn may pause when it nears its time limit, when tool calls repeat, or when the model returns a tool marker the app can't execute. The app keeps the tool records and edits. Send `continue` in the same conversation to pick up with the recent tool results.

## Clarify a request before editing

Suppose your starting point is “Make the homepage better.” Enter that in a chat with your configured model and click **Clarify request**. The assistant can read the relevant code and ask a question that affects the plan. For example, “Would you rather improve the mobile layout or make it easier for new users to find their way around?” Pick a suggested answer or write your own.

Once it has enough detail, the assistant proposes a goal, steps, assumptions, and acceptance checks. A mobile layout plan might focus on common screen widths and check for unwanted horizontal scrolling. The plan can also explain the trade-offs when there are several ways to make the change.

Reply with changes to the proposal or click **Run this plan** to start editing. If you already know what you want to change, send the request as usual.

## Multi-agent collaboration

Once you connect a model, send a task in a general or project conversation to start the workflow. All four roles use the model you configured in Settings.

1. The **Requirements agent** identifies the goal, constraints, and any decisions that need your input.
2. The **Verification planner** works in parallel with the requirements agent. It proposes observable acceptance checks and edge cases.
3. The **Primary agent** uses both reviews to decide whether to proceed, ask a question, or propose a plan. It calls tools, edits files, and runs tests. You approve proposed plans and extension installations.
4. The **Outcome reviewer** checks each acceptance criterion after a normal run using the reply, code diff, tool output, and test records. Checks with insufficient evidence are marked **Unverified**.

The primary agent can continue with the information it has if a review times out or returns an invalid response. Open **Execution** to see each role’s status, comments, and proposed checks.

## Follow the execution

The **Execution** panel shows the current request or approved goal, brief updates from the assistant, and a timeline of tool calls and results. Failed calls are marked. Expand a call to review details such as test output, or choose an earlier turn to see what happened then.

If the assistant goes off track, select **Stop and adjust** and send updated instructions in the same chat. Review any changes already made in **Code Review**.

The **Context** meter below the message box shows how much of the model's window the latest request used. Open it to see input tokens, output tokens when available, the model limit, and the remaining space. The app starts with an estimate and switches to the provider's count when available. Set the context limit in **Settings → Model Service** if the app does not recognize it.

## Context compaction

Before each model request, the app estimates the tokens used by messages and tool definitions and reserves room for the response. When the input reaches its budget, the app replaces some older messages with excerpts and removes earlier tool requests and their results in complete batches. The latest user request stays in the model input. You can review the full conversation and tool records in the original chat.

## Tool calls and failure recovery

- **Invalid arguments, denied access, or failed tests.** The agent receives the validation error and can correct its arguments. Two invalid calls to the same tool without a successful call in between disable it for the rest of the turn. Permission errors and failed assertions are returned immediately.
- **Transient failures and timeouts.** Local reads and tools marked read-only by a trusted MCP server can retry twice. Each read attempt has up to 12 seconds. The first attempt, backoff, and retries share up to 30 seconds and are capped by the time remaining in the turn. An HTTP `Retry-After` delay counts against that budget. **Stop and adjust** cancels any pending retry.
- **Writes and tests.** Each file edit, test, or potentially mutating MCP call gets one attempt. A test command normally has up to 60 seconds. An unconfirmed write pauses the turn. Check local changes in **Code Review** or verify the outcome in the external service, then continue in the same conversation.
- **Service isolation.** Each MCP service admits two concurrent calls. Three consecutive calls ending in a transient failure or timeout open its circuit for 30 seconds, followed by a single probe. Other services and local tools remain available. If a required tool is unavailable, the agent can save progress and pause the turn.

The **Execution** panel shows retry delays. Expand a tool result to see each attempt’s duration and failure reason. The evaluation endpoint reports actual retries in `retryAttempts` and calls that succeeded after a retry in `recoveredCalls`.

## Long-term memory

In a project chat, send “Remember that this project runs tests with `npm test`.” In a new chat for the same project, ask “What command runs the tests for this project?” The assistant can recall the stored convention, and **Execution** shows how many entries were saved or recalled.

Memory is stored locally as JSON, by default under `.agent-data/memory/`. It includes conventions you explicitly ask the assistant to remember, approved plans, and summaries of changes with passing local tests. Project memory belongs to the project. General-chat memory belongs to its conversation. Each turn can recall up to four entries using keyword matches with the current request.

## Task evaluation

- Open **Turn evaluation** in the **Execution** panel to see acceptance checks, evidence IDs, test status, elapsed time, and call counts. Checks are marked **Met**, **Unmet**, or **Unverified**. Local test status comes from the actual command, and edits after a passing test are marked as requiring a rerun.
- The local `GET /api/agent/evaluations` endpoint reports run completion, acceptance, test passes, tool failures, and P50/P95 latency. Use `limit` to set the sample size and `projectId` to filter by project. Acceptance and execution completion are reported separately, and turns awaiting confirmation are counted separately.

## Let the agent install extensions

In a general or project conversation, ask the agent to install an MCP server or a Skill. Here are a few examples.

- Install the MCP server at `https://example.com/mcp`.
- Install the MCP server from the npm package `package-name`.
- Install the Skill from this GitHub folder.

Once the agent knows the source, it shows an installation card. Confirm the install and the agent connects to the service or downloads the files. The result appears in the same chat, and you can use the extension in your next message.

- **MCP.** Use a Streamable HTTP URL or a public npm package. The card shows the URL or launch command and the tools the agent will enable. If the service requires a token, put it in the local environment or `.env.local` and give the agent the environment variable name. The app checks the connection before saving the server.
- **Skills.** Use a public GitHub repository, a specific folder containing `SKILL.md`, a GitHub link to that file, or a raw `SKILL.md` URL. Folder links include supporting files. A raw link installs just the file. Skills go into your personal collection. If that name is already in use, the app keeps the existing Skill.
- Click **Cancel** on the card to stop the request. You can also configure MCP servers and import Skills manually. The example repository uses its built-in demo script.

## Connect MCP tools manually

Open **Settings → MCP & Skills → Add Server**. Choose **Existing Server URL** if you have a URL, or **Start with a Local Command** if the service provides a launch command. Click **Check Connection**, select the tools the agent can use, and save your settings. Here are two example configurations.

```json
[
  {
    "id": "files",
    "transport": "stdio",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "D:/projects/example"],
    "tools": ["list_directory", "read_text_file"]
  },
  {
    "id": "internal",
    "transport": "http",
    "url": "https://mcp.example.com/mcp",
    "tokenEnv": "INTERNAL_MCP_TOKEN",
    "tools": []
  }
]
```

- In the local example, the command is `npx`. Add `-y`, `@modelcontextprotocol/server-filesystem`, and the repository path as separate arguments. You can install the package ahead of time if a first-time download might exceed the connection timeout.
- Remote servers use Streamable HTTP. If a server requires a static bearer token, set it in the local environment or `.env.local`, then enter the variable name under **Authentication and Environment Variables**. You can also pass selected environment variables to a local server. Restart the app after changing them.
- Enabled tools are available in general and project conversations. Discovery and tool calls have timeouts. If a connection fails, the tool log shows the error, and the agent can still use its other servers and local tools. The app exposes up to 24 MCP tools per turn. Large schemas also count toward the tool definition budget.
- Connect to servers you trust. A stdio server runs under the account that starts the app, and the server's own settings determine what it can access. The model can send task-related arguments to an MCP server. Tool results go into the model's context and the local conversation log.

## Use Skills

If you have just a `SKILL.md` file, open **Settings → MCP & Skills** and click **Import SKILL.md**. The app saves it as a personal Skill. If one with the same name already exists, the app asks you to change the name. If the Skill comes with references or scripts, copy the entire Skill folder to the personal directory shown in Settings. The default is `.agent-data/skills/`.

Put project Skills in `.agents/skills/<name>/SKILL.md` or `.claude/skills/<name>/SKILL.md`. For Git projects, the app reads Skills from the current conversation's checkout. If you just added a Skill to the original repository, commit it and start a new conversation for that project. You can turn off project Skills in Settings.

For example, create `review-diff/SKILL.md`. The folder name should match the `name` field.

```markdown
---
name: review-diff
description: Review repository changes and report findings without editing files.
---

Read the user's request, then check the relevant code and tests.
List the findings by impact and include file paths and line numbers.
Distinguish confirmed issues from anything that still needs checking.
```

In a model-backed conversation, send `/skill` to see the available Skills or `/skill review-diff Please review these changes` to pick one. You can also describe the task and let the model choose a Skill from its description. The app loads instructions as needed. The agent can read UTF-8 files in directories such as `references/` in sections. A Skill cannot run scripts automatically or grant the agent new permissions. A personal Skill takes precedence over a project Skill with the same name. The built-in demo follows its preset script.

## Repository search with RAG

1. Set up a PostgreSQL database. The database account needs permission to create, read, and write the index tables in its default schema.
2. Open **Settings → PostgreSQL & Repository Search**. Enter the connection string, the base URL of an OpenAI Embeddings-compatible service, and the embedding model ID. Add the provider's API key if needed.
3. Click **Save Settings**, select the linked Git project, and click **Build or Update Index**. The app shows the indexed commit and the number of files and text chunks.
4. Ask a question in a conversation for that repository. The assistant shows the file paths and line numbers for relevant excerpts and can read more from the current workspace. Rebuild the index when you want it to reflect a newer commit.

LangChain connects the chat and embedding models. The app stores embeddings in PostgreSQL as `real[]` arrays and calculates cosine similarity in the app. It adds up to five excerpts to a model request. The index uses common types of text files committed to Git and considers up to 350 candidate files and 700 chunks, which suits small local repositories. The app sends excerpts to your configured embedding service and stores them in PostgreSQL. The regular repository tools remain available if the database or index is unavailable.

## LangSmith tracing

In LangSmith, open **Tracing** and select **Connect an agent** to register the local assistant. You can use `local-coding-agent` as the Agent ID. In the app, go to **Settings → LangSmith**. Enter the same ID, select **Local** as the environment, and fill in your region and API key. Enable tracing and save. If you use an organization-level key, enter the workspace ID.

Send a new message to see the upload status in the conversation. Once LangSmith receives the trace, you can view the run and its steps in the environment you selected.

Traces include run IDs, model and tool names, timings, status, retrieval counts, and token usage reported by the provider. Message text, tool arguments, test output, code, and diffs stay in the local conversation records. If an upload fails, the conversation shows what to check, and the terminal logs the trace ID.

## Development and build

```sh
npm run typecheck
node --test tests/tool-policy.test.mjs
npm run build
npm start
```

- `app/workbench.tsx` renders the React chat, tool records, and diff review panel.
- `app/api/agent/[[...parts]]/route.ts` provides the conversation API and event stream.
- `lib/model.ts` connects to compatible model services and provides the built-in demo.
- `lib/agent-team.ts` handles requirements review, verification planning, and outcome review.
- `lib/agent-memory.ts` saves and retrieves local long-term memory.
- `lib/agent-context.ts` estimates the input budget and compacts context.
- `lib/agent-evaluation.ts` summarizes tool and test records and aggregates evaluation metrics.
- `lib/mcp.ts` discovers and calls enabled MCP tools.
- `lib/tool-policy.ts` handles tool timeouts, retries, and per-service circuit breakers.
- `lib/skills.ts` discovers `SKILL.md` files and loads instructions and references as needed.
- `lib/rag.ts` calls the embedding service, stores the repository index in PostgreSQL, and retrieves similar code and documentation.
- `lib/settings.ts` validates and saves local settings. The UI receives settings with credentials removed.
- `lib/workspace.ts` manages Git workspaces, file operations, and test commands.
- `lib/sessions.ts` saves conversations, calls the model, and records tool results.
