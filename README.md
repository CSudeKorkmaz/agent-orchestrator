# ADE — Agentic Development Environment

An in-house, multi-agent development environment: **Tauri v2 desktop client** + **Rust control plane** + **custom agent engine**.
Architecture decisions and the "now / conditional / later" table: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Desktop app (local mode, default)

When the app opens, the agent engine starts **inside the app, on this computer**; no sign-in is needed. The agents are the
coding tools you have installed (Claude Code, Codex, Cursor Agent, OpenCode, Gemini CLI; in terminal mode also Qwen, Copilot,
Aider, Goose, Amp), and they run on your own subscriptions.

```bash
corepack pnpm install
corepack pnpm dev                 # opens the Tauri app; the engine starts by itself
```

- **First launch**: how you work (Chat / Terminal), the default among the agents found on the computer, YOLO (no permission prompts) and the theme
  (dark / light / high contrast). All of it can be changed later in Settings (Ctrl+,) or from the top bar of each workspace.
- **Left rail**: ⋯ menu (File / Edit / View / Window), Workspaces, Activity, Tasks, Automations.
- **Workspaces**: bots, projects and workspaces. The first launch creates the `~/ade/projects/Home` repository and
  **My workspace**, which runs in that folder. "Add project" adds any git folder on the computer; every new task opens on a separate branch
  of that repository as a git worktree under `~/ade/worktrees/<project>/<branch>` (the main folder is not touched).
- **Workspace screen**: a shell in the folder, the selected agent (chat, or the agent's own terminal interface) and
  a review panel: turns (automatic restore point before/after each turn, turn diff, "Restore to here"), changes, preview.
- **Status engine**: watches the output of agents in terminal mode: Running / Waiting for approval / Waiting for you / Finished. When a run ends
  and files changed, it takes a restore point. The Activity screen shows "Waiting for you" at the top.
- Terminals survive panel, tab and interface reloads; they stop when the app closes (the engine lives inside the app).
- To develop in the browser: `ade-server local --data-dir .ade-local` (the address is printed, the session key is written to
  `.ade-local/local-token`). Set `ADE_HOME` to use a folder other than `~/ade`.

## Team server (optional)

Requirements: Rust (stable), Node 20+, git, and on Linux `webkit2gtk-4.1` and a running Secret Service (GNOME Keyring/KWallet).
If you do not have `npm`, use `corepack pnpm …`.

```bash
./scripts/dev-setup.sh            # demo repo + admin user + "demo" project; API key in .ade-data/dev-api-key.txt
target/debug/ade-server serve     # http://127.0.0.1:8787
corepack pnpm install
corepack pnpm dev                 # opens the Tauri app
```

In the app, the server address is `http://127.0.0.1:8787` and the API key is the value in `.ade-data/dev-api-key.txt`.
For a real model, set the `ADE_ANTHROPIC_API_KEY` environment variable on the server (or define a vLLM endpoint in `ade-server.toml`) and register the project with `--allow-external-llm`.

## What the interface offers

- **Review changes** (full screen): the whole branch or only uncommitted changes, line numbers, F7 / Shift+F7 to move between changes. Lines written by the agent and not edited by hand since are marked with a purple bar.
- **Note on a line → send to agent**: leave a note with the + next to a line (Shift+click for a range); "Send to agent" turns all notes into one instruction with file:line references. Notes are stored on this device.
- **Git flow** (right panel): AI commit message → Commit → Push (never to the main branch, never forced) → PR/MR link (GitHub, GitLab, Bitbucket) and AI-written PR text.
- **Persistent terminal**: the shell lives on the server; it keeps running when the panel, the app or the VPN closes, and recent output comes back on reconnect.
- **Add files with @** in the message box.
- **Race**: give the same task to several models in separate workspaces and compare duration, steps, tokens, tests and changes side by side; pick the winner and delete the others.
- **New task** (Ctrl+N or the button at the top left): project, branch, instructions and model in one window. The workspace name is derived from the instructions; selecting several models (Ctrl+click) turns the task into a race.
- **Start from an issue**: GitHub and GitLab issues are detected from the repository address; Jira (`jira:KEY`) and Linear (`linear:TEAM`) are connected in the project settings. Access tokens live on the server (`ADE_GITHUB_TOKEN`, `ADE_GITLAB_TOKEN`, `ADE_JIRA_URL` + `ADE_JIRA_TOKEN` [+ `ADE_JIRA_EMAIL`], `ADE_LINEAR_API_KEY`).
- **Chat + terminal**: "Terminal" in the chat header opens the workspace shell next to the chat.
- **Preview and design mode**: the Preview tab in the right panel lists the development servers running in the workspace and opens the app in a separate window through ADE (including Vite HMR). With "◆ Design mode" on the page, clicking an element adds its HTML and computed styles to the message box. No screenshot is attached: the in-house model is text-only.
- **Merge into the main branch**: if enabled for the project (Administration → project settings), commits are added to the main branch without a PR; fast-forward when possible, otherwise a merge commit; on conflict nothing changes.
- **Archive**: the workspace folder is deleted, the branch and history are kept; it can be restored from the "Archive" section. A workspace with uncommitted changes is not archived.
- **Task board** (List / Board), today's usage per model in the status bar, token report per user/model in Administration → Usage.

## Administrator commands

```bash
ade-server user-add --name alice [--admin]      # prints the API key once
ade-server key-add --name alice                 # additional key
ade-server key-revoke --name alice              # revoke all of the user's keys
ade-server project-add --name api --repo git@git.corp:team/api.git --branch main \
    --test-command "cargo test" [--allow-external-llm] [--approval-mode always|risky|never]
ade-server models                               # enabled models
```

## Tests

```bash
cargo test                                      # unit tests: engine, policy, checkpoints, providers
cargo build -p ade-server && python3 scripts/e2e.py   # end to end: auth, parallel worktrees, approval, restart recovery, checkpoints, audit
cargo test -p ade-desktop -- --include-ignored  # includes the OS keychain (keyring) round-trip test
corepack pnpm typecheck
```

## Directory layout

```
crates/ade-protocol   REST + WS types (mirrored in apps/desktop/src/api/protocol.ts)
crates/ade-llm        Anthropic / OpenAI-compatible (vLLM) / Mock providers
crates/ade-agent      agent engine: state machine, tools, HITL policy, git checkpoints, MCP client
crates/ade-server     control plane: axum, SQLite, auth, worktrees, AI gateway, PTY, audit, CLI
apps/desktop          Tauri v2 (src-tauri: keyring + API proxy) + React/TS interface
proto/runner.proto    Phase 2 orchestrator ↔ runner gRPC draft
```

## Known limitations (MVP)

- Commands run on the server machine, in the worktree folder (`LocalRuntime`): **this is not a security boundary**. Real isolation comes with containers in Phase 2.
- No SSO; sign-in uses an API key. The OIDC + PKCE flow is described in the documentation.
- Authorization is coarse: every signed-in user sees all projects; project roles come in Phase 3.
- LLM responses are not streamed (there is a step-by-step event stream, but no token stream).
- The interface opened in the browser with `pnpm --dir apps/desktop dev` is for UI development only (it keeps the session token in sessionStorage).

## Cluster installation

Installing on the k3s + H200 cluster, the in-house model (vLLM) and connecting: [docs/DEPLOY-K3S.md](docs/DEPLOY-K3S.md).
