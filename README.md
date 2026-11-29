# Code Assistant

Code Assistant is a local web-based coding agent built with Next.js, React, TypeScript, and LangChain. Give it a Git repository or a project folder and describe a task. It can inspect the code, apply a change in a separate workspace, run the project's configured tests, and show the resulting diff in the browser.

## Quick start

Requires **Node.js 22.18 or later** and **Git**.

```sh
npm ci
npm run dev
```

Open the URL printed in the terminal, usually [http://127.0.0.1:3000](http://127.0.0.1:3000). On Windows, you can also launch [start-local.cmd](start-local.cmd). The interface uses Simplified Chinese.

To try the built-in demo, choose the example repository and send the suggested fix. The demo uses a scripted response to reproduce a failing test, apply a fix, and run the test again. It runs the Git and test commands locally, so you can inspect both test results and the diff without configuring a model.

## Connect a model and a project

1. Open **Settings → Model Service**. Enter a model ID, the base URL of an OpenAI Chat Completions-compatible API, and an API key if the provider requires one. Use a model that supports tool calling for repository tasks.
2. Select **New Project** in the sidebar and enter the absolute path to your project. To enable tests, enter a command as a JSON array, such as `["node", "--test"]`.
3. Start a conversation from that project. Ask the agent to inspect or change the code, then expand the tool records and review the diff.

Git sessions start from the repository's `HEAD` and reuse a detached worktree for subsequent turns. For regular folders, the app creates a local snapshot and skips symbolic links, environment secret files, and common dependency caches. Install any required dependencies in the session workspace before asking the agent to run tests.

The review panel can copy the diff. Conversation events are stored as JSONL under `.agent-data/sessions/`. The worktree is available under `.agent-data/worktrees/<session-id>/` for further editing. Streaming reconnects can replay missing events using the last received event ID.

## MCP and Skills

Use either a general or a project conversation to ask the agent to install an extension. For example:

- Install the MCP service at `https://example.com/mcp`.
- Install the MCP server from the npm package `@modelcontextprotocol/server-filesystem` for the directory I specify.
- Install the Skill from this public GitHub folder containing `SKILL.md`.

The agent prepares an installation card with the source and, for MCP, the requested tools. Confirm the card to install. MCP services are checked before they are saved. A GitHub Skill folder is downloaded with its supporting files. A direct raw `SKILL.md` link installs that file alone. The extension is available on the next turn after a successful install.

You can also add servers manually under **Settings → MCP & Skills**. The app supports local stdio and remote Streamable HTTP. Use **Check Connection** to discover tools, then select the tools to expose to the model. For a service that requires a bearer token, set it in the local environment and provide the variable name in Settings.

Send `/skill` to list available Skills, or `/skill review-diff Please review these changes` to select one by name. Personal Skills are stored in `.agent-data/skills/` by default. Project Skills can live under `.agents/skills/` or `.claude/skills/`. Each Skill lives in its own directory with a `SKILL.md` file containing a name, description, and instructions. The model sees the metadata first and loads the instructions and supporting text as needed.

## Repository RAG and tracing

**Repository RAG.** Under **Settings → PostgreSQL & Repository Search**, configure a PostgreSQL connection and an OpenAI-compatible embeddings API. Select a Git project and build its index. The index is tied to a commit. Retrieved snippets include repository paths and line numbers. Embeddings are stored in PostgreSQL as `real[]`, and cosine similarity is calculated in the app. The index supports up to 350 candidate files and 700 chunks, with up to five retrieved snippets added per turn.

**LangSmith tracing.** Register an Agent ID in LangSmith, then configure the same ID, region, environment, and API key under **Settings → LangSmith**. Tracing records model and tool names, timings, outcomes, retrieval counts, and provider-reported token usage. Message bodies, code, diffs, and test output are kept in the local conversation log.

## Architecture

| Layer | Implementation |
| --- | --- |
| Web workbench | Next.js App Router and React provide the chat, tool timeline, and diff review. Markdown replies support GitHub-flavored tables. [Workbench](app/workbench.tsx) |
| Agent runtime | LangChain connects to the model. A custom loop validates tool calls, executes them, and returns the results to the model. It pauses on repetitive calls or when the turn approaches its time budget. [Runtime](lib/sessions.ts) |
| Workspace tools | Git worktrees or local snapshots hold task changes. Built-in tools search and edit files, generate diffs, and run the user-configured test command. [Workspace tools](lib/workspace.ts) |
| Extensions | The official TypeScript MCP client discovers and calls enabled tools. Skills supply instructions and supporting material on demand. [MCP](lib/mcp.ts) · [Skills](lib/skills.ts) |
| Local state | JSONL stores conversation events. SSE streams them back to the browser and supports replay after a reconnect. [API routes](app/api/agent/) |

The server listens on loopback by default. Test commands and stdio MCP servers run with the local service user's permissions. A worktree separates repository changes. Process permissions depend on the environment running the app. The configured model can receive conversation content, selected repository snippets, and tool results, so connect services and repositories you trust. Locally saved API keys and database connection strings are stored in plaintext in `.agent-data/settings.json`. Set `AGENT_DATA_DIR` to use another data directory.

## Build

```sh
npm run typecheck
npm run build
npm start
```

## License

All rights to the original project code and documentation are reserved. Offering this project or a modified version as a paid website or other paid hosted service requires prior written permission. See [LICENSE](LICENSE).
