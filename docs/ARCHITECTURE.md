# ADE — Architecture Decision Document (v0.1)

> Status: **Accepted (for the MVP)** · Date: 2026-12-21
> This document compares the original requirements with our current constraints (no SSO, no Docker/K8s on the development machine) and decides what we build **now** and what we defer, **on which condition**.

---

## 0. Reality Check — What Gets Built, What Is Conditional

| Requirement | Now (MVP) | Condition / Blocker | Target (Phase 2–3) |
|---|---|---|---|
| Tauri v2 desktop client (Win/Linux/macOS) | ✅ Being built. Compiled and tested on Linux. | Windows/macOS packages must be built on that OS (or a CI runner); macOS needs Apple Developer signing, Windows a code-signing certificate. | GitHub Actions/GitLab CI matrix build + signing + updater. |
| SSO/OIDC + PKCE sign-in | ❌ Not now — we use **API key sign-in**. | Needs the organization's IdP (Keycloak/Entra/Okta), a `client_id` and a registered redirect URI. | The `AuthProvider` interface is ready; once OIDC is added, a refresh token replaces the API key in the same keyring slot. Flow in §2. |
| Storing the token in the OS keychain (keyring) | ✅ Being built (`keyring` crate: Secret Service / macOS Keychain / Windows Credential Manager). | Linux needs a running Secret Service (gnome-keyring/KWallet) — you have one. | Same. |
| Remote execution (containers, K8s) | ⚠️ Partial. **`LocalRuntime`**: worktrees and commands run on the server machine in separate folders with a cleaned environment. **This is not a security boundary.** | Needs Docker or a K8s cluster (not available on the development machine). | The `WorkspaceRuntime` trait stays the same; `DockerRuntime` → `K8sRuntime` (one workspace per pod, gVisor/Kata, NetworkPolicy). |
| Isolated git worktrees for parallel agents | ✅ Being built: a bare-repo cache per project + a `git worktree` per agent/workspace + a separate branch. | — | Same mechanism in containers (cache PVC + worktree), `clone --reference` for sensitive projects. |
| Remote terminal (PTY) | ✅ Being built: `portable-pty` on the server, `xterm.js` over WebSocket. | — | The PTY runs in the runner inside the container and is proxied through the gateway. |
| Custom agent engine | ✅ Being built: state machine, tools, checkpoints (git), HITL approval, keeps running in the background when the connection drops, resumes where it left off when the server restarts. | — | The engine moves into the runner container (same crate). |
| Connecting to MCP servers | ✅ stdio MCP client (initialize / tools/list / tools/call). Configured by the administrator. | — | Streamable HTTP transport, per-project MCP allow-list. |
| Hybrid LLM (vLLM + commercial APIs) | ✅ Providers written: Anthropic Messages API, OpenAI-compatible (vLLM/OpenAI) and **Mock** (for end-to-end tests without a key). | Real calls need an API key (env) on the server or a reachable vLLM endpoint. | Streaming, cost/quota, model routing. |
| External API keys only on the server | ✅ Keys are in the server's config/env; the client never sees them. | — | Vault/KMS integration. |
| Blocking external LLMs in sensitive projects | ✅ Project flag `allow_external_llm=false` → the gateway rejects external models (and writes to the audit log). | — | Data classification + DLP. |
| Audit log | ✅ Append-only table: sign-ins, LLM calls (token counts), tool calls, commands, approvals/rejections. | — | Hash chain + export to SIEM (Phase 3). |
| Protobuf/gRPC | ❌ Not in the MVP. | `protoc` is not installed, and a single-process MVP does not need it. | gRPC between orchestrator ↔ runner (Phase 2). Contract draft under `proto/`. |

**Decision in short:** a single Rust control plane (`ade-server`) + the agent engine as a separate library (`ade-agent`) + a Tauri client. The agent engine and runtime interfaces are kept abstract so they can move into containers in Phase 2; in the MVP they run in the same process.

---

## 1. End-to-End Architecture and Data Flow

### 1.1 MVP (being built now)

```
┌──────────────────────── Developer machine ───────────────────────────┐
│ Tauri App                                                            │
│  ┌───────────── WebView (React/TS) ──────────────┐                   │
│  │ UI: projects, workspaces, agent timeline      │                   │
│  │ approval cards, diff, xterm.js                │                   │
│  └───────┬────────────────────────────┬──────────┘                   │
│          │ invoke() (IPC)             │ WebSocket (with a            │
│  ┌───────▼──────────── Rust core ─────┐│  single-use ticket)         │
│  │ auth (keyring), HTTP proxy,        ││                             │
│  │ token is never given to JS         ││                             │
│  └───────┬────────────────────────────┘│                             │
└──────────┼─────────────────────────────┼─────────────────────────────┘
           │ HTTPS (REST, Bearer)        │ WSS
┌──────────▼─────────────────────────────▼──────── Server ───────────────┐
│ ade-server (axum)                                                      │
│  ├─ auth: API key → session token (opaque, hashed, TTL)                │
│  ├─ projects / workspaces (WorktreeManager: bare cache + worktree)     │
│  ├─ RunManager: agent runs (tokio task, persistent state in the DB)    │
│  ├─ ade-agent engine ── tools ──► WorkspaceRuntime (LocalRuntime)      │
│  ├─ AI Gateway: policy + audit ──► Anthropic | OpenAI-compatible (vLLM)│
│  ├─ PTY service (portable-pty) ◄─ WS ─► client                         │
│  └─ SQLite: users, api_keys, sessions, projects, workspaces, runs,     │
│             run_events, approvals, checkpoints, audit_log              │
└────────────────────────────────────────────────────────────────────────┘
```

### 1.2 Target (Phase 2–3)

```
Tauri ──HTTPS/WSS──► API Gateway (Envoy/Traefik, mTLS inside, rate limit, WAF)
                         │
         ┌───────────────┼────────────────────┬──────────────────┐
         ▼               ▼                    ▼                  ▼
   Auth (OIDC RP)   Control Plane API    Workspace Orchestrator  AI Gateway
   token validation (projects, runs)     (K8s API: pod/PVC)      (policy, quota,
                         │                    │ gRPC (mTLS)       audit, key vault)
                         │                    ▼                      ▲
                         │          ┌── Workspace Pod (gVisor) ──┐   │ HTTP/2
                         │          │ ade-runner:                │   │ (egress
                         └─events──►│  • agent engine            ├───┘  allowed only
                          (NATS/    │  • PTY service             │      to the gateway)
                          Postgres) │  • worktree /workspace     │
                                    └────────────────────────────┘
```

### 1.3 Protocols

| Connection | MVP | Target | Rationale |
|---|---|---|---|
| WebView ↔ Tauri Rust | Tauri IPC (`invoke`) | same | The token stays on the Rust side. |
| Client ↔ server (commands) | HTTPS REST + JSON | same (+ OpenAPI) | Simple, proxy/WAF friendly. |
| Client ↔ server (live events) | WSS, resumes with `after_seq` | same | No events are lost when the connection drops (events are ordered in the DB). |
| Client ↔ PTY | WSS, binary frame = terminal data, text frame = `{"type":"resize"}` | same (gateway proxy) | Low latency. |
| Orchestrator ↔ runner | (same process) | gRPC + mTLS (`proto/runner.proto`) | Bidirectional streams, type safety. |
| Engine ↔ LLM | HTTP/1.1–2 from inside the gateway | Runner → AI Gateway HTTP/2 | Keys never enter the runner. |

### 1.4 Security boundaries

1. **The WebView is treated as untrusted**: the session token is not given to JS; for WS a single-use *ticket* valid for 30 s is obtained.
2. **Client ↔ server**: TLS is mandatory (prod). The API key lives only in the keyring; the server stores its SHA-256 hash.
3. **Agent ↔ file system**: all paths are resolved against the worktree root, `..`/symlink escapes are rejected. In the MVP commands run on the same machine, so **real isolation comes with containers in Phase 2**.
4. **LLM keys**: only in the server's env. The gateway rejects external models according to the project's `allow_external_llm` flag.
5. **Audit**: every LLM call, tool call, approval/rejection and PTY session start is recorded.

---

## 2. Authentication

### 2.1 MVP: API Key → Session Token

```
Administrator: ade-server user-add --name alice  →  "ade_k_…" (shown once)
User:          App → "Server URL + API key" → Rust: POST /v1/auth/token
               ← { session_token, expires_at, user }
               Rust: keyring["ade/<server>"] = api_key ; session_token only in memory
On launch:     read the key from the keyring → get a new session token (silent sign-in)
Sign-out:      POST /v1/auth/logout + delete the keyring entry
```

This model deliberately resembles OIDC: **API key ≈ refresh token**, **session token ≈ access token**. When OIDC arrives, only "where the long-lived secret comes from" changes.

### 2.2 Target: OIDC Authorization Code + PKCE (once the IdP is ready)

1. Rust: generate `code_verifier` (43–128 characters, CSPRNG) + `code_challenge = BASE64URL(SHA256(verifier))`, `state`, `nonce`.
2. **Loopback** (recommended, RFC 8252): listen on a random port via `127.0.0.1:0` → `redirect_uri=http://127.0.0.1:<port>/callback`. A deep link (`ade://callback`) is the alternative, but it needs a `.desktop` entry on Linux and a registry entry on Windows, and other applications can hijack the scheme. Loopback is primary, the deep link is the fallback.
3. `tauri-plugin-opener` opens `authorize?response_type=code&client_id=…&code_challenge=…&code_challenge_method=S256&state=…&nonce=…` in the system browser.
4. On callback `state` is verified and `code` + `code_verifier` are POSTed to the token endpoint (public client, no secret).
5. The `id_token` signature/nonce is verified; `refresh_token` goes to the keyring, `access_token` stays in memory.
6. The server validates the access token with the IdP's JWKS (instead of the MVP's session table).

Example skeleton (`apps/desktop/src-tauri/src/oidc.rs`, to be added in Phase 3):

```rust
use sha2::{Digest, Sha256};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub struct Pkce { pub verifier: String, pub challenge: String }
pub fn pkce() -> Pkce {
    let verifier = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    Pkce { verifier, challenge }
}

pub async fn login(app: &tauri::AppHandle, cfg: &OidcConfig) -> anyhow::Result<Tokens> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!("http://127.0.0.1:{}/callback", listener.local_addr()?.port());
    let (p, state) = (pkce(), uuid::Uuid::new_v4().to_string());
    let url = format!("{}?response_type=code&client_id={}&redirect_uri={}&scope=openid%20offline_access\
        &code_challenge={}&code_challenge_method=S256&state={}",
        cfg.authorize_endpoint, cfg.client_id, urlencoding::encode(&redirect), p.challenge, state);
    tauri_plugin_opener::open_url(url, None::<&str>)?;
    let (code, got_state) = accept_one_callback(listener).await?;   // single request, 5 min timeout
    anyhow::ensure!(got_state == state, "state mismatch");
    let tokens = exchange_code(cfg, &code, &p.verifier, &redirect).await?;
    keyring::Entry::new("ade", &cfg.issuer)?.set_password(&tokens.refresh_token)?;
    Ok(tokens)
}
```

---

## 3. Parallel Git Worktrees and Isolation

### 3.1 Directory layout (server)

```
<data_dir>/
  repos/<project_id>.git          # bare cache (single copy of the object store)
  worktrees/<workspace_id>/       # separate working tree for each workspace/agent
```

### 3.2 Creating a workspace (under a per-project `Mutex`)

```bash
# first time
git clone --bare <repo_url> repos/<pid>.git
git -C repos/<pid>.git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
# every new workspace
git -C repos/<pid>.git fetch --prune origin
git -C repos/<pid>.git worktree add -b ade/<wsid8> ../../worktrees/<wsid> origin/<base_branch>
```

- Each agent works on a **separate branch** (`ade/<id>`) in a separate folder → they cannot overwrite the same file.
- The object store is shared → 10 agents do not need 10× the disk.
- `git worktree add/remove` writes to shared metadata, hence the **per-project lock**; file edits and commits belong to one worktree and need no lock.
- Deleting: `git worktree remove --force` + `git branch -D ade/<id>` + `git worktree prune`.

### 3.3 Checkpoints (without touching the user's index/branch)

```bash
GIT_INDEX_FILE=<tmp> git add -A                      # temporary index
tree=$(GIT_INDEX_FILE=<tmp> git write-tree)
commit=$(git commit-tree $tree -p HEAD -m "ade checkpoint run=<r> step=<n>")
git update-ref refs/ade/checkpoints/<run>/<n> $commit
# restore
git read-tree -u --reset <commit> && git clean -fd   # (HEAD does not change)
```

### 3.4 Container model (Phase 2)

- A **project cache PVC** (`/cache/<pid>.git`) per node is mounted into the workspace pod; the worktree is added to the pod's `emptyDir` (`/workspace`). The `.git` file points to `/cache/...`, so paths are kept identical inside and outside the pod.
- Risk: a pod with RW access to the cache can change the refs of the project's other worktrees. The cache is therefore **per project** (never shared between tenants); **sensitive projects** use `git clone --reference /cache/<pid>.git --dissociate` (cache mounted RO).
- Pod: `runAsNonRoot`, `readOnlyRootFilesystem`, `seccomp: RuntimeDefault`, gVisor `runtimeClassName`, CPU/RAM limits, NetworkPolicy: only the AI Gateway + package mirrors.

### 3.5 PTY flow

```
xterm.js ──WSS /v1/workspaces/{id}/pty?ticket=…──► ade-server
   binary frame (stdin)  ───────────────────────►  portable-pty master.write
   text {"type":"resize","cols","rows"} ────────►  master.resize
   binary frame (stdout) ◄───────────────────────  reader thread (spawn_blocking)
```
The PTY starts as `bash -l` in the worktree folder with a cleaned env; session start/end is written to the audit log.

---

## 4. Agent Engine

### 4.1 State machine

```
           ┌──────────┐ start
           │  Queued  │─────────┐
           └──────────┘         ▼
                         ┌─────────────┐  LLM reply: no tools    ┌───────────┐
          ┌─────────────►│  Planning   │────────────────────────►│ Completed │
          │              └──────┬──────┘                         └───────────┘
          │                     │ tool calls
          │                     ▼
          │              ┌─────────────┐ policy: needs approval  ┌──────────────────┐
          │              │ ToolPending │────────────────────────►│ AwaitingApproval │
          │              └──────┬──────┘◄──── approve/reject ────└──────────────────┘
          │                     │ allowed
          │                     ▼
          │              ┌─────────────┐
          │              │  Executing  │ → Observe (tool_result message)
          │              └──────┬──────┘
          │                     ▼
          │              ┌──────────────┐  git snapshot if files changed
          └──────────────│ Checkpointing│
                         └──────────────┘
  From any state: Failed (error/limit), Cancelled (user)
```

- **Persistence:** after every transition `runs.state`, `runs.messages` (the full conversation) and `runs.step` are written to the DB; every event is appended to `run_events(seq)`.
- **If the connection drops:** the run is a tokio task and is not tied to the WebSocket. The client reconnects with `after_seq=N` and receives the events it missed.
- **If the server restarts:** runs in a non-terminal state are loaded at startup; those in `AwaitingApproval` wait for approval, the others return to `Planning` from the last saved conversation (an "interrupted" tool_result is written for unfinished tool calls).
- **Limits:** `max_steps`, per-tool timeout, output truncation (64 KB).

### 4.2 Tool schema (sent to the LLM)

| Tool | Input | Default policy |
|---|---|---|
| `read_file` | `path, offset?, limit?` | automatic |
| `list_dir` | `path?` | automatic |
| `search_code` | `pattern, path?` (git grep -E) | automatic |
| `write_file` | `path, content` | automatic (with checkpoint) — needs approval if `approval_mode=always` |
| `edit_file` | `path, old_text, new_text` | same as `write_file` |
| `run_command` | `command, timeout_secs?` | **needs approval** (except read-only commands on the allow-list) |
| `run_tests` | — (the project's `test_command`) | automatic (defined by the administrator) |
| `mcp__<srv>__<tool>` | MCP schema | **needs approval** |

Example definition:

```json
{ "name": "run_command",
  "description": "Run a shell command in the workspace root. Requires user approval unless read-only.",
  "input_schema": { "type": "object", "additionalProperties": false,
    "properties": { "command": {"type":"string"}, "timeout_secs": {"type":"integer","minimum":1,"maximum":1800} },
    "required": ["command"] } }
```

Project `approval_mode`: `always` (every write/command needs approval) · `risky` (default) · `never` (trusted automation only).

### 4.3 Interfaces (making the Phase 2 move into containers easier)

```rust
#[async_trait] pub trait LlmClient   { async fn complete(&self, req: LlmRequest) -> Result<LlmResponse>; }
#[async_trait] pub trait RunStore    { async fn save(&self, run: &RunState); async fn event(&self, run: Uuid, e: RunEvent) -> i64; }
#[async_trait] pub trait ApprovalGate{ async fn wait(&self, run: Uuid, approval: Uuid) -> Decision; }
pub trait WorkspaceRuntime { fn root(&self) -> &Path; async fn exec(&self, cmd: &str, timeout: Duration) -> ExecResult; }
```
In the MVP all of these are implemented inside `ade-server`; in Phase 2 `ade-runner` runs the same engine with a gRPC-based `RunStore`/`ApprovalGate` and an HTTP-based `LlmClient`.

### 4.4 LLM providers

- **Anthropic** (`/v1/messages`, `anthropic-version: 2026-10-21`, default model `claude-opus-5-5`, `output_config.effort`, `stop_reason` = `refusal` is handled). Assistant content blocks (including thinking) are sent back **unchanged**.
- **OpenAI-compatible** (`/v1/chat/completions` + `tools`) → OpenAI and in-house **vLLM** (`--enable-auto-tool-choice`).
- **Mock** → no key; a deterministic scenario (list the folder → read the README → write a file → command with approval → finish). Used in end-to-end tests.

---

## 5. Monorepo and Roadmap

```
ade-app/
├─ Cargo.toml                 # Rust workspace
├─ package.json, pnpm-workspace.yaml
├─ docs/ARCHITECTURE.md
├─ proto/runner.proto         # Phase 2 orchestrator↔runner contract draft
├─ crates/
│  ├─ ade-protocol/           # REST DTOs + WS events (single source of truth)
│  ├─ ade-llm/                # LLM types + Anthropic / OpenAI-compatible / Mock
│  ├─ ade-agent/              # engine: state machine, tools, checkpoints, MCP, policy
│  └─ ade-server/             # control plane: axum, SQLite, auth, worktrees, PTY, gateway, audit, CLI
├─ apps/desktop/              # Tauri v2
│  ├─ src-tauri/              # Rust: auth+keyring, API proxy, WS ticket
│  └─ src/                    # React + TS (+ src/api/protocol.ts ≡ ade-protocol)
└─ deploy/                    # (Phase 2) Dockerfile, Helm chart, NetworkPolicy
```

### Phase 1 — MVP (now, ~4–6 weeks)
- [x] API key auth + keyring, single-use WS ticket
- [x] Project registration (administrator CLI), bare cache + worktree, diff
- [x] Agent engine: state machine, 7 built-in tools, HITL approval, git checkpoint/restore, MCP stdio
- [x] Running in the background + reconnecting + recovery after a server restart
- [x] AI Gateway: Anthropic / OpenAI-compatible / Mock, `allow_external_llm`, audit
- [x] PTY over WebSocket + xterm.js
- [ ] Streaming LLM responses, token quotas
- **Exit criterion:** 2 developers can each work with 3 parallel agents on the same project without losing work, even if the server is restarted.

### Phase 2 — Scaling (once Docker/K8s access is available)
- `ade-runner` binary + `DockerRuntime` → `K8sRuntime` (pod/PVC lifecycle, idle shutdown)
- gRPC (`proto/runner.proto`) + mTLS, event distribution with NATS or Postgres LISTEN/NOTIFY
- SQLite → PostgreSQL, multi-replica control plane
- Git push / opening PRs (service account or delegation from the user)
- Windows/macOS CI builds, signing, automatic updates

### Phase 3 — Enterprise Security (once the IdP is ready)
- OIDC + PKCE (loopback), JWKS validation, user sync with SCIM, RBAC (project roles)
- gVisor/Kata, egress allow-list, just-in-time injection of secrets from Vault
- Audit hash chain + SIEM export, data classification/DLP, per-project model policy
- Penetration test, threat model (STRIDE) and compliance documentation
