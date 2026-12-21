import { useState } from "react";
import { api } from "../api/client";
import type { Project, RunListItem, RunStatus, Workspace } from "../api/protocol";
import { ago, modelName, runTitle, STATUS_TR, tabKey, useStore } from "../state/store";
import { Icon } from "./icons";
import StatusDot from "./StatusDot";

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
          <Icon name="bot" size={14} /> <span className="grow">Yeni bot</span> <kbd>Ctrl B</kbd>
        </button>
      ) : (
        <button className="btn primary sb-newtask" onClick={() => s.setDialog({ kind: "newTask" })}>
          <Icon name="plus" size={14} /> <span className="grow">Yeni görev</span> <kbd>Ctrl N</kbd>
        </button>
      )}
      {!s.local && <nav className="sb-nav">
        <button className="sb-item" onClick={onSearch}>
          <Icon name="search" /> <span className="grow">Ara</span> <kbd>Ctrl K</kbd>
        </button>
        <button className={`sb-item ${s.active === "tasks" ? "on" : ""}`} onClick={() => s.open({ kind: "tasks" })}>
          <Icon name="tasks" /> <span className="grow">Görevler</span>
          {waiting > 0 && <span className="badge warn" title="Onay bekleyen">{waiting}</span>}
        </button>
        {s.user.is_admin && (
          <button className={`sb-item ${s.active === "admin" ? "on" : ""}`} onClick={() => s.open({ kind: "admin" })}>
            <Icon name="settings" /> <span className="grow">Yönetim</span>
          </button>
        )}
      </nav>}

      {s.local && <Bots />}

      <div className="sb-section">
        <span>{s.local ? "Projeler" : "Projeler"}</span>
        {s.user.is_admin && (
          <button className="ibtn" title={s.local ? "Proje ekle" : "Depo ekle"} onClick={() => s.setDialog(s.local ? { kind: "addProject" } : { kind: "addRepo" })}>
            <Icon name="plus" size={14} />
          </button>
        )}
      </div>

      <div className="sb-tree">
        {s.projects.length === 0 && (
          <div className="sb-empty">
            Henüz proje yok.
            {s.user.is_admin ? <> <button className="link" onClick={() => s.setDialog({ kind: "addRepo" })}>Depo ekleyin</button>.</> : " Yöneticinizden proje eklemesini isteyin."}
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
            <div className="muted tiny">{s.user.is_admin ? "Yönetici" : "Geliştirici"}</div>
          </div>
          <button className="ibtn" title="Çıkış yap" onClick={onLogout}><Icon name="logout" size={15} /></button>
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
  const ws = all.filter((w) => !w.archived);
  const archived = all.filter((w) => w.archived);
  const [showArchived, setShowArchived] = useState(false);
  return (
    <div className="sb-project">
      <div className="sb-row proj" onClick={toggle}>
        <Icon name={collapsed ? "chevronRight" : "chevronDown"} size={13} className="muted" />
        <Icon name="folder" size={14} className="muted" />
        <span className="grow ellipsis">{p.name}</span>
        {!p.allow_external_llm && <span title="Bu projede yalnızca kurum içi modeller kullanılabilir"><Icon name="lock" size={12} className="muted" /></span>}
        <button className="ibtn soft" title="Yeni workspace (paralel ajan için ayrı çalışma kopyası)" onClick={(e) => { e.stopPropagation(); setCreating(true); }}>
          <Icon name="plus" size={14} />
        </button>
      </div>
      {!collapsed && (
        <>
          {creating && <NewWorkspaceForm project={p} done={() => setCreating(false)} />}
          {ws.filter((w) => !s.bots.some((b) => b.workspace_id === w.id)).map((w) => <WorkspaceNode key={w.id} w={w} />)}
          {ws.length === 0 && !creating && !s.local && (
            <button className="sb-hint" onClick={() => s.setDialog({ kind: "newTask", projectId: p.id })}>+ İlk görevi başlat</button>
          )}
          {archived.length > 0 && (
            <button className="sb-hint" onClick={() => setShowArchived(!showArchived)}>
              <Icon name={showArchived ? "chevronDown" : "chevronRight"} size={11} /> Arşiv ({archived.length})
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
  const [menu, setMenu] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const busy = status === "executing" || status === "awaiting_approval";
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
  const remove = async () => {
    try {
      await api.deleteWorkspace(w.id);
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
          <div className="ellipsis">{w.name}</div>
          <div className="muted mono tiny ellipsis">
            <Icon name="branch" size={10} /> {w.branch}
            {s.local && lastAgent && <span className="ws-agent"> · {modelName(s, `cli:${lastAgent}`)}{status !== "none" ? ` · ${STATUS_TR[status]}` : ""}</span>}
          </div>
        </div>
        <button className="ibtn soft" title="Workspace işlemleri" onClick={(e) => { e.stopPropagation(); setMenu(!menu); setConfirm(false); }}>
          <Icon name="list" size={13} />
        </button>
      </div>
      {menu && (
        <div className="ws-menu" onMouseLeave={() => { setMenu(false); setConfirm(false); }}>
          <button className="menu-item" onClick={() => { setMenu(false); s.open({ kind: "diff", workspaceId: w.id }); }}><Icon name="diff" size={13} /> Farkları incele</button>
          {!s.local && <button className="menu-item" onClick={() => { setMenu(false); s.open({ kind: "new", workspaceId: w.id }); }}><Icon name="plus" size={13} /> Yeni görev</button>}
          <button className="menu-item" disabled={busy} title="Klasör sunucudan kaldırılır; branch ve geçmiş kalır, istediğinizde geri yüklenir" onClick={archive}>
            <Icon name="history" size={13} /> Arşivle
          </button>
          {confirm ? (
            <button className="menu-item danger" onClick={remove}><Icon name="trash" size={13} /> Emin misiniz? Branch de silinir</button>
          ) : (
            <button className="menu-item danger" disabled={busy} title={busy ? "Ajan çalışırken silinemez" : ""} onClick={() => setConfirm(true)}>
              <Icon name="trash" size={13} /> Workspace'i sil
            </button>
          )}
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
          <Icon name="plus" size={12} /> <span>Yeni görev</span>
        </button>
      )}
    </div>
  );
}

function ArchivedNode({ w }: { w: Workspace }) {
  const s = useStore();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="sb-row ws archived" title={`${w.branch} — klasör kaldırıldı, branch ve görev geçmişi duruyor`}>
      <Icon name="history" size={12} className="muted" />
      <div className="grow">
        <div className="ellipsis muted">{w.name}</div>
        {err && <div className="err tiny">{err}</div>}
      </div>
      <button className="link tiny" disabled={busy} onClick={async () => {
        setBusy(true);
        try { await api.unarchive(w.id); await s.reloadProjects(); } catch (e) { setErr(String(e)); } finally { setBusy(false); }
      }}>{busy ? "…" : "Geri yükle"}</button>
    </div>
  );
}

function NewWorkspaceForm({ project, done }: { project: Project; done: () => void }) {
  const s = useStore();
  const [name, setName] = useState(`ajan-${(s.workspaces[project.id]?.length ?? 0) + 1}`);
  const [base, setBase] = useState(project.default_branch);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      const w = await api.createWorkspace(project.id, name, base);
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
      <div className="muted tiny">Yeni workspace — kendi branch'i olan ayrı bir çalışma kopyası</div>
      <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ad" autoFocus />
      <input value={base} onChange={(e) => setBase(e.target.value)} placeholder="Hangi branch'ten?" />
      {err && <div className="err tiny">{err}</div>}
      <div className="row">
        <button className="btn primary sm" disabled={busy}>{busy ? "Hazırlanıyor…" : "Oluştur"}</button>
        <button type="button" className="btn ghost sm" onClick={done}>Vazgeç</button>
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
  return (
    <div className="sb-bots">
      <div className="sb-section clickable" onClick={() => setOpen(!open)}>
        <span><Icon name={open ? "chevronDown" : "chevronRight"} size={11} /> Botlar {s.bots.length > 0 && <span className="muted">({s.bots.length})</span>}</span>
        <button className="ibtn" title="Yeni bot" onClick={(e) => { e.stopPropagation(); s.setDialog({ kind: "newBot" }); }}><Icon name="plus" size={14} /></button>
      </div>
      {open && s.bots.length === 0 && (
        <button className="sb-hint" onClick={() => s.setDialog({ kind: "newBot" })}>+ İlk botunuzu oluşturun: adı, kimliği ve ajanı olan bir takım arkadaşı</button>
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
                <div className="muted tiny ellipsis">{modelName(s, `cli:${b.agent}`)} · {project ? project.name : "bağımsız"}{status !== "none" ? ` · ${STATUS_TR[status]}` : ""}</div>
              </div>
              <button className="ibtn soft" title="Bot işlemleri" onClick={(e) => { e.stopPropagation(); setMenu(menu === b.id ? null : b.id); setErr(null); }}><Icon name="list" size={13} /></button>
            </div>
            {menu === b.id && (
              <div className="ws-menu" onMouseLeave={() => setMenu(null)}>
                <button className="menu-item" onClick={() => { setMenu(null); s.open({ kind: "diff", workspaceId: b.workspace_id }); }}><Icon name="diff" size={13} /> Farkları incele</button>
                <button className="menu-item danger" onClick={async () => {
                  try {
                    await api.deleteBot(b.id);
                    s.close(`ws:${b.workspace_id}`);
                    setMenu(null);
                    await s.reloadProjects();
                  } catch (e) { setErr(String(e)); }
                }}><Icon name="trash" size={13} /> Botu sil {b.project_id ? "(worktree'si de silinir)" : "(klasörü diskte kalır)"}</button>
                {err && <div className="err tiny">{err}</div>}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
