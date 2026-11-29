# Code Assistant

**Code Assistant is a browser-based coding agent for local projects.** Start it on your computer and open a tab in your usual browser. Ask for a change, follow the agent's tool calls, and review the test results and Git diff on the same page.

If you usually work with Codex or Claude Code through a desktop app or terminal, Code Assistant puts that local coding workflow in a browser tab. A service on your computer handles file access, Git operations, and tests. [Codex quickstart](https://learn.chatgpt.com/docs/quickstart) · [Claude Code desktop docs](https://code.claude.com/docs/en/desktop)

## Why use Code Assistant?

- **Try a full run before setting up a model.** The built-in demo runs a failing test, applies a fix, and runs the test again. You can inspect the actual test output and diff.
- **Review a patch in the same tab.** Each Git conversation gets a separate worktree. Check the diff and test results next to the chat, then copy the patch to use in your own branch.
- **Pick up where you left off.** Reopen a saved conversation to get back to its tool history and worktree. If the connection drops during a run, the page can recover missed events after reconnecting.
- **Install extensions from chat.** Give the agent an MCP server or Skill source, then confirm the installation in chat. You can use the extension in your next message once installation succeeds.

## Quick start

Requires **Node.js 22.18 or later** and **Git**.

```sh
npm ci
npm run dev
```

Open the URL shown in the terminal, usually [http://127.0.0.1:3000](http://127.0.0.1:3000). On Windows, you can also double-click [start-local.cmd](start-local.cmd). The interface is in Simplified Chinese.

To try the demo, select the example repository and send the suggested bug-fix request. The demo follows a script that reproduces the failing test, applies a fix, and runs the test again. The Git commands and tests run locally, and you can review the results and diff before setting up a model.

## Connect a model and a project

1. Open **Settings → Model Service**. Choose a model with tool calling support. Enter the model ID, the base URL for an OpenAI Chat Completions API or compatible endpoint, and an API key if required.
2. Click **New Project** in the sidebar and enter the full path to your project folder. To let the agent run tests, give it a command as a JSON array, such as `["node", "--test"]`.
3. Start a conversation in the project. Ask the agent to inspect or change the code. Expand a tool call to see what happened, and open the review panel to see the diff.

Each Git conversation gets a detached worktree based on the repository's `HEAD`. Later messages in the same conversation use that worktree. For folders outside Git, the app makes a local copy and skips symbolic links, environment secrets, and common dependency caches. If your tests need dependencies, install them in the session workspace first.

Copy the diff from the review panel or continue editing in `.agent-data/worktrees/<session-id>/`. The app saves conversation events as JSONL in `.agent-data/sessions/`. If the stream drops, the browser can reconnect and pick up from the last event it received.

## MCP and Skills

Ask the agent to install an MCP server or a Skill in any model-backed conversation. Try one of these requests:

- Install the MCP service at `https://example.com/mcp`.
- Install `@modelcontextprotocol/server-filesystem` for this directory.
- Install the Skill from this public GitHub folder containing `SKILL.md`.

The agent shows the source and any requested MCP tools before installing the extension. Review the details and click **Confirm Install**. The app tests the MCP connection before saving the server. For a Skill, use a GitHub folder link to include supporting files or a raw `SKILL.md` link to install just that file. You can use the extension in your next message after the installation succeeds.

You can also add MCP servers in **Settings → MCP & Skills**. The app supports local stdio and remote Streamable HTTP. Click **Check Connection** to see the server's tools, then choose which ones the model can use. If a server requires a bearer token, set it as a local environment variable and enter the variable name in Settings.

Send `/skill` to see what's available. To pick a Skill, use its name, as in `/skill review-diff Please review these changes`. The default directory for personal Skills is `.agent-data/skills/`. For a project Skill, place its folder under `.agents/skills/` or `.claude/skills/`. Give each Skill a `SKILL.md` file with a name, description, and instructions. The agent starts with the name and description, then loads the instructions and any supporting text it needs.

## Repository RAG and tracing

**Repository search (RAG).** In **Settings → PostgreSQL & Repository Search**, enter your PostgreSQL connection details and configure an OpenAI-compatible embeddings API. Choose a Git project and build the index for its current commit. Search results include file paths and line numbers. PostgreSQL stores embeddings as `real[]`, and the app ranks them by cosine similarity. The index considers up to 350 files and stores up to 700 chunks. A turn can include up to five retrieved snippets.

**LangSmith tracing.** Register an Agent ID in LangSmith, then enter it in **Settings → LangSmith** along with your region, environment, and API key. Traces include model and tool names, timings, outcomes, retrieval counts, and any token counts the provider reports. The app keeps message text, code, diffs, and test output in the local conversation log.

## Architecture

| Layer | Implementation |
| --- | --- |
| Web interface | Next.js App Router, React, and TypeScript power the chat, tool log, and diff viewer. Replies support GitHub-flavored Markdown tables. [Workbench](app/workbench.tsx) |
| Agent runtime | LangChain connects to the model. The app validates tool calls, runs them, and sends the results back to the model. It pauses when calls repeat or the turn is about to time out. [Runtime](lib/sessions.ts) |
| Workspace tools | Each conversation gets a Git worktree or a local copy of the project. Built-in tools search and edit files, show diffs, and run the configured test command. [Workspace tools](lib/workspace.ts) |
| Extensions | The official TypeScript MCP client discovers and calls enabled tools. The agent loads Skill instructions and supporting files as needed. [MCP](lib/mcp.ts) · [Skills](lib/skills.ts) |
| Local state | The app saves events as JSONL and streams them to the browser over SSE. When the browser reconnects, it can recover missed events. [API routes](app/api/agent/) |

The server listens on localhost by default. Test commands and stdio MCP servers run under the account that starts the app. Worktrees keep each conversation's changes in a separate directory. Model requests can include chat messages, code snippets, and tool results. Any API keys and database connection strings you save are stored in plaintext in `.agent-data/settings.json`. Set `AGENT_DATA_DIR` to use a different directory.

## Build

```sh
npm run typecheck
npm run build
npm start
```

## License

All rights reserved. Get permission from the copyright holder before using Code Assistant or a modified version to run a paid website or other paid hosted service. See [LICENSE](LICENSE).
