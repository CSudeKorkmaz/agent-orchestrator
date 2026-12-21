import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import type {
  AgentInfo, AgentTerminal, Bot, DirListing, AdminUser, AiTextResponse, AuditEntry, Checkpoint, DesignPick, DiffResponse, IssueList, IssuedKey, MergeResponse,
  ModelInfo, Project, PushResponse, Run,
  RunEvent, RunListItem, Stats, UpdateProject, UsageRow, User, Workspace,
} from "./protocol";

// Inside Tauri, all HTTP goes through the Rust core, which holds the session
// token and keeps the API key in the OS keychain. In a plain browser (UI
// development with `pnpm dev` only) a fallback talks to the server directly and
// keeps the session token in sessionStorage — never ship that mode.
const isTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

async function browserInvoke<T>(cmd: string, a: Record<string, unknown>): Promise<T> {
  const server = () => sessionStorage.getItem("ade.dev.server") ?? "";
  const token = () => sessionStorage.getItem("ade.dev.token") ?? "";
  const req = async (method: string, path: string, body?: unknown, auth = true) => {
    const r = await fetch(server() + path, {
      method,
      headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${token()}` } : {}) },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    const v = text ? JSON.parse(text) : null;
    if (!r.ok) throw `${r.status} — ${v?.error ?? text}`;
    return v;
  };
  switch (cmd) {
    case "auth_login": {
      sessionStorage.setItem("ade.dev.server", String(a.serverUrl).replace(/\/+$/, ""));
      const t = await req("POST", "/v1/auth/token", { api_key: a.apiKey }, false);
      sessionStorage.setItem("ade.dev.token", t.session_token);
      return t.user as T;
    }
    case "auth_restore": {
      if (!token()) return null as T;
      try { return [server(), await req("GET", "/v1/me")] as T; } catch { return null as T; }
    }
    case "auth_logout":
      try { await req("POST", "/v1/auth/logout"); } finally { sessionStorage.removeItem("ade.dev.token"); }
      return undefined as T;
    case "api":
      return req(String(a.method), String(a.path), a.body);
    case "ws_url": {
      const t = await req("POST", "/v1/ws-tickets");
      const path = String(a.path);
      return `${server().replace(/^http/, "ws")}${path}${path.includes("?") ? "&" : "?"}ticket=${t.ticket}` as T;
    }
  }
  throw `unknown command ${cmd}`;
}

function invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return isTauri ? tauriInvoke<T>(cmd, args) : browserInvoke<T>(cmd, args);
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  return invoke<T>("api", { method, path, body: body ?? null });
}

export const auth = {
  login: (serverUrl: string, apiKey: string) => invoke<User>("auth_login", { serverUrl, apiKey }),
  restore: () => invoke<[string, User] | null>("auth_restore"),
  logout: () => invoke<void>("auth_logout"),
};

export const api = {
  models: () => call<ModelInfo[]>("GET", "/v1/models"),
  projects: () => call<Project[]>("GET", "/v1/projects"),
  workspaces: (pid: string) => call<Workspace[]>("GET", `/v1/projects/${pid}/workspaces`),
  createWorkspace: (pid: string, name: string, base_branch?: string) =>
    call<Workspace>("POST", `/v1/projects/${pid}/workspaces`, { name, base_branch: base_branch || null }),
  deleteWorkspace: (wid: string) => call<null>("DELETE", `/v1/workspaces/${wid}`),
  archive: (wid: string) => call<Workspace>("POST", `/v1/workspaces/${wid}/archive`),
  unarchive: (wid: string) => call<Workspace>("POST", `/v1/workspaces/${wid}/unarchive`),
  merge: (wid: string) => call<MergeResponse>("POST", `/v1/workspaces/${wid}/merge`),
  issues: (pid: string, q = "") => call<IssueList>("GET", `/v1/projects/${pid}/issues?q=${encodeURIComponent(q)}`),
  ports: (wid: string) => call<number[]>("GET", `/v1/workspaces/${wid}/ports`),
  designPicks: (wid: string, after: number) => call<DesignPick[]>("GET", `/v1/workspaces/${wid}/design-picks?after=${after}`),
  diff: (wid: string, scope: "uncommitted" | "branch" = "uncommitted") =>
    call<DiffResponse>("GET", `/v1/workspaces/${wid}/diff?scope=${scope}`),
  files: (wid: string) => call<string[]>("GET", `/v1/workspaces/${wid}/files`),
  push: (wid: string) => call<PushResponse>("POST", `/v1/workspaces/${wid}/push`),
  aiText: (wid: string, model: string, kind: "commit" | "pr") =>
    call<AiTextResponse>("POST", `/v1/workspaces/${wid}/ai-text`, { model, kind }),
  usage: (days: number) => call<UsageRow[]>("GET", `/v1/admin/usage?days=${days}`),
  runs: (wid: string) => call<Run[]>("GET", `/v1/workspaces/${wid}/runs`),
  createRun: (wid: string, prompt: string, model: string, yolo = false) =>
    call<Run>("POST", `/v1/workspaces/${wid}/runs`, { prompt, model, yolo }),
  info: () => call<{ local: boolean; version: string; projects_dir: string | null }>("GET", "/v1/info"),
  bots: () => call<Bot[]>("GET", "/v1/bots"),
  createBot: (b: { name: string; identity: string; agent: string; host?: string; project_id: string | null }) => call<Bot>("POST", "/v1/bots", b),
  deleteBot: (id: string) => call<void>("DELETE", `/v1/bots/${id}`),
  fsList: (path?: string) => call<DirListing>("GET", `/v1/fs/list${path ? `?path=${encodeURIComponent(path)}` : ""}`),
  cloneProject: (url: string, parent: string, folder?: string) => call<Project>("POST", "/v1/projects/clone", { url, parent, folder: folder || null }),
  createLocalProject: (name: string, parent: string) => call<Project>("POST", "/v1/projects/create", { name, parent }),
  removeProject: (id: string) => call<void>("POST", `/v1/projects/${id}/remove`),
  agents: (refresh = false) => call<AgentInfo[]>("GET", `/v1/agents?refresh=${refresh}`),
  agentTerminals: () => call<AgentTerminal[]>("GET", "/v1/agent-terminals"),
  agentTerminal: (wid: string) => call<AgentTerminal | null>("GET", `/v1/workspaces/${wid}/agent-terminal`),
  startAgentTerminal: (wid: string, agent: string, yolo: boolean, opts: { fresh?: boolean; prompt?: string } = {}) =>
    call<AgentTerminal>("POST", `/v1/workspaces/${wid}/agent-terminal`, { agent, yolo, fresh: !!opts.fresh, prompt: opts.prompt ?? null }),
  stopAgentTerminal: (wid: string) => call<null>("DELETE", `/v1/workspaces/${wid}/agent-terminal`),
  run: (rid: string) => call<Run>("GET", `/v1/runs/${rid}`),
  followUp: (rid: string, text: string) => call<Run>("POST", `/v1/runs/${rid}/messages`, { text }),
  cancel: (rid: string) => call<null>("POST", `/v1/runs/${rid}/cancel`),
  events: (rid: string, after = 0) => call<RunEvent[]>("GET", `/v1/runs/${rid}/events?after_seq=${after}`),
  checkpoints: (rid: string) => call<Checkpoint[]>("GET", `/v1/runs/${rid}/checkpoints`),
  restore: (cid: string) => call<null>("POST", `/v1/checkpoints/${cid}/restore`),
  checkpointDiff: (cid: string) => call<DiffResponse>("GET", `/v1/checkpoints/${cid}/diff`),
  decide: (aid: string, approved: boolean, note?: string) =>
    call<null>("POST", `/v1/approvals/${aid}`, { approved, note: note || null }),
  allRuns: () => call<RunListItem[]>("GET", "/v1/runs"),
  stats: () => call<Stats>("GET", "/v1/stats"),
  commit: (wid: string, message: string) => call<{ commit: string }>("POST", `/v1/workspaces/${wid}/commit`, { message }),
  createProject: (p: {
    name: string; repo_url: string; default_branch?: string; test_command?: string | null; allow_external_llm: boolean;
    approval_mode: string; allow_direct_merge?: boolean; issue_tracker?: string;
  }) =>
    call<Project>("POST", "/v1/projects", p),
  updateProject: (id: string, u: UpdateProject) => call<Project>("PATCH", `/v1/projects/${id}`, u),
  users: () => call<AdminUser[]>("GET", "/v1/admin/users"),
  createUser: (name: string, is_admin: boolean) => call<IssuedKey>("POST", "/v1/admin/users", { name, is_admin }),
  issueKey: (uid: string) => call<IssuedKey>("POST", `/v1/admin/users/${uid}/keys`),
  revoke: (uid: string) => call<null>("POST", `/v1/admin/users/${uid}/revoke`),
  audit: (limit = 300) => call<AuditEntry[]>("GET", `/v1/audit?limit=${limit}`),
};

/**
 * Opens the workspace's running web app (dev server on `port` on the ADE server)
 * in a separate preview window with design mode. The window shows remote
 * content and gets no access to the app's commands.
 */
export async function openPreview(wid: string, port: number) {
  if (isTauri) return tauriInvoke<void>("open_preview", { workspaceId: wid, port });
  const r = await call<{ open_path: string }>("POST", `/v1/workspaces/${wid}/preview`, { port });
  window.open(`${sessionStorage.getItem("ade.dev.server") ?? ""}${r.open_path}`, "ade-preview", "width=1280,height=860");
}

/** Opens a web page in the user's default browser (PR/MR links). */
export async function openExternal(url: string) {
  if (!/^https?:\/\//.test(url)) return;
  if (isTauri) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } else {
    window.open(url, "_blank", "noopener");
  }
}

export const wsUrl = (path: string) => invoke<string>("ws_url", { path });

/**
 * Follows a run's event stream. Reconnects with backoff and resumes from the
 * last seen `seq`, so a dropped connection never loses events (the agent keeps
 * running on the server regardless).
 */
export function followRun(runId: string, onEvent: (e: RunEvent) => void, onConn: (up: boolean) => void): () => void {
  let lastSeq = 0;
  let ws: WebSocket | null = null;
  let stopped = false;
  let delay = 500;

  const connect = async () => {
    if (stopped) return;
    try {
      const url = await wsUrl(`/v1/runs/${runId}/ws?after_seq=${lastSeq}`);
      if (stopped) return;
      ws = new WebSocket(url);
      ws.onopen = () => { delay = 500; onConn(true); };
      ws.onmessage = (m) => {
        const ev = JSON.parse(m.data as string) as RunEvent;
        if (ev.seq > lastSeq) { lastSeq = ev.seq; onEvent(ev); }
      };
      ws.onclose = () => { onConn(false); retry(); };
    } catch {
      onConn(false);
      retry();
    }
  };
  const retry = () => {
    if (stopped) return;
    setTimeout(connect, delay);
    delay = Math.min(delay * 2, 10_000);
  };
  connect();
  return () => { stopped = true; ws?.close(); };
}
