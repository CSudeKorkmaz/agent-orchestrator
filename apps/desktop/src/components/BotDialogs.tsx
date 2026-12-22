import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { DirListing, Project } from "../api/protocol";
import { getSettings } from "../state/settings";
import { useStore } from "../state/store";
import { writeWsPrefs } from "../state/wsprefs";
import { Icon } from "./icons";

const homeDir = (p: string) => p.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~");

/** Project chosen in "New bot" survives the trip through "Add project". */
let pendingBot: { name: string; identity: string; agent: string; projectId: string | null } | null = null;

function useOutside(ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    setTimeout(() => window.addEventListener("mousedown", h));
    return () => window.removeEventListener("mousedown", h);
  }, [ref, close]);
}

/** Host picker: this computer, or "Manage hosts" (remote hosts are not supported yet). */
function HostSelect() {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setOpen(false));
  return (
    <div className="pick" ref={ref}>
      <button type="button" className="pick-btn" onClick={() => setOpen(!open)}>
        <Icon name="cpu" size={13} /> <span className="grow">This computer</span> <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div className="pick-menu">
          <button type="button" className="pick-row on" onClick={() => setOpen(false)}><Icon name="check" size={12} /> This computer <span className="muted tiny">local</span></button>
          <div className="am-sep" />
          <button type="button" className="pick-row" onClick={() => { setOpen(false); setInfo(true); }}><Icon name="settings" size={12} /> Manage hosts…</button>
        </div>
      )}
      {info && (
        <div className="note-box tiny">
          <Icon name="alert" size={13} />
          <span>Only this computer is available for now. Running bots on another machine over SSH or on the team server comes in a later version. <button type="button" className="link" onClick={() => setInfo(false)}>OK</button></span>
        </div>
      )}
    </div>
  );
}

export function NewBotDialog() {
  const s = useStore();
  const installed = s.agents.filter((a) => a.installed);
  const saved = pendingBot;
  const [name, setName] = useState(saved?.name ?? "");
  const [identity, setIdentity] = useState(saved?.identity ?? "");
  const [agent, setAgent] = useState(saved?.agent ?? (installed.find((a) => a.id === getSettings().agent)?.id ?? installed[0]?.id ?? ""));
  const [projectId, setProjectId] = useState<string | null>(saved?.projectId ?? null);
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setMenu(false));
  useEffect(() => { pendingBot = null; }, []);
  const projects = s.projects.filter((p) => !s.botProjectIds.has(p.id));
  const shown = projects.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
  const linked = projects.find((p) => p.id === projectId);
  const keep = () => { pendingBot = { name, identity, agent, projectId }; };

  const create = async () => {
    if (!name.trim() || !agent) return;
    setBusy(true);
    setErr(null);
    try {
      const b = await api.createBot({ name: name.trim(), identity, agent, host: "local", project_id: projectId });
      writeWsPrefs(b.workspace_id, { agent, mode: getSettings().mode, yolo: getSettings().yolo });
      await s.reloadProjects();
      s.setDialog(null);
      s.setView("workspaces");
      s.open({ kind: "workspace", workspaceId: b.workspace_id });
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };

  return (
    <div className="modal bot-modal">
      <div className="modal-head">
        <h2>New bot</h2>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="bot-top">
        <div className="bot-avatar">{(name.trim()[0] ?? "?").toUpperCase()}</div>
        <label className="grow">Name
          <input autoFocus value={name} maxLength={60} placeholder="Give your bot a name" onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <label>Identity
        <textarea rows={4} value={identity} maxLength={4000} placeholder="Who it is and what it does. E.g. a careful code reviewer that checks PRs and finds and fills test gaps." onChange={(e) => setIdentity(e.target.value)} />
      </label>
      <div className="bot-grid">
        <label>Host
          <HostSelect />
        </label>
        <label>Agent
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {installed.length === 0 && <option value="">No agents installed</option>}
            {installed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      </div>

      <div className="pick" ref={ref}>
        {linked ? (
          <div className="linked">
            <Icon name="folder" size={13} /> <span className="grow ellipsis"><b>{linked.name}</b> <span className="muted mono tiny">{homeDir(linked.repo_url)}</span></span>
            <button type="button" className="link tiny" onClick={() => setMenu(!menu)}>Change</button>
            <button type="button" className="ibtn soft" title="Remove project" onClick={() => setProjectId(null)}><Icon name="x" size={12} /></button>
          </div>
        ) : (
          <button type="button" className="link-project" onClick={() => setMenu(!menu)}>
            <Icon name="plus" size={13} /> Link to a project
          </button>
        )}
        {menu && (
          <div className="pick-menu wide">
            {projects.length > 5 && <input className="pick-search" autoFocus placeholder="Search projects…" value={q} onChange={(e) => setQ(e.target.value)} />}
            <button type="button" className={`pick-row ${projectId === null ? "on" : ""}`} onClick={() => { setProjectId(null); setMenu(false); }}>
              <span className="am-check">{projectId === null && <Icon name="check" size={12} />}</span> None (standalone)
            </button>
            {shown.map((p) => (
              <button type="button" key={p.id} className={`pick-row ${projectId === p.id ? "on" : ""}`} onClick={() => { setProjectId(p.id); setMenu(false); }}>
                <span className="am-check">{projectId === p.id && <Icon name="check" size={12} />}</span>
                <span className="grow ellipsis">{p.name}</span> <span className="muted mono tiny ellipsis">{homeDir(p.repo_url)}</span>
              </button>
            ))}
            {shown.length === 0 && q && <div className="muted tiny pick-empty">No matching projects</div>}
            <div className="am-sep" />
            <button type="button" className="pick-row" onClick={() => { keep(); s.setDialog({ kind: "addProject", then: "newBot" }); }}><Icon name="plus" size={12} /> Add project…</button>
            <button type="button" className="pick-row" onClick={() => { keep(); s.setDialog({ kind: "manageProjects" }); }}><Icon name="settings" size={12} /> Manage projects</button>
          </div>
        )}
      </div>
      <div className="muted tiny">
        {linked
          ? <>The bot works in its own worktree on this project's <span className="mono">bot-…</span> branch; it never touches the main folder.</>
          : <>A standalone bot works in its own folder (<span className="mono">~/ade/bots/…</span>). You can create a new bot linked to a project at any time.</>}
      </div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn ghost" onClick={() => s.setDialog(null)}>Cancel</button>
        <button className="btn primary" disabled={busy || !name.trim() || !agent} onClick={create}>{busy ? "Creating…" : "Create"}</button>
      </div>
    </div>
  );
}

/** Remembers the project just added so New bot can pre-select it. */
function afterAdd(s: ReturnType<typeof useStore>, p: Project, then?: "newBot") {
  if (then === "newBot") {
    pendingBot = { ...(pendingBot ?? { name: "", identity: "", agent: "" }), projectId: p.id };
    s.setDialog({ kind: "newBot" });
  } else {
    s.setDialog(null);
  }
}

export function AddProjectDialog({ step: initial, then }: { step?: "browse" | "clone" | "create"; then?: "newBot" }) {
  const s = useStore();
  const [step, setStep] = useState(initial);
  const back = () => (initial ? (then === "newBot" ? s.setDialog({ kind: "newBot" }) : s.setDialog(null)) : setStep(undefined));
  const done = async (p: Project) => { await s.reloadProjects(); afterAdd(s, p, then); };
  const close = () => (then === "newBot" ? s.setDialog({ kind: "newBot" }) : s.setDialog(null));
  return (
    <div className="modal add-project">
      <div className="modal-head">
        {step && <button className="ibtn" title="Back" onClick={back}><Icon name="chevronLeft" size={15} /></button>}
        <h2>{step === "browse" ? "Choose folder" : step === "clone" ? "Clone from URL" : step === "create" ? "Create new project" : "Add project"}</h2>
        <span className="grow" />
        <button className="ibtn" onClick={close} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>
      {!step && (
        <>
          <label>Host <HostSelect /></label>
          <div className="add-options">
            <button className="add-opt" onClick={() => setStep("browse")}>
              <Icon name="folder" size={18} />
              <span><b>Choose folder</b><span className="muted tiny">A git repository on your computer</span></span>
            </button>
            <button className="add-opt" onClick={() => setStep("clone")}>
              <Icon name="globe" size={18} />
              <span><b>Clone from URL</b><span className="muted tiny">GitHub, GitLab or any other git address</span></span>
            </button>
            <button className="add-opt" onClick={() => setStep("create")}>
              <Icon name="plus" size={18} />
              <span><b>Create new project</b><span className="muted tiny">Creates an empty git repository</span></span>
            </button>
          </div>
        </>
      )}
      {step === "browse" && <BrowseStep onDone={done} />}
      {step === "clone" && <CloneStep onDone={done} />}
      {step === "create" && <CreateStep onDone={done} />}
    </div>
  );
}

/** Folder browser on this computer; any git folder can be added. */
function BrowseStep({ onDone }: { onDone: (p: Project) => void }) {
  const [list, setList] = useState<DirListing | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async (path?: string) => {
    setErr(null);
    try { const l = await api.fsList(path); setList(l); setTyped(homeDir(l.path)); } catch (e) { setErr(String(e)); }
  };
  useEffect(() => { go(); }, []);
  const add = async (path: string) => {
    setBusy(true);
    setErr(null);
    try { onDone(await api.createProject({ name: "", repo_url: path, allow_external_llm: true, approval_mode: "risky" })); }
    catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  return (
    <div className="browse">
      <form className="row" onSubmit={(e) => { e.preventDefault(); go(typed); }}>
        <button type="button" className="ibtn" title="Parent folder" disabled={!list?.parent} onClick={() => list?.parent && go(list.parent)}><Icon name="chevronLeft" size={14} /></button>
        <button type="button" className="ibtn" title="Home folder" onClick={() => go()}><Icon name="home" size={14} /></button>
        <input className="grow mono" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="~/projects" />
      </form>
      <div className="browse-list">
        {list?.entries.length === 0 && <div className="muted tiny pick-empty">No subfolders in this folder.</div>}
        {list?.entries.map((e) => (
          <div key={e.path} className="browse-row" onDoubleClick={() => go(e.path)}>
            <Icon name={e.is_git ? "branch" : "folder"} size={13} className={e.is_git ? "" : "muted"} />
            <button className="grow ellipsis browse-name" onClick={() => go(e.path)}>{e.name}</button>
            {e.is_git && <button className="btn sm" disabled={busy} onClick={() => add(e.path)}>Add</button>}
          </div>
        ))}
      </div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="muted tiny grow">{list?.is_git ? "This folder is a git repository." : "Folders that are git repositories show a branch icon."}</span>
        <button className="btn primary" disabled={busy || !list?.is_git} onClick={() => list && add(list.path)}>{busy ? "Adding…" : "Add this folder"}</button>
      </div>
    </div>
  );
}

function CloneStep({ onDone }: { onDone: (p: Project) => void }) {
  const s = useStore();
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState(homeDir(s.projectsDir));
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const guess = url.trim().replace(/\/+$/, "").split(/[/:]/).pop()?.replace(/\.git$/, "") ?? "";
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try { onDone(await api.cloneProject(url.trim(), parent.trim(), folder.trim() || undefined)); }
    catch (x) { setErr(String(x)); } finally { setBusy(false); }
  };
  return (
    <form className="col" onSubmit={submit}>
      <p className="muted tiny">Enter the git address and choose where to clone it. Private repositories use your computer's git credentials (SSH key or saved token).</p>
      <label>Git address
        <input autoFocus className="mono" value={url} placeholder="https://github.com/user/repo.git" onChange={(e) => setUrl(e.target.value)} />
      </label>
      <div className="bot-grid">
        <label>Parent folder
          <input className="mono" value={parent} onChange={(e) => setParent(e.target.value)} />
        </label>
        <label>Folder name
          <input className="mono" value={folder} placeholder={guess || "repo"} onChange={(e) => setFolder(e.target.value)} />
        </label>
      </div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn primary" disabled={busy || !url.trim() || !parent.trim()}>{busy ? "Cloning…" : "Clone"}</button>
      </div>
    </form>
  );
}

function CreateStep({ onDone }: { onDone: (p: Project) => void }) {
  const s = useStore();
  const [name, setName] = useState("");
  const [parent, setParent] = useState(homeDir(s.projectsDir));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try { onDone(await api.createLocalProject(name.trim(), parent.trim())); }
    catch (x) { setErr(String(x)); } finally { setBusy(false); }
  };
  return (
    <form className="col" onSubmit={submit}>
      <p className="muted tiny">Give it a name; ADE creates the folder, runs <span className="mono">git init</span> and makes the first commit with a README.</p>
      <div className="bot-grid">
        <label>Name
          <input autoFocus value={name} placeholder="my-project" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>Location
          <input className="mono" value={parent} onChange={(e) => setParent(e.target.value)} />
        </label>
      </div>
      {name.trim() && <div className="muted tiny mono">{parent.replace(/\/$/, "")}/{name.trim().replace(/[^\p{L}\p{N}._-]+/gu, "-")}</div>}
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn primary" disabled={busy || !name.trim() || !parent.trim()}>{busy ? "Creating…" : "Create project"}</button>
      </div>
    </form>
  );
}

/** Copies text and reports it (clipboard may be unavailable in some webviews). */
export async function copyText(t: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(t); return true; } catch { return false; }
}

export function ProjectSettingsDialog({ projectId, inline }: { projectId: string; inline?: boolean }) {
  const s = useStore();
  const p = s.projectById(projectId);
  const [saved, setSaved] = useState(false);
  const [name, setName] = useState(p?.name ?? "");
  const [branch, setBranch] = useState(p?.default_branch ?? "");
  const [test, setTest] = useState(p?.test_command ?? "");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!p) return null;
  const all = s.workspaces[p.id] ?? [];
  const worktrees = all.filter((w) => w.path !== p.repo_url).length;
  const bots = s.bots.filter((b) => b.project_id === p.id);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.updateProject(p.id, { name: name.trim(), default_branch: branch.trim(), test_command: test.trim() });
      await s.reloadProjects();
      if (inline) { setSaved(true); setTimeout(() => setSaved(false), 1800); } else s.setDialog(null);
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const remove = async () => {
    setErr(null);
    try {
      await api.removeProject(p.id);
      for (const w of all) s.close(`ws:${w.id}`);
      await s.reloadProjects();
      if (!inline) s.setDialog(null);
    } catch (e) { setErr(String(e)); }
  };
  return (
    <div className={inline ? "set-card" : "modal"}>
      {!inline && (
        <div className="modal-head">
          <h2>Project settings</h2>
          <span className="grow" />
          <button className="ibtn" onClick={() => s.setDialog(null)} title="Close (Esc)"><Icon name="x" size={15} /></button>
        </div>
      )}
      <div className="muted mono tiny ellipsis" title={p.repo_url}>{homeDir(p.repo_url)}</div>
      <label>Name <input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <div className="bot-grid">
        <label>Main branch <input className="mono" value={branch} onChange={(e) => setBranch(e.target.value)} /></label>
        <label>Test command <input className="mono" value={test} placeholder="e.g. npm test" onChange={(e) => setTest(e.target.value)} /></label>
      </div>
      <div className="muted tiny">New workspaces start from the main branch and are merged back into it.</div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        {saved && <span className="muted tiny">Saved</span>}
        {!inline && <button className="btn ghost" onClick={() => s.setDialog(null)}>Cancel</button>}
        <button className="btn primary" disabled={busy || !name.trim() || !branch.trim()} onClick={save}>{busy ? "Saving…" : "Save"}</button>
      </div>
      <div className="danger-zone">
        <div className="grow">
          <b>Remove project from ADE</b>
          <div className="muted tiny">
            The folder{worktrees ? `, ${worktrees} worktree${worktrees === 1 ? "" : "s"}` : ""} and branches stay on disk; ADE only forgets the project.
          {bots.length > 0 && <> Delete this project's bots first: {bots.map((b) => b.name).join(", ")}.</>}
          </div>
        </div>
        {confirm
          ? <button className="btn sm danger" onClick={remove}>Yes, remove</button>
          : <button className="btn sm" disabled={bots.length > 0} onClick={() => setConfirm(true)}>Remove…</button>}
      </div>
    </div>
  );
}

export function RenameWorkspaceDialog({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const w = s.workspaceById(workspaceId);
  const [name, setName] = useState(w?.name ?? "");
  const [err, setErr] = useState<string | null>(null);
  if (!w) return null;
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try { await api.renameWorkspace(w.id, name.trim()); await s.reloadProjects(); s.setDialog(null); } catch (x) { setErr(String(x)); }
  };
  return (
    <form className="modal" onSubmit={save}>
      <div className="modal-head">
        <h2>Workspace details</h2>
        <span className="grow" />
        <button type="button" className="ibtn" onClick={() => s.setDialog(null)} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <label>Name <input autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
      <div className="muted tiny">Branch: <span className="mono">{w.branch}</span> · Folder: <span className="mono">{homeDir(w.path)}</span></div>
      <div className="muted tiny">The name is only shown in ADE; the branch name does not change.</div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button type="button" className="btn ghost" onClick={() => s.setDialog(null)}>Cancel</button>
        <button className="btn primary" disabled={!name.trim()}>Save</button>
      </div>
    </form>
  );
}

export function EditBotDialog({ botId }: { botId: string }) {
  const s = useStore();
  const b = s.bots.find((x) => x.id === botId);
  const [name, setName] = useState(b?.name ?? "");
  const [identity, setIdentity] = useState(b?.identity ?? "");
  const [agent, setAgent] = useState(b?.agent ?? "");
  const [err, setErr] = useState<string | null>(null);
  if (!b) return null;
  const installed = s.agents.filter((a) => a.installed || a.id === b.agent);
  const project = b.project_id ? s.projectById(b.project_id) : null;
  const save = async () => {
    setErr(null);
    try {
      await api.updateBot(b.id, { name: name.trim(), identity, agent });
      if (agent !== b.agent) {
        writeWsPrefs(b.workspace_id, { agent });
      }
      await s.reloadProjects();
      s.setDialog(null);
    } catch (e) { setErr(String(e)); }
  };
  return (
    <div className="modal bot-modal">
      <div className="modal-head">
        <h2>Edit bot</h2>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="bot-top">
        <div className="bot-avatar">{(name.trim()[0] ?? "?").toUpperCase()}</div>
        <label className="grow">Name <input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
      </div>
      <label>Identity <textarea rows={4} value={identity} maxLength={4000} onChange={(e) => setIdentity(e.target.value)} /></label>
      <div className="bot-grid">
        <label>Agent
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {installed.map((a) => <option key={a.id} value={a.id}>{a.name}{a.installed ? "" : " (not installed)"}</option>)}
          </select>
        </label>
        <label>Project <input disabled value={project ? project.name : "None (standalone)"} /></label>
      </div>
      <div className="muted tiny">Identity changes apply to new chats. To change the project, create a new bot linked to that project.</div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn ghost" onClick={() => s.setDialog(null)}>Cancel</button>
        <button className="btn primary" disabled={!name.trim() || !agent} onClick={save}>Save</button>
      </div>
    </div>
  );
}

export function ManageProjectsDialog() {
  const s = useStore();
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const projects = s.projects.filter((p) => !s.botProjectIds.has(p.id));
  const back = () => s.setDialog(pendingBot ? { kind: "newBot" } : null);
  return (
    <div className="modal">
      <div className="modal-head">
        <h2>Projects</h2>
        <span className="grow" />
        <button className="btn sm" onClick={() => s.setDialog({ kind: "addProject", then: pendingBot ? "newBot" : undefined })}><Icon name="plus" size={12} /> Add project</button>
        <button className="ibtn" onClick={back} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="proj-list">
        {projects.map((p) => {
          const ws = (s.workspaces[p.id] ?? []).length;
          const bots = s.bots.filter((b) => b.project_id === p.id).length;
          return (
            <div key={p.id} className="proj-row">
              <Icon name="folder" size={14} className="muted" />
              <div className="grow">
                <div><b>{p.name}</b> <span className="muted tiny">· {p.default_branch} · {ws} workspace{ws === 1 ? "" : "s"}{bots ? ` · ${bots} bot${bots === 1 ? "" : "s"}` : ""}</span></div>
                <div className="muted mono tiny ellipsis">{homeDir(p.repo_url)}</div>
              </div>
              <button className="link tiny" onClick={() => s.setDialog({ kind: "projectSettings", projectId: p.id })}>Settings</button>
              {confirm === p.id ? (
                <button className="btn sm danger" onClick={async () => {
                  setErr(null);
                  try { await api.removeProject(p.id); await s.reloadProjects(); setConfirm(null); } catch (e) { setErr(String(e)); }
                }}>Yes, remove from ADE</button>
              ) : (
                <button className="link tiny" onClick={() => setConfirm(p.id)}>Remove</button>
              )}
            </div>
          );
        })}
      </div>
      <p className="muted tiny">Removing only takes the project out of ADE; the folder and branches stay on disk.</p>
      {err && <div className="err">{err}</div>}
      <div className="row"><span className="grow" /><button className="btn ghost" onClick={back}>{pendingBot ? "Back to bot" : "Close"}</button></div>
    </div>
  );
}
