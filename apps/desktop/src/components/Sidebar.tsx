import { useState } from "react";
import { api } from "../api/client";
import type { Bot, DeleteLoss, Project, RunListItem, RunStatus, Workspace } from "../api/protocol";
import { ago, modelName, runTitle, STATUS_TR, tabKey, useStore } from "../state/store";
import { Icon } from "./icons";
import StatusDot from "./StatusDot";
import { copyText } from "./BotDialogs";
import AgentBadge from "./AgentBadge";
import { useAgentFor } from "../state/wsprefs";
import { OpenInItems } from "./OpenIn";
import { getSettings, useSettings } from "../state/settings";

/** Small transient confirmation for copy actions. */
function useFlash(): [string | null, (m: string) => void] {
  const [m, setM] = useState<string | null>(null);
  return [m, (x: string) => { setM(x); setTimeout(() => setM(null), 1600); }];
}

export function workspaceStatus(runs: RunListItem[]): RunStatus | "none" {
  if (runs.some((r) => r.status === "awaiting_approval")) return "awaiting_approval";
  if (runs.some((r) => ["queued", "planning", "executing", "checkpointing"].includes(r.status))) return "executing";
  if (runs.some((r) => r.status === "idle")) return "idle";
  return "none";
}

export default function Sidebar({ onSearch, onLogout }: { onSearch: () => void; onLogout: () => void }) {
  const s = useStore();
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [newFor, setNewFor] = useState<string | null>(null);
  const waiting = s.runs.filter((r) => r.status === "awaiting_approval").length;

  return (
    <aside className="sidebar">
      <div className="sb-brand">
        <span className="grow">Workspaces</span>
        {!s.local && <span className="sb-server" title={s.server}>{s.server.replace(/^https?:\/\//, "")}</span>}
      </div>

      {s.local ? (
        <button className="btn primary sb-newtask" onClick={() => s.setDialog({ kind: "newBot" })}>
          <Icon name="bot" size={14} /> <span className="grow">New bot</span> <kbd>Ctrl B</kbd>
        </button>
      ) : (
        <button className="btn primary sb-newtask" onClick={() => s.setDialog({ kind: "newTask" })}>
          <Icon name="plus" size={14} /> <span className="grow">New task</span> <kbd>Ctrl N</kbd>
        </button>
      )}
      {!s.local && <nav className="sb-nav">
        <button className="sb-item" onClick={onSearch}>
          <Icon name="search" /> <span className="grow">Search</span> <kbd>Ctrl K</kbd>
        </button>
        <button className={`sb-item ${s.active === "tasks" ? "on" : ""}`} onClick={() => s.open({ kind: "tasks" })}>
          <Icon name="tasks" /> <span className="grow">Tasks</span>
          {waiting > 0 && <span className="badge warn" title="Waiting for approval">{waiting}</span>}
        </button>
        {s.user.is_admin && (
          <button className={`sb-item ${s.active === "admin" ? "on" : ""}`} onClick={() => s.open({ kind: "admin" })}>
            <Icon name="settings" /> <span className="grow">Administration</span>
          </button>
        )}
      </nav>}

      {s.local && <Bots />}

      <div className="sb-section">
        <span>Projects</span>
        <span className="grow" />
        {s.projects.length > 1 && (() => {
          const anyOpen = s.projects.some((p) => !collapsed[p.id]);
          return (
            <button className="ibtn" title={anyOpen ? "Collapse all projects" : "Expand all projects"}
              onClick={() => setCollapsed(anyOpen ? Object.fromEntries(s.projects.map((p) => [p.id, true])) : {})}>
              <Icon name={anyOpen ? "chevronDown" : "chevronRight"} size={13} />
            </button>
          );
        })()}
        {s.user.is_admin && (
          <button className="ibtn" title={s.local ? "Add project" : "Add repository"} onClick={() => s.setDialog(s.local ? { kind: "addProject" } : { kind: "addRepo" })}>
            <Icon name="plus" size={14} />
          </button>
        )}
      </div>

      <div className="sb-tree">
        {s.projects.length === 0 && (
          <div className="sb-empty">
            No projects yet.
            {s.user.is_admin ? <> <button className="link" onClick={() => s.setDialog({ kind: "addRepo" })}>Add a repository</button>.</> : " Ask your administrator to add one."}
          </div>
        )}
        {s.projects.filter((p) => !s.botProjectIds.has(p.id)).map((p) => (
          <ProjectNode
            key={p.id}
            project={p}
            collapsed={!!collapsed[p.id]}
            toggle={() => setCollapsed((c) => ({ ...c, [p.id]: !c[p.id] }))}
            creating={newFor === p.id}
            setCreating={(v) => setNewFor(v ? p.id : null)}
          />
        ))}
      </div>

      {!s.local && (
        <div className="sb-foot">
          <div className="avatar">{s.user.name.slice(0, 1).toUpperCase()}</div>
          <div className="grow">
            <div>{s.user.name}</div>
            <div className="muted tiny">{s.user.is_admin ? "Administrator" : "Developer"}</div>
          </div>
          <button className="ibtn" title="Sign out" onClick={onLogout}><Icon name="logout" size={15} /></button>
        </div>
      )}
    </aside>
  );
}

function ProjectNode({ project: p, collapsed, toggle, creating, setCreating }: {
  project: Project; collapsed: boolean; toggle: () => void; creating: boolean; setCreating: (v: boolean) => void;
}) {
  const s = useStore();
  const all = s.workspaces[p.id] ?? [];
  // Primary worktree (the project's own folder) first, then the rest, newest first.
  const ws = all.filter((w) => !w.archived).sort((a, b) => Number(b.path === p.repo_url) - Number(a.path === p.repo_url));
  const archived = all.filter((w) => w.archived);
  const [showArchived, setShowArchived] = useState(false);
  const agentFor = useAgentFor();
  const [menu, setMenu] = useState(false);
  const [flash, setFlash] = useFlash();
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="sb-project">
      <div className="sb-row proj" onClick={() => {
        if (!s.local) return toggle();
        const main = ws.find((w) => w.path === p.repo_url) ?? ws[0];
        if (collapsed) toggle();
        if (main) { s.open({ kind: "workspace", workspaceId: main.id }); if (getSettings().autoSidebar) s.setRightPanel(true); } else toggle();
      }} title={s.local ? "Open project" : undefined}>
        <span className="chev" onClick={(e) => { e.stopPropagation(); toggle(); }} title={collapsed ? "Expand" : "Collapse"}>
          <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={13} className="muted" />
        </span>
        <Icon name="folder" size={14} className="muted" />
        <span className="grow ellipsis">{p.name}</span>
        {s.local && collapsed && [...new Set(ws.map((w) => agentFor(w.id, s.agentTerms[w.id]?.alive ? s.agentTerms[w.id].agent : null)))].slice(0, 2).map((a) => <AgentBadge key={a} agent={a} />)}
        {!p.allow_external_llm && <span title="Only in-house models can be used in this project"><Icon name="lock" size={12} className="muted" /></span>}
        {s.local && (
          <button className="ibtn soft" title="Project actions" onClick={(e) => { e.stopPropagation(); setMenu(!menu); setErr(null); }}>
            <Icon name="dots" size={14} />
          </button>
        )}
        <button className="ibtn soft" title="New workspace (a separate working copy for a parallel agent)" onClick={(e) => { e.stopPropagation(); setCreating(true); }}>
          <Icon name="plus" size={14} />
        </button>
      </div>
      {menu && (
        <div className="ws-menu" onMouseLeave={() => setMenu(false)}>
          <button className="menu-item" onClick={() => { setMenu(false); setCreating(true); }}><Icon name="plus" size={13} /> New workspace</button>
          <button className="menu-item" onClick={() => { setMenu(false); s.setDialog({ kind: "newTask", projectId: p.id }); }}><Icon name="play" size={13} /> New task…</button>
          <div className="am-sep" />
          <button className="menu-item" onClick={async () => { try { await api.reveal({ project_id: p.id }); setMenu(false); } catch (e) { setErr(String(e)); } }}><Icon name="folder" size={13} /> Open folder</button>
          <OpenInItems target={{ project_id: p.id }} onDone={() => setMenu(false)} onErr={setErr} />
          <button className="menu-item" onClick={async () => setFlash(await copyText(p.repo_url) ? "Path copied" : p.repo_url)}><Icon name="file" size={13} /> Copy path</button>
          <div className="am-sep" />
          <button className="menu-item" onClick={() => { setMenu(false); s.setDialog({ kind: "projectSettings", projectId: p.id }); }}><Icon name="settings" size={13} /> Project settings…</button>
          <button className="menu-item danger" onClick={() => { setMenu(false); s.setDialog({ kind: "projectSettings", projectId: p.id }); }}><Icon name="trash" size={13} /> Remove project from ADE…</button>
          {flash && <div className="muted tiny menu-note">{flash}</div>}
          {err && <div className="err tiny">{err}</div>}
        </div>
      )}
      {!collapsed && (
        <>
          {creating && <NewWorkspaceForm project={p} done={() => setCreating(false)} />}
          {ws.filter((w) => !s.bots.some((b) => b.workspace_id === w.id)).map((w) => <WorkspaceNode key={w.id} w={w} />)}
          {ws.length === 0 && !creating && s.local && (
            <button className="sb-hint" onClick={() => setCreating(true)}>+ New workspace (worktree on a separate branch)</button>
          )}
          {ws.length === 0 && !creating && !s.local && (
            <button className="sb-hint" onClick={() => s.setDialog({ kind: "newTask", projectId: p.id })}>+ Start the first task</button>
          )}
          {archived.length > 0 && (
            <button className="sb-hint" onClick={() => setShowArchived(!showArchived)}>
              <Icon name={showArchived ? "chevronDown" : "chevronRight"} size={11} /> Archive ({archived.length})
            </button>
          )}
          {showArchived && archived.map((w) => <ArchivedNode key={w.id} w={w} />)}
        </>
      )}
    </div>
  );
}

const shortModel = (n: string) => n.split(" (")[0].split(" ").slice(0, 2).join(" ");

function WorkspaceNode({ w }: { w: Workspace }) {
  const s = useStore();
  const runs = s.runs.filter((r) => r.workspace_id === w.id);
  const status = workspaceStatus(runs);
  const term = s.agentTerms[w.id];
  const lastAgent = term?.agent ?? runs.find((r) => r.model.startsWith("cli:"))?.model.slice(4);
  const isCurrent = s.currentWorkspace?.id === w.id;
  const agentFor = useAgentFor();
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [flash, setFlash] = useFlash();
  const project = s.projectById(w.project_id);
  // The project's own folder (like "My workspace"): never deleted or archived.
  const primary = !!project && project.repo_url === w.path;
  const busy = status === "executing" || status === "awaiting_approval";
  const confirmDelete = useSettings().confirmDelete;
  const closeTabs = () => {
    for (const t of s.tabs) {
      const k = tabKey(t);
      if ((t.kind === "new" || t.kind === "diff" || t.kind === "workspace") && t.workspaceId === w.id) s.close(k);
      if (t.kind === "run" && runs.some((r) => r.id === t.runId)) s.close(k);
    }
  };
  const archive = async () => {
    setErr(null);
    try { await api.archive(w.id); closeTabs(); setMenu(false); await s.reloadProjects(); } catch (e) { setErr(String(e)); }
  };
  const [loss, setLoss] = useState<DeleteLoss | null>(null);
  // Work that exists nowhere else is always asked about, even with confirmations off.
  const askRemove = async () => {
    setErr(null);
    try {
      const l = await api.deleteLoss(w.id);
      if (!confirmDelete && l.uncommitted + l.commits === 0) return remove(false);
      setLoss(l);
      setConfirm(true);
    } catch (e) { setErr(String(e)); }
  };
  const remove = async (discard: boolean) => {
    try {
      await api.deleteWorkspace(w.id, discard);
      closeTabs();
      await s.reloadProjects();
    } catch (e) {
      setErr(String(e));
    }
  };
  return (
    <div className={`sb-ws ${isCurrent ? "current" : ""}`}>
      <div className="sb-row ws" onClick={() => s.open(s.local ? { kind: "workspace", workspaceId: w.id } : runs[0] ? { kind: "run", runId: runs[0].id } : { kind: "new", workspaceId: w.id })}>
        <StatusDot status={status} />
        <div className="grow">
          <div className="ellipsis ws-name">
            {primary && <span title="Main worktree: the project's own folder"><Icon name="home" size={11} className="muted" /></span>}
            <span className="ellipsis">{w.name}</span>
            {primary && <span className="ws-badge" title="Main worktree: the project's own folder">main</span>}
          </div>
          <div className="muted mono tiny ellipsis">
            <Icon name="branch" size={10} /> {w.branch}
            {s.local && status !== "none" && <span className="ws-agent"> · {STATUS_TR[status]}</span>}
          </div>
        </div>
        {s.local && <AgentBadge agent={agentFor(w.id, term?.alive ? term.agent : null, lastAgent)} title={`Agent: ${modelName(s, `cli:${agentFor(w.id, term?.alive ? term.agent : null, lastAgent)}`)}`} />}
        <button className="ibtn soft" title="Workspace actions" onClick={(e) => { e.stopPropagation(); setMenu(!menu); setConfirm(false); }}>
          <Icon name="list" size={13} />
        </button>
      </div>
      {menu && (
        <div className="ws-menu" onMouseLeave={() => { setMenu(false); setConfirm(false); }}>
          <button className="menu-item" onClick={() => { setMenu(false); s.open({ kind: "diff", workspaceId: w.id }); }}><Icon name="diff" size={13} /> Review changes</button>
          {!s.local && <button className="menu-item" onClick={() => { setMenu(false); s.open({ kind: "new", workspaceId: w.id }); }}><Icon name="plus" size={13} /> New task</button>}
          <button className="menu-item" onClick={() => { setMenu(false); s.setDialog({ kind: "renameWorkspace", workspaceId: w.id }); }}><Icon name="edit" size={13} /> Edit details…</button>
          {s.local && <button className="menu-item" onClick={async () => { try { await api.reveal({ workspace_id: w.id }); setMenu(false); } catch (e) { setErr(String(e)); } }}><Icon name="folder" size={13} /> Open folder</button>}
          {s.local && <OpenInItems target={{ workspace_id: w.id }} onDone={() => setMenu(false)} onErr={setErr} />}
          <button className="menu-item" onClick={async () => setFlash(await copyText(w.path) ? "Path copied" : w.path)}><Icon name="file" size={13} /> Copy path</button>
          <button className="menu-item" onClick={async () => setFlash(await copyText(w.branch) ? "Branch name copied" : w.branch)}><Icon name="branch" size={13} /> Copy branch name</button>
          <div className="am-sep" />
          {primary ? (
            <div className="muted tiny menu-note">The project's own folder: it cannot be deleted or archived. Remove the project from ADE if needed.</div>
          ) : <>
          <button className="menu-item" disabled={busy} title="The folder is removed; the branch and history are kept and can be restored at any time" onClick={archive}>
            <Icon name="history" size={13} /> Archive
          </button>
          {confirm && loss ? (
            <LossConfirm loss={loss} busy={busy} onYes={() => remove(true)} onNo={() => setConfirm(false)} />
          ) : (
            <button className="menu-item danger" disabled={busy} title={busy ? "Cannot delete while the agent is working" : ""} onClick={askRemove}>
              <Icon name="trash" size={13} /> Delete workspace
            </button>
          )}
          </>}
          {flash && <div className="muted tiny menu-note">{flash}</div>}
          {err && <div className="err tiny">{err}</div>}
        </div>
      )}
      {!s.local && runs.slice(0, 4).map((r) => (
        <div
          key={r.id}
          className={`sb-row run ${s.active === tabKey({ kind: "run", runId: r.id }) ? "on" : ""}`}
          onClick={() => s.open({ kind: "run", runId: r.id })}
          title={r.prompt}
        >
          <StatusDot status={r.status} size={8} />
          <span className="grow ellipsis">{runTitle(r.prompt)}</span>
          <span className="muted tiny run-meta">{shortModel(s.models.find((m) => m.id === r.model)?.display_name ?? r.model)} · {ago(r.updated_at)}</span>
        </div>
      ))}
      {!s.local && (
        <button className="sb-row run new" onClick={() => s.open({ kind: "new", workspaceId: w.id })}>
          <Icon name="plus" size={12} /> <span>New task</span>
        </button>
      )}
    </div>
  );
}

/** Last question before a worktree is deleted: says exactly what would be lost. */
export function LossConfirm({ loss, keeps, busy, onYes, onNo }: { loss: DeleteLoss; keeps?: boolean; busy?: boolean; onYes: () => void; onNo: () => void }) {
  const risky = loss.uncommitted + loss.commits > 0;
  return (
    <div className="loss-box">
      {risky ? (
        <div className="loss-text"><Icon name="alert" size={13} /> <span>
          This workspace has {[loss.uncommitted > 0 && `uncommitted changes in ${loss.uncommitted} file${loss.uncommitted === 1 ? "" : "s"}`, loss.commits > 0 && `${loss.commits} commit${loss.commits === 1 ? "" : "s"} not on any other branch`].filter(Boolean).join(" and ")}. If you delete it, they <b>cannot be recovered</b>.
        </span></div>
      ) : <div className="muted tiny">{keeps ? "Its folder stays on disk." : "No work will be lost. The folder and branch are deleted, along with files ignored by git (such as .env)."}</div>}
      <div className="row">
        <button className="btn danger sm" disabled={busy} onClick={onYes}>{risky ? "Delete anyway" : "Delete"}</button>
        <button className="btn ghost sm" onClick={onNo}>Cancel</button>
      </div>
    </div>
  );
}

function ArchivedNode({ w }: { w: Workspace }) {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="sb-row ws archived" title={`${w.branch} — folder removed, branch and task history kept`}>
      <Icon name="history" size={12} className="muted" />
      <div className="grow">
        <div className="ellipsis muted">{w.name}</div>
        {err && <div className="err tiny">{err}</div>}
      </div>
      <button className="link tiny" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await api.unarchive(w.id); await s.reloadProjects(); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
      }}>{busy ? "…" : "Restore"}</button>
    </div>
  );
}

function NewWorkspaceForm({ project, done }: { project: Project; done: () => void }) {
  const s = useStore();
  const [name, setName] = useState(`agent-${(s.workspaces[project.id]?.length ?? 0) + 1}`);
  const [base, setBase] = useState(project.default_branch);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const w = await api.createWorkspace(project.id, name, base, getSettings().branchPrefix);
      await s.reloadProjects();
      done();
      s.open(s.local ? { kind: "workspace", workspaceId: w.id } : { kind: "new", workspaceId: w.id });
    } catch (x) {
      setErr(String(x));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="sb-form" onSubmit={submit}>
      <div className="muted tiny">New workspace — a separate working copy with its own branch</div>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Name" autoFocus />
      <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="Base branch" />
      {err && <div className="err tiny">{err}</div>}
      <div className="row">
        <button className="btn primary sm" disabled={busy}>{busy ? "Preparing…" : "Create"}</button>
        <button type="button" className="btn ghost sm" onClick={done}>Cancel</button>
      </div>
    </form>
  );
}

/** Bots: named agents, each working in its own workspace. */
function Bots() {
  const s = useStore();
  const [open, setOpen] = useState(true);
  const [menu, setMenu] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [flash, setFlash] = useFlash();
  const [loss, setLoss] = useState<DeleteLoss | null>(null);
  const remove = async (b: Bot, discard: boolean) => {
    try {
      await api.deleteBot(b.id, discard);
      s.close(`ws:${b.workspace_id}`);
      setMenu(null);
      await s.reloadProjects();
    } catch (e) { setErr(String(e)); }
  };
  const askRemove = async (b: Bot) => {
    setErr(null);
    try {
      // A standalone bot's folder stays on disk: nothing to lose.
      const l = b.project_id ? await api.deleteLoss(b.workspace_id) : { uncommitted: 0, commits: 0 };
      if (!getSettings().confirmDelete && l.uncommitted + l.commits === 0) return remove(b, false);
      setLoss(l);
      setConfirm(true);
    } catch (e) { setErr(String(e)); }
  };
  return (
    <div className="sb-bots">
      <div className="sb-section clickable" onClick={() => setOpen(!open)}>
        <span><Icon name={open ? "chevronDown" : "chevronRight"} size={11} /> Bots {s.bots.length > 0 && <span className="muted">({s.bots.length})</span>}</span>
        <button className="ibtn" title="New bot" onClick={(e) => { e.stopPropagation(); s.setDialog({ kind: "newBot" }); }}><Icon name="plus" size={14} /></button>
      </div>
      {open && s.bots.length === 0 && (
        <button className="sb-hint" onClick={() => s.setDialog({ kind: "newBot" })}>+ Create your first bot: a teammate with a name, an identity and an agent</button>
      )}
      {open && s.bots.map((b) => {
        const runs = s.runs.filter((r) => r.workspace_id === b.workspace_id);
        const term = s.agentTerms[b.workspace_id];
        const status = term?.alive ? term.status : workspaceStatus(runs);
        const project = b.project_id ? s.projectById(b.project_id) : null;
        const on = s.active === `ws:${b.workspace_id}`;
        return (
          <div key={b.id} className={`sb-ws ${on ? "current" : ""}`}>
            <div className="sb-row ws bot" onClick={() => s.open({ kind: "workspace", workspaceId: b.workspace_id })} title={b.identity}>
              <span className="bot-dot">{b.name[0]?.toUpperCase()}<StatusDot status={status} size={7} /></span>
              <div className="grow">
                <div className="ellipsis">{b.name}</div>
                <div className="muted tiny ellipsis">{modelName(s, `cli:${b.agent}`)} · {project ? project.name : "standalone"}{status !== "none" ? ` · ${STATUS_TR[status]}` : ""}</div>
              </div>
              <button className="ibtn soft" title="Bot actions" onClick={(e) => { e.stopPropagation(); setMenu(menu === b.id ? null : b.id); setErr(null); setConfirm(false); }}><Icon name="list" size={13} /></button>
            </div>
            {menu === b.id && (
              <div className="ws-menu" onMouseLeave={() => setMenu(null)}>
                <button className="menu-item" onClick={() => { setMenu(null); s.setDialog({ kind: "editBot", botId: b.id }); }}><Icon name="edit" size={13} /> Edit bot…</button>
                <button className="menu-item" onClick={() => { setMenu(null); s.open({ kind: "diff", workspaceId: b.workspace_id }); }}><Icon name="diff" size={13} /> Review changes</button>
                <button className="menu-item" onClick={async () => { try { await api.reveal({ workspace_id: b.workspace_id }); setMenu(null); } catch (e) { setErr(String(e)); } }}><Icon name="folder" size={13} /> Open folder</button>
                <OpenInItems target={{ workspace_id: b.workspace_id }} onDone={() => setMenu(null)} onErr={setErr} />
                <button className="menu-item" onClick={async () => { const w = s.workspaceById(b.workspace_id); if (w) setFlash(await copyText(w.path) ? "Path copied" : w.path); }}><Icon name="file" size={13} /> Copy path</button>
                <div className="am-sep" />
                {confirm && loss
                  ? <LossConfirm loss={loss} keeps={!b.project_id} onYes={() => remove(b, true)} onNo={() => setConfirm(false)} />
                  : <button className="menu-item danger" onClick={() => askRemove(b)}><Icon name="trash" size={13} /> Delete bot…</button>}
                {flash && <div className="muted tiny menu-note">{flash}</div>}
                {err && <div className="err tiny">{err}</div>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
