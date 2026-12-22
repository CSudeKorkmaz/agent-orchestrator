import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { AdminUser, ApprovalMode, AuditEntry, IssuedKey, Project, UsageRow } from "../api/protocol";
import { fmtTokens, useStore } from "../state/store";
import { Icon } from "./icons";

type Section = "users" | "projects" | "models" | "usage" | "audit";

export default function AdminView() {
  const [sec, setSec] = useState<Section>("users");
  return (
    <div className="page">
      <div className="page-head"><h1>Administration</h1></div>
      <div className="seg big">
        <button className={sec === "users" ? "on" : ""} onClick={() => setSec("users")}><Icon name="user" size={14} /> Users</button>
        <button className={sec === "projects" ? "on" : ""} onClick={() => setSec("projects")}><Icon name="folder" size={14} /> Projects</button>
        <button className={sec === "models" ? "on" : ""} onClick={() => setSec("models")}><Icon name="cpu" size={14} /> Models</button>
        <button className={sec === "usage" ? "on" : ""} onClick={() => setSec("usage")}><Icon name="zap" size={14} /> Usage</button>
        <button className={sec === "audit" ? "on" : ""} onClick={() => setSec("audit")}><Icon name="list" size={14} /> Audit log</button>
      </div>
      {sec === "users" && <Users />}
      {sec === "projects" && <Projects />}
      {sec === "models" && <Models />}
      {sec === "usage" && <Usage />}
      {sec === "audit" && <Audit />}
    </div>
  );
}

// ───────────────────────────── users ─────────────────────────────

function Users() {
  const s = useStore();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [name, setName] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const load = () => api.users().then(setUsers).catch((e) => setErr(String(e)));
  useEffect(() => { load(); }, []);

  const run = async (f: () => Promise<unknown>) => { setErr(null); try { await f(); await load(); } catch (e) { setErr(String(e)); } };

  return (
    <div className="admin-sec">
      <form className="card inline-form" onSubmit={(e) => { e.preventDefault(); run(async () => { setIssued(await api.createUser(name, isAdmin)); setName(""); setIsAdmin(false); }); }}>
        <div className="grow">
          <div className="card-title">Add user</div>
          <div className="muted tiny">A personal API key is generated for the user. Send it to them over a secure channel.</div>
        </div>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Username (e.g. alice)" required />
        <label className="check"><input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} /> Administrator</label>
        <button className="btn primary">Add</button>
      </form>

      {issued && <KeyReveal issued={issued} onClose={() => setIssued(null)} />}
      {err && <div className="err">{err}</div>}

      <table className="table">
        <thead><tr><th>User</th><th>Role</th><th>Active keys</th><th>Last sign-in</th><th /></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td><span className="avatar sm">{u.name[0]?.toUpperCase()}</span> {u.name}{u.id === s.user.id && <span className="muted tiny"> (you)</span>}</td>
              <td>{u.is_admin ? <span className="chip">Administrator</span> : <span className="muted">Developer</span>}</td>
              <td>{u.active_keys > 0 ? u.active_keys : <span className="muted">— access disabled</span>}</td>
              <td className="muted">{u.last_login ? new Date(u.last_login).toLocaleString() : "never"}</td>
              <td className="actions">
                <button className="btn ghost sm" onClick={() => run(async () => setIssued(await api.issueKey(u.id)))}><Icon name="key" size={13} /> New key</button>
                {u.id !== s.user.id && u.active_keys > 0 && (
                  confirm === u.id
                    ? <button className="btn danger sm" onClick={() => { setConfirm(null); run(() => api.revoke(u.id)); }}>Are you sure?</button>
                    : <button className="btn ghost danger sm" onClick={() => setConfirm(u.id)}>Disable access</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KeyReveal({ issued, onClose }: { issued: IssuedKey; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="key-reveal">
      <div className="kr-head"><Icon name="key" size={15} /> API key for <strong>{issued.user.name}</strong></div>
      <div className="kr-key">
        <code>{issued.api_key}</code>
        <button className="btn sm" onClick={() => { navigator.clipboard.writeText(issued.api_key); setCopied(true); }}>
          <Icon name={copied ? "check" : "copy"} size={13} /> {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <div className="muted tiny">
        This key is shown only now; the server stores just its hash. If it is lost, generate a new one. The user signs in to the app with the server address and this key.
      </div>
      <button className="btn ghost sm" onClick={onClose}>I saved it, close</button>
    </div>
  );
}

// ──────────────────────────── projects ───────────────────────────

const MODES: { v: ApprovalMode; t: string; d: string }[] = [
  { v: "always", t: "Approve every change", d: "File writes, commands and external tools all need approval. For sensitive repositories." },
  { v: "risky", t: "Approve risky actions", d: "File edits are automatic (they can be undone from a checkpoint); commands and external tools need approval. Recommended." },
  { v: "never", t: "No approval", d: "The agent never asks. Only for trusted automation." },
];

function Projects() {
  const s = useStore();
  const [adding, setAdding] = useState(s.projects.length === 0);
  return (
    <div className="admin-sec">
      {adding ? <NewProject done={() => setAdding(false)} /> : (
        <button className="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> Add project</button>
      )}
      {s.projects.map((p) => <ProjectSettings key={p.id} p={p} />)}
    </div>
  );
}

export function NewProject({ done }: { done: () => void }) {
  const s = useStore();
  const [f, setF] = useState({
    name: "", repo_url: "", default_branch: "main", test_command: "", allow_external_llm: false, approval_mode: "risky",
    allow_direct_merge: false, issue_tracker: "",
  });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  return (
    <form className="card form" onSubmit={async (e) => {
      e.preventDefault();
      setErr(null);
      try { await api.createProject({ ...f, test_command: f.test_command || null }); await s.reloadProjects(); done(); } catch (x) { setErr(String(x)); }
    }}>
      <div className="card-title">New project</div>
      <div className="grid2">
        <label>Project name<input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="payment-service" required /></label>
        <label>Main branch<input value={f.default_branch} onChange={(e) => set("default_branch", e.target.value)} /></label>
      </div>
      <label>Git repository address<input value={f.repo_url} onChange={(e) => set("repo_url", e.target.value)} placeholder="git@git.company.local:team/payments.git or a path on the server" required /></label>
      <label>Test command (optional)<input value={f.test_command} onChange={(e) => set("test_command", e.target.value)} placeholder="npm test, cargo test, pytest…" /></label>
      <ModePicker value={f.approval_mode as ApprovalMode} onChange={(v) => set("approval_mode", v)} />
      <ExternalToggle value={f.allow_external_llm} onChange={(v) => set("allow_external_llm", v)} />
      <MergeToggle value={f.allow_direct_merge} onChange={(v) => set("allow_direct_merge", v)} />
      <TrackerField value={f.issue_tracker} repo={f.repo_url} onChange={(v) => set("issue_tracker", v)} />
      {err && <div className="err">{err}</div>}
      <div className="row"><button className="btn primary">Create project</button><button type="button" className="btn ghost" onClick={done}>Cancel</button></div>
    </form>
  );
}

function ProjectSettings({ p }: { p: Project }) {
  const s = useStore();
  const init = {
    test_command: p.test_command ?? "", allow_external_llm: p.allow_external_llm, approval_mode: p.approval_mode,
    default_branch: p.default_branch, allow_direct_merge: p.allow_direct_merge, issue_tracker: p.issue_tracker,
  };
  const [f, setF] = useState(init);
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const dirty = (Object.keys(init) as (keyof typeof init)[]).some((k) => f[k] !== init[k]);
  const wsCount = s.workspaces[p.id]?.length ?? 0;
  return (
    <div className="card form">
      <div className="row">
        <div className="grow">
          <div className="card-title"><Icon name="folder" size={14} /> {p.name}</div>
          <div className="muted tiny mono">{p.repo_url}</div>
        </div>
        <span className="muted tiny">{wsCount} workspace{wsCount === 1 ? "" : "s"}</span>
      </div>
      <div className="grid2">
        <label>Main branch<input value={f.default_branch} onChange={(e) => setF({ ...f, default_branch: e.target.value })} /></label>
        <label>Test command<input value={f.test_command} onChange={(e) => setF({ ...f, test_command: e.target.value })} placeholder="none" /></label>
      </div>
      <ModePicker value={f.approval_mode} onChange={(v) => setF({ ...f, approval_mode: v })} />
      <ExternalToggle value={f.allow_external_llm} onChange={(v) => setF({ ...f, allow_external_llm: v })} />
      <MergeToggle value={f.allow_direct_merge} onChange={(v) => setF({ ...f, allow_direct_merge: v })} />
      <TrackerField value={f.issue_tracker} repo={p.repo_url} onChange={(v) => setF({ ...f, issue_tracker: v })} />
      {msg && <div className={msg.ok ? "okmsg" : "err"}>{msg.t}</div>}
      <div className="row">
        <button className="btn primary" disabled={!dirty} onClick={async () => {
          try { await api.updateProject(p.id, f); await s.reloadProjects(); setMsg({ ok: true, t: "Saved. Applies to new tasks." }); }
          catch (e) { setMsg({ ok: false, t: String(e) }); }
        }}>Save</button>
        {dirty && <span className="muted tiny">There are unsaved changes</span>}
      </div>
    </div>
  );
}

function ModePicker({ value, onChange }: { value: ApprovalMode; onChange: (v: ApprovalMode) => void }) {
  return (
    <div className="field">
      <div className="field-label">Approval policy</div>
      <div className="mode-grid">
        {MODES.map((m) => (
          <button type="button" key={m.v} className={`mode-opt ${value === m.v ? "on" : ""}`} onClick={() => onChange(m.v)}>
            <div className="mo-title"><Icon name="shield" size={13} /> {m.t}</div>
            <div className="muted tiny">{m.d}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function ExternalToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle-row">
      <span className={`switch ${value ? "on" : ""}`} onClick={(e) => { e.preventDefault(); onChange(!value); }}><span /></span>
      <div>
        <div>Allow external (commercial) models</div>
        <div className="muted tiny">
          {value ? "Code snippets may be sent to external APIs such as Claude/OpenAI." : "Off: only in-house models (vLLM etc.) can be used; code never leaves the organization."}
        </div>
      </div>
    </label>
  );
}

function MergeToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle-row">
      <span className={`switch ${value ? "on" : ""}`} onClick={(e) => { e.preventDefault(); onChange(!value); }}><span /></span>
      <div>
        <div>Allow merging directly into the main branch</div>
        <div className="muted tiny">
          {value ? "Developers can merge a workspace into the main branch from ADE with one click (no force push, stops on conflict)." : "Off: changes reach the main branch only through a PR/MR."}
        </div>
      </div>
    </label>
  );
}

function trackerAuto(repo: string) {
  if (/gitlab/i.test(repo)) return "GitLab issues";
  if (/github/i.test(repo)) return "GitHub issues";
  return null;
}

function TrackerField({ value, repo, onChange }: { value: string; repo: string; onChange: (v: string) => void }) {
  const [kind, key] = value.includes(":") ? value.split(":") : [value || "auto", ""];
  const auto = trackerAuto(repo);
  const set = (k: string, v: string) => onChange(k === "auto" ? "" : k === "none" ? "none" : `${k}:${v.toUpperCase()}`);
  return (
    <div className="field">
      <div className="field-label">Where tasks come from (issues)</div>
      <div className="row wrap">
        <div className="seg">
          <button type="button" className={kind === "auto" ? "on" : ""} onClick={() => set("auto", "")}>{auto ?? "Repository host"}</button>
          <button type="button" className={kind === "jira" ? "on" : ""} onClick={() => set("jira", key)}>Jira</button>
          <button type="button" className={kind === "linear" ? "on" : ""} onClick={() => set("linear", key)}>Linear</button>
          <button type="button" className={kind === "none" ? "on" : ""} onClick={() => set("none", "")}>None</button>
        </div>
        {(kind === "jira" || kind === "linear") && (
          <input className="sm-input" value={key} onChange={(e) => set(kind, e.target.value)} placeholder={kind === "jira" ? "Project key, e.g. PAY" : "Team key, e.g. ENG"} />
        )}
      </div>
      <div className="muted tiny">
        {kind === "auto" && (auto ? `${auto} is detected from the repository. For a private repository, set ADE_GITHUB_TOKEN / ADE_GITLAB_TOKEN on the server.` : "This repository is not on GitHub/GitLab; choose Jira or Linear.")}
        {kind === "jira" && "ADE_JIRA_URL and ADE_JIRA_TOKEN (plus ADE_JIRA_EMAIL for Jira Cloud) must be set on the server."}
        {kind === "linear" && "ADE_LINEAR_API_KEY must be set on the server."}
        {" "}Keys stay on the server and never reach the app.
      </div>
    </div>
  );
}

// ───────────────────────────── models ────────────────────────────

function Models() {
  const s = useStore();
  return (
    <div className="admin-sec">
      <p className="muted">Models are defined in <code>ade-server.toml</code> on the server; API keys live in the server's environment variables and never reach the client. Models without a key are not listed here.</p>
      <table className="table">
        <thead><tr><th>Model</th><th>ID</th><th>Provider</th><th>Location</th></tr></thead>
        <tbody>
          {s.models.map((m) => (
            <tr key={m.id}>
              <td>{m.display_name}</td>
              <td className="mono muted">{m.id}</td>
              <td>{m.provider}</td>
              <td>{m.external ? <span className="chip warnchip"><Icon name="globe" size={12} /> External</span> : <span className="chip"><Icon name="lock" size={12} /> In-house</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ───────────────────────────── usage ─────────────────────────────

function Usage() {
  const s = useStore();
  const [days, setDays] = useState(7);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api.usage(days).then(setRows).catch((e) => setErr(String(e))); }, [days]);
  const name = (id: string) => s.models.find((m) => m.id === id)?.display_name ?? id;
  const byModel = Object.values(rows.reduce<Record<string, UsageRow>>((acc, r) => {
    const a = acc[r.model] ?? { ...r, user_name: "", calls: 0, input_tokens: 0, output_tokens: 0 };
    a.calls += r.calls; a.input_tokens += r.input_tokens; a.output_tokens += r.output_tokens;
    acc[r.model] = a;
    return acc;
  }, {})).sort((a, b) => b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens));
  const total = byModel.reduce((a, r) => a + r.input_tokens + r.output_tokens, 0) || 1;
  const ext = byModel.filter((r) => r.external).reduce((a, r) => a + r.input_tokens + r.output_tokens, 0);

  return (
    <div className="admin-sec">
      <div className="row">
        <div className="seg">
          {[1, 7, 30].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{d === 1 ? "Today" : `${d} days`}</button>)}
        </div>
        <span className="grow" />
        <span className="muted tiny">Share sent to external models: <strong>{Math.round((ext / total) * 100)}%</strong></span>
      </div>
      {err && <div className="err">{err}</div>}
      <div className="usage-bars">
        {byModel.map((r) => {
          const t = r.input_tokens + r.output_tokens;
          return (
            <div key={r.model} className="ub-row">
              <div className="ub-name"><Icon name={r.external ? "globe" : "lock"} size={12} /> {name(r.model)}</div>
              <div className="ub-track"><div className={`ub-fill ${r.external ? "ext" : ""}`} style={{ width: `${Math.max(2, (t / total) * 100)}%` }} /></div>
              <div className="ub-val">{fmtTokens(t)} · {r.calls} calls</div>
            </div>
          );
        })}
        {byModel.length === 0 && <div className="muted">No model calls in this period.</div>}
      </div>
      <table className="table">
        <thead><tr><th>User</th><th>Model</th><th>Location</th><th>Calls</th><th>Input tokens</th><th>Output tokens</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>{r.user_name}</td>
              <td>{name(r.model)}</td>
              <td>{r.external ? <span className="chip warnchip"><Icon name="globe" size={12} /> External</span> : <span className="chip"><Icon name="lock" size={12} /> In-house</span>}</td>
              <td>{r.calls}</td>
              <td>{fmtTokens(r.input_tokens)}</td>
              <td>{fmtTokens(r.output_tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted tiny">Source: model calls in the immutable audit log. Token cost of in-house models is bounded by GPU capacity; external models are billed at the provider's price.</p>
    </div>
  );
}

// ───────────────────────────── audit ─────────────────────────────

const ACTION_TR: Record<string, string> = {
  login: "Sign-in", login_failed: "Failed sign-in", logout: "Sign-out", llm_call: "Model call", llm_blocked: "Model blocked",
  llm_error: "Model error", tool_call: "Tool call", approval_requested: "Approval requested", approval_granted: "Approved",
  approval_rejected: "Rejected", run_started: "Task started", run_cancelled: "Task stopped", run_follow_up: "Follow-up instruction",
  workspace_created: "Workspace created", workspace_deleted: "Workspace deleted", checkpoint_restored: "Checkpoint restored",
  pty_opened: "Terminal opened", project_created: "Project created", project_updated: "Project updated",
  user_created: "User added", key_issued: "Key generated", keys_revoked: "Access disabled", commit: "Commit",
  push: "Push", merged: "Merged into main branch", workspace_archived: "Workspace archived",
  workspace_restored: "Workspace restored", preview_opened: "Preview opened",
};

function Audit() {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [q, setQ] = useState("");
  useEffect(() => { api.audit(1000).then(setRows); api.users().then(setUsers); }, []);
  const names = useMemo(() => Object.fromEntries(users.map((u) => [u.id, u.name])), [users]);
  const filtered = rows.filter((r) => {
    if (!q) return true;
    const hay = `${ACTION_TR[r.action] ?? r.action} ${r.action} ${names[r.user_id ?? ""] ?? ""} ${JSON.stringify(r.detail)}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  });
  return (
    <div className="admin-sec">
      <div className="row">
        <input className="grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search: user, action, command…" />
        <span className="muted tiny">{filtered.length} entries · immutable</span>
      </div>
      <table className="table audit">
        <thead><tr><th>Time</th><th>User</th><th>Action</th><th>Details</th></tr></thead>
        <tbody>
          {filtered.map((r) => (
            <tr key={r.id}>
              <td className="muted nowrap">{new Date(r.ts).toLocaleString()}</td>
              <td>{names[r.user_id ?? ""] ?? <span className="muted">—</span>}</td>
              <td><span className={`chip act-${r.action}`}>{ACTION_TR[r.action] ?? r.action}</span></td>
              <td className="mono tiny detail">{summarizeDetail(r.detail)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function summarizeDetail(d: unknown): string {
  if (!d || typeof d !== "object") return "";
  const o = d as Record<string, unknown>;
  if (o.tool) return `${o.tool} ${JSON.stringify(o.input ?? "")}`;
  if (o.model && o.input_tokens !== undefined) return `${o.model} · ${o.input_tokens}↑ ${o.output_tokens}↓ · ${o.latency_ms} ms`;
  return Object.entries(o).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("  ");
}
