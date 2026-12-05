# Floorplan in Cursor and Grok

The same skill, scripts and map run when the host is Cursor or Grok. The scripts are plain Node. They do not require `CLAUDE.md` or the Claude Code CLI.

## What you need

- [Node.js](https://nodejs.org) 18 or newer.
- This repo (or a checkout of it). Cursor and Grok don't install it from the Claude or Codex marketplaces.

Point the agent at `skills/floorplan/SKILL.md` and ask, in plain words:

> Draw a floorplan of this codebase

If the status line at the top of that file is still the literal `` !`node ${CLAUDE_SKILL_DIR}/scripts/status.mjs` ``, the host didn't expand it. Use the folder that contains `SKILL.md` in every `node …/scripts/….mjs` command, and run `node <that folder>/scripts/status.mjs` yourself.

Names and descriptions are written by the agent in the session. `describe.mjs` only writes worksheets and empty JSON files. There is no separate naming step.

The map records who built it. Cursor is noticed from `CURSOR_AGENT`, `CURSOR_SESSION_ID` or `CURSOR_CONVERSATION_ID`. Grok is noticed from `GROK_AGENT`, `GROK_SESSION_ID` or `XAI_AGENT`. A Grok session that sets none of those should build with `--agent grok` (or `FLOORPLAN_AGENT=grok`). `XAI_API_KEY` does not mean "Grok built this map"; it only turns on the Ask bar.

## Asking with the Cursor CLI

No API key. The server uses the Cursor sign-in already on the machine (`agent login`). It runs the CLI in print mode and **ask mode**, which is read-only:

```bash
agent -p --mode ask --output-format stream-json --trust --workspace <project>
```

Floorplan never passes `--force` or `--yolo`. Those would allow edits. See the [Cursor CLI](https://cursor.com/docs/cli/overview) and its [parameters](https://cursor.com/docs/cli/reference/parameters).

From the project folder, after a map exists:

```bash
agent login
node floorplan/serve.mjs
```

To pin Cursor even when Claude Code or Codex is also installed:

```bash
FLOORPLAN_ASK_BACKEND=cursor node floorplan/serve.mjs
```

The server looks for `cursor-agent`, then `agent`. A generic `agent` is used only when its path or `--version` says Cursor, or when you point at it:

```bash
node floorplan/serve.mjs --cursor /path/to/agent
```

The Ask badge says **Cursor CLI**. The answer says **Answered by Cursor CLI**.

## Asking with Grok (`XAI_API_KEY`)

The xAI API has no disk access, so the map server keeps a small read-only tool loop: read a file, list one directory, or grep. Paths are resolved against the project root. `..`, absolute paths outside the project, and symlinks that leave the project are rejected. Reads and searches are size-capped. The model also gets a short overview of the map.

The key is read only by the server process and sent only as the `Authorization` header to `https://api.x.ai/v1/chat/completions`. It is not written into the page. Redirects are refused so the key is not forwarded. The server listens on `127.0.0.1` only.

```bash
XAI_API_KEY=your-key node floorplan/serve.mjs
```

To pin Grok, and optionally the model (the default is `grok-4.7`):

```bash
FLOORPLAN_ASK_BACKEND=grok FLOORPLAN_MODEL=grok-4.7 XAI_API_KEY=your-key node floorplan/serve.mjs
```

`FLOORPLAN_XAI_BASE_URL` overrides the API origin (http or https, no password in the URL). Leave it unset to use `https://api.x.ai/v1`.

The Ask badge says **Grok**, with the model. The answer says **Answered by Grok**.

## Which backend is chosen

1. `FLOORPLAN_ASK_BACKEND` or `--ask-backend` (`cursor`, `grok`, `claude` or `codex`). This pins one backend. If it isn't available, nothing else is tried. `--engine` and `FLOORPLAN_ENGINE` pin the same way.
2. Otherwise the agent that built the map, when that backend is available. A map Claude Code built still uses Claude Code when `claude` is installed.
3. Otherwise the first that is available, in this order: Cursor CLI, Grok (when `XAI_API_KEY` is set), Claude Code, Codex.

When none of them is available, the Ask bar lists how to set up all four. The page never includes the API key.

## What is still Claude-only

- **The skill frontmatter** (`allowed-tools`, `${CLAUDE_SKILL_DIR}`, and the `!` status command) is Claude Code's skill format. A test requires that allowlist to stay exactly Floorplan's own scripts, so it is unchanged. Cursor and Grok don't expand it; use the skill folder path, as above.
- **`CLAUDE.local.md`** is Claude Code's personal notes file. Floorplan writes it only when the map was built by Claude Code, and only if you say yes. Cursor and Grok builds leave project notes alone. There is no `AGENTS.md` equivalent, because that file is shared with the team.
- **Publishing to the Claude app** (`build.mjs --artifact`) is a Claude feature. In Cursor and Grok the map opens in the browser, from `node floorplan/serve.mjs`.
- **Plugin marketplaces** (`.claude-plugin`, `.codex-plugin`) are how Claude Code and Codex install Floorplan. Cursor and Grok follow `skills/floorplan/SKILL.md` directly.
- **Blueprint Change** from the Ask bar needs an answer held to a JSON schema. Claude Code, Codex and Grok can do that. The Cursor CLI's ask mode is not given Change, so it cannot edit the plan from the bar. Ask questions on the map, and edit the plan in the session.
