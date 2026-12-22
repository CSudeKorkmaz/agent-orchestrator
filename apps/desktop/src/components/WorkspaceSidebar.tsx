import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { Check, GitCommit, PushResponse, ScmChange, ScmState, SearchResult, TestRun, TreeEntry, Workspace } from "../api/protocol";
import type { AgentMode } from "../state/settings";
import { STATUS_TR, ago, runTitle, useStore } from "../state/store";
import { useAgentFor } from "../state/wsprefs";
import { useSettings } from "../state/settings";
import AgentBadge from "./AgentBadge";
import { Icon } from "./icons";
import { Changes, History } from "./RightPanel";
import { workspaceStatus } from "./Sidebar";
import StatusDot from "./StatusDot";
import { copyText } from "./BotDialogs";
import { menuAt } from "./TerminalView";

type SideTab = "explorer" | "agents" | "scm" | "checks";

/**
 * The workspace's right-hand sidebar: Explorer (the project's worktrees and
 * this worktree's files), Agents, Source Control and Checks.
 */
export default function WorkspaceSidebar({ ws, onOpenFile, onOpenDoc, onMoved, onShowAgent, onShowShell }: {
  ws: Workspace;
  onOpenFile: (path: string, line?: number) => void;
  /** "wdiff:<path>", "sdiff:<path>" or "commit:<sha>". */
  onOpenDoc: (doc: string) => void;
  onMoved: (from: string, to: string | null) => void;
  onShowAgent: (agent?: string, mode?: AgentMode) => void;
  onShowShell: () => void;
}) {
  const [tab, setTab] = useState<SideTab>(() => (localStorage.getItem("ade.side.tab") as SideTab) || "explorer");
  const pick = (t: SideTab) => { setTab(t); localStorage.setItem("ade.side.tab", t); };
  const T = (k: SideTab, icon: "folder" | "bot" | "branch" | "check", label: string) => (
    <button className={tab === k ? "on" : ""} onClick={() => pick(k)} title={label}>
      <Icon name={icon} size={14} /> <span className="rp-label">{label}</span>
    </button>
  );
  return (
    <aside className="rpanel wside">
      <div className="rp-tabs">
        {T("explorer", "folder", "Explorer")}
        {T("agents", "bot", "Agents")}
        {T("scm", "branch", "Source Control")}
        {T("checks", "check", "Checks")}
      </div>
      <div className="rp-body">
        {tab === "explorer" && <Explorer ws={ws} onOpenFile={onOpenFile} onMoved={onMoved} />}
        {tab === "agents" && <Agents ws={ws} onShowAgent={onShowAgent} onShowShell={onShowShell} />}
        {tab === "scm" && <SourceControl ws={ws} onOpenDoc={onOpenDoc} />}
        {tab === "checks" && <Checks ws={ws} />}
      </div>
    </aside>
  );
}

/* ───────────────────────── Explorer ───────────────────────── */

type Edit = { kind: "file" | "folder"; dir: string } | { kind: "rename"; path: string };
const FS_ERR: [string, string][] = [
  ["already-exists", "A file or folder with this name already exists."],
  ["invalid path", "Invalid name."],
  ["git's own files", "Git's own files cannot be changed from here."],
];
const fsErr = (e: unknown) => FS_ERR.find(([k]) => String(e).includes(k))?.[1] ?? String(e);
const parentOf = (p: string) => p.split("/").slice(0, -1).join("/");
const join = (d: string, n: string) => (d ? `${d}/${n}` : n);

function NameInput({ initial, icon, depth, onDone }: { initial: string; icon: "file" | "folder"; depth: number; onDone: (v: string | null) => void }) {
  const [v, setV] = useState(initial);
  const done = useRef(false);
  const end = (x: string | null) => { if (!done.current) { done.current = true; onDone(x && x.trim() && x.trim() !== initial ? x.trim() : null); } };
  return (
    <div className="tree-row edit" style={{ paddingLeft: 8 + depth * 12 }}>
      <span className="tree-sp" /><Icon name={icon} size={13} className="muted" />
      <input autoFocus value={v} onChange={(e) => setV(e.target.value)} onBlur={() => end(v)}
        onFocus={(e) => e.target.setSelectionRange(0, initial.lastIndexOf(".") > 0 ? initial.lastIndexOf(".") : initial.length)}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") end(v); if (e.key === "Escape") end(null); }} />
    </div>
  );
}

/** Text search over the workspace's files (ignored files are skipped). */
function FileSearch({ ws, q, onOpenFile }: { ws: Workspace; q: string; onOpenFile: (p: string, line?: number) => void }) {
  const [opt, setOpt] = useState({ regex: false, case: false });
  const [res, setRes] = useState<SearchResult | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    let on = true;
    const t = setTimeout(() => {
      api.search(ws.id, q, opt).then((r) => { if (on) { setRes(r); setErr(null); } }).catch((e) => { if (on) { setErr(String(e)); setRes(null); } });
    }, 200);
    return () => { on = false; clearTimeout(t); };
  }, [ws.id, q, opt]);
  const groups = new Map<string, SearchResult["hits"]>();
  for (const h of res?.hits ?? []) groups.set(h.path, [...(groups.get(h.path) ?? []), h]);
  return (
    <div className="search-res">
      <div className="row search-opts">
        <button className={`chip chip-btn ${opt.case ? "on" : ""}`} title="Match case" onClick={() => setOpt({ ...opt, case: !opt.case })}>Aa</button>
        <button className={`chip chip-btn ${opt.regex ? "on" : ""}`} title="Regular expression" onClick={() => setOpt({ ...opt, regex: !opt.regex })}>.*</button>
        <span className="muted tiny">{res ? `${res.hits.length}${res.truncated ? "+" : ""} results in ${groups.size} file${groups.size === 1 ? "" : "s"}` : err ? "" : "Searching…"}</span>
      </div>
      {err && <div className="err tiny">{err}</div>}
      {[...groups].map(([p, hits]) => (
        <div key={p}>
          <button className="tree-row" title={p} onClick={() => onOpenFile(p, hits[0].line)}>
            <Icon name="file" size={12} className="muted" /><span className="ellipsis">{p.split("/").pop()}</span>
            <span className="muted tiny ellipsis grow">{parentOf(p)}</span><span className="muted tiny">{hits.length}</span>
          </button>
          {hits.map((h, i) => (
            <button key={i} className="tree-row hit" onClick={() => onOpenFile(h.path, h.line)}><span className="muted tiny">{h.line}</span><span className="ellipsis mono">{h.text}</span></button>
          ))}
        </div>
      ))}
    </div>
  );
}

function Explorer({ ws, onOpenFile, onMoved }: { ws: Workspace; onOpenFile: (p: string, line?: number) => void; onMoved: (from: string, to: string | null) => void }) {
  const s = useStore();
  const project = s.projectById(ws.project_id);
  const agentFor = useAgentFor();
  const trees = (s.workspaces[ws.project_id] ?? [])
    .filter((w) => !w.archived && !s.bots.some((b) => b.workspace_id === w.id && b.workspace_id !== ws.id))
    .sort((a, b) => Number(b.path === project?.repo_url) - Number(a.path === project?.repo_url));
  const [showTrees, setShowTrees] = useState(true);
  const [kids, setKids] = useState<Record<string, TreeEntry[]>>({});
  const [open, setOpen] = useState<Set<string>>(new Set([""]));
  const [err, setErr] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [edit, setEdit] = useState<Edit | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; e: TreeEntry } | null>(null);
  const [del, setDel] = useState<{ e: TreeEntry; permanent: boolean } | null>(null);
  useEffect(() => {
    if (!menu) return;
    const f = () => setMenu(null);
    window.addEventListener("click", f);
    window.addEventListener("blur", f);
    return () => { window.removeEventListener("click", f); window.removeEventListener("blur", f); };
  }, [menu]);

  const load = useCallback(async (path: string) => {
    try {
      const v = await api.tree(ws.id, path);
      setKids((k) => ({ ...k, [path]: v }));
      setErr(null);
    } catch (e) { setErr(String(e)); }
  }, [ws.id]);

  const reloadAll = useCallback(() => { for (const p of open) load(p); }, [open, load]);

  useEffect(() => { load(""); }, [load]);
  // Agents change files: refresh when a turn ends, and on window focus.
  const runs = s.runs.filter((r) => r.workspace_id === ws.id);
  const term = s.agentTerms[ws.id];
  const pulse = `${workspaceStatus(runs)}|${term?.status ?? ""}`;
  useEffect(() => { reloadAll(); }, [pulse]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const f = () => reloadAll();
    window.addEventListener("focus", f);
    return () => window.removeEventListener("focus", f);
  }, [reloadAll]);

  const toggle = (p: string) => {
    setOpen((o) => {
      const n = new Set(o);
      if (n.has(p)) n.delete(p); else { n.add(p); if (!kids[p]) load(p); }
      return n;
    });
  };

  const startNew = (kind: "file" | "folder", dir: string) => {
    if (dir && !open.has(dir)) toggle(dir);
    setEdit({ kind, dir });
  };
  const finishEdit = async (name: string | null) => {
    const e = edit;
    setEdit(null);
    if (!e || !name) return;
    try {
      if (e.kind === "rename") {
        const to = join(parentOf(e.path), name);
        await api.fsOp(ws.id, { op: "rename", path: e.path, to });
        onMoved(e.path, to);
        load(parentOf(e.path));
      } else {
        const path = join(e.dir, name);
        await api.fsOp(ws.id, { op: e.kind === "file" ? "new_file" : "new_folder", path });
        await load(e.dir);
        if (e.kind === "file") onOpenFile(path); else toggle(path);
      }
      setErr(null);
    } catch (x) { setErr(fsErr(x)); }
  };
  const remove = async () => {
    if (!del) return;
    const { e, permanent } = del;
    setDel(null);
    try {
      await api.fsOp(ws.id, { op: "delete", path: e.path, permanent });
      onMoved(e.path, null);
      load(parentOf(e.path));
      setErr(null);
    } catch (x) {
      // No trash on this disk: offer real deletion instead.
      if (String(x).includes("trash-failed")) setDel({ e, permanent: true }); else setErr(fsErr(x));
    }
  };

  const showIgnored = useSettings().showIgnored;
  const render = (path: string, depth: number): React.ReactNode => <>
    {edit && edit.kind !== "rename" && edit.dir === path && <NameInput key={edit.kind} initial="" icon={edit.kind} depth={depth} onDone={finishEdit} />}
    {(kids[path] ?? []).filter((e) => showIgnored || !e.ignored).map((e) => (
      <div key={e.path}>
        {edit?.kind === "rename" && edit.path === e.path ? <NameInput initial={e.name} icon={e.dir ? "folder" : "file"} depth={depth} onDone={finishEdit} /> : <button
          onContextMenu={(ev) => { ev.preventDefault(); setMenu({ ...menuAt(ev, 210, 230), e }); }}
          className={`tree-row ${e.ignored ? "ignored" : ""} ${e.status ? `st-${e.status}` : ""}`}
          style={{ paddingLeft: 8 + depth * 12 }}
          onClick={() => (e.dir ? toggle(e.path) : onOpenFile(e.path))}
          title={e.path}
        >
          {e.dir
            ? <Icon name={open.has(e.path) ? "chevronDown" : "chevronRight"} size={11} className="muted" />
            : <span className="tree-sp" />}
          <Icon name={e.dir ? "folder" : "file"} size={13} className="muted" />
          <span className="grow ellipsis">{e.name}</span>
          {e.status && <span className={`tree-st st-${e.status}`}>{e.dir ? "•" : e.status}</span>}
        </button>}
        {e.dir && open.has(e.path) && (kids[e.path] ? render(e.path, depth + 1) : <div className="tree-row muted tiny" style={{ paddingLeft: 20 + depth * 12 }}>Loading…</div>)}
      </div>
    ))}
  </>;

  return (
    <div className="explorer">
      <div className="side-search">
        <Icon name="search" size={12} className="muted" />
        <input value={q} placeholder="Search in files" onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setQ(""); }} />
        {q && <button className="ibtn" title="Clear search" onClick={() => setQ("")}><Icon name="x" size={11} /></button>}
      </div>
      {q.trim() ? <FileSearch ws={ws} q={q} onOpenFile={onOpenFile} /> : <>
      {trees.length > 0 && (
        <div className="side-sec">
          <button className="side-sec-head" onClick={() => setShowTrees(!showTrees)}>
            <Icon name={showTrees ? "chevronDown" : "chevronRight"} size={11} />
            <span className="grow">Worktrees · {project?.name ?? ""}</span>
            <span className="muted">{trees.length}</span>
          </button>
          {showTrees && trees.map((w) => {
            const wr = s.runs.filter((r) => r.workspace_id === w.id);
            const t = s.agentTerms[w.id];
            const st = t?.alive ? t.status : workspaceStatus(wr);
            const primary = w.path === project?.repo_url;
            return (
              <button key={w.id} className={`wt-row ${w.id === ws.id ? "on" : ""}`} onClick={() => s.open({ kind: "workspace", workspaceId: w.id })} title={w.path}>
                <StatusDot status={st} size={7} />
                <div className="grow">
                  <div className="ellipsis">{primary && <Icon name="home" size={10} className="muted" />} {w.name}</div>
                  <div className="muted mono tiny ellipsis"><Icon name="branch" size={9} /> {w.branch}</div>
                </div>
                <AgentBadge agent={agentFor(w.id, t?.alive ? t.agent : null)} />
              </button>
            );
          })}
        </div>
      )}
      <div className="side-sec">
        <div className="side-sec-head static">
          <Icon name="folder" size={11} />
          <span className="grow ellipsis" title={ws.path}>{ws.path.split("/").pop()}</span>
          <button className="ibtn" title="New file" onClick={() => startNew("file", "")}><Icon name="plus" size={12} /></button>
          <button className="ibtn" title="New folder" onClick={() => startNew("folder", "")}><Icon name="folder" size={12} /></button>
          <button className="ibtn" title="Refresh" onClick={reloadAll}><Icon name="refresh" size={12} /></button>
          <button className="ibtn" title="Collapse all" onClick={() => setOpen(new Set([""]))}><Icon name="chevronUp" size={12} /></button>
        </div>
        {err && <div className="err tiny">{err}</div>}
        {del && (
          <div className="ask-bar col">
            <span><b className="mono">{del.e.path}</b> {del.permanent ? "could not be moved to the trash. Delete it permanently? This cannot be undone." : "will be moved to the trash."}</span>
            <div className="row">
              <button className="btn danger sm" onClick={remove}>{del.permanent ? "Delete permanently" : "Delete"}</button>
              <button className="btn ghost sm" onClick={() => setDel(null)}>Cancel</button>
            </div>
          </div>
        )}
        <div className="tree">{render("", 0)}</div>
        {kids[""]?.length === 0 && !edit && <div className="empty sm">This folder is empty.</div>}
      </div>
      </>}
      {menu && (
        <div className="ws-menu ctx-menu" style={{ left: menu.x, top: menu.y }}>
          <button className="menu-item" onClick={() => startNew("file", menu.e.dir ? menu.e.path : parentOf(menu.e.path))}>New file…</button>
          <button className="menu-item" onClick={() => startNew("folder", menu.e.dir ? menu.e.path : parentOf(menu.e.path))}>New folder…</button>
          <div className="am-sep" />
          <button className="menu-item" onClick={() => setEdit({ kind: "rename", path: menu.e.path })}>Rename…</button>
          <button className="menu-item" onClick={() => copyText(`${ws.path}/${menu.e.path}`)}>Copy path</button>
          <button className="menu-item" onClick={() => copyText(menu.e.path)}>Copy relative path</button>
          <div className="am-sep" />
          <button className="menu-item danger" onClick={() => setDel({ e: menu.e, permanent: false })}>Delete…</button>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Agents ───────────────────────── */

function Agents({ ws, onShowAgent, onShowShell }: { ws: Workspace; onShowAgent: (agent?: string, mode?: AgentMode) => void; onShowShell: () => void }) {
  const s = useStore();
  const agentFor = useAgentFor();
  const term = s.agentTerms[ws.id];
  const chats = s.runs.filter((r) => r.workspace_id === ws.id && r.mode !== "terminal").slice(0, 8);
  const others = (s.workspaces[ws.project_id] ?? []).filter((w) => w.id !== ws.id && !w.archived).map((w) => {
    const t = s.agentTerms[w.id];
    const st = t?.alive ? t.status : workspaceStatus(s.runs.filter((r) => r.workspace_id === w.id));
    return { w, st, agent: agentFor(w.id, t?.alive ? t.agent : null) };
  }).filter((x) => x.st !== "none");
  const installed = s.agents.filter((a) => a.installed);
  const missing = s.agents.filter((a) => !a.installed);
  const [showMissing, setShowMissing] = useState(false);
  const current = agentFor(ws.id);
  const name = (id: string) => s.agents.find((a) => a.id === id)?.name ?? id;

  return (
    <div className="agents-side">
      <div className="side-sec">
        <div className="side-sec-head static"><span className="grow">In this workspace</span></div>
        {term && (
          <button className="ag-row" onClick={() => onShowAgent(term.agent, "terminal")}>
            <StatusDot status={term.alive ? term.status : "none"} size={8} />
            <div className="grow">
              <div className="ellipsis">{name(term.agent)} <span className="muted tiny">· terminal</span></div>
              <div className="muted tiny">{term.alive ? STATUS_TR[term.status] ?? term.status : "Session ended"}{term.yolo ? " · YOLO" : ""}</div>
            </div>
            <AgentBadge agent={term.agent} />
          </button>
        )}
        {chats.map((r) => {
          const a = r.model.startsWith("cli:") ? r.model.slice(4) : current;
          return (
            <button key={r.id} className="ag-row" onClick={() => s.open({ kind: "run", runId: r.id })} title="Open chat in a separate tab">
              <StatusDot status={r.status} size={8} />
              <div className="grow">
                <div className="ellipsis">{runTitle(r.prompt)}</div>
                <div className="muted tiny">{STATUS_TR[r.status]} · {ago(r.created_at)}</div>
              </div>
              <AgentBadge agent={a} />
            </button>
          );
        })}
        {!term && chats.length === 0 && <div className="muted tiny side-note">No agent has run yet. Pick one below and start it.</div>}
        <button className="ag-row" onClick={onShowShell}>
          <Icon name="terminal" size={13} className="muted" />
          <div className="grow">Shell terminal</div>
        </button>
      </div>

      {others.length > 0 && (
        <div className="side-sec">
          <div className="side-sec-head static"><span className="grow">Other worktrees in this project</span></div>
          {others.map(({ w, st, agent }) => (
            <button key={w.id} className="ag-row" onClick={() => s.open({ kind: "workspace", workspaceId: w.id })}>
              <StatusDot status={st} size={8} />
              <div className="grow">
                <div className="ellipsis">{w.name}</div>
                <div className="muted tiny">{STATUS_TR[st] ?? st}</div>
              </div>
              <AgentBadge agent={agent} />
            </button>
          ))}
        </div>
      )}

      <div className="side-sec">
        <div className="side-sec-head static"><span className="grow">Installed agents</span></div>
        {installed.map((a) => (
          <div key={a.id} className={`ag-row static ${a.id === current ? "on" : ""}`}>
            <AgentBadge agent={a.id} title={a.name} />
            <div className="grow ellipsis muted tiny">{a.version ?? ""}</div>
            {a.chat && <button className="link tiny" onClick={() => onShowAgent(a.id, "chat")} title="Open in chat mode"><Icon name="chat" size={12} /></button>}
            <button className="link tiny" onClick={() => onShowAgent(a.id, "terminal")} title="Open in terminal mode"><Icon name="terminal" size={12} /></button>
          </div>
        ))}
        {installed.length === 0 && <div className="muted tiny side-note">No installed agents found.</div>}
        {missing.length > 0 && (
          <button className="side-sec-head" onClick={() => setShowMissing(!showMissing)}>
            <Icon name={showMissing ? "chevronDown" : "chevronRight"} size={11} /> <span className="grow">Not installed ({missing.length})</span>
          </button>
        )}
        {showMissing && missing.map((a) => (
          <div key={a.id} className="ag-row static">
            <span className="grow ellipsis tiny">{a.name}</span>
            <code className="tiny ellipsis" title={a.install_hint}>{a.install_hint}</code>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ───────────────────────── Source control ───────────────────────── */

type Busy = null | "commit" | "ai" | "fetch" | "pull" | "push" | "files";
const GIT_ERR: [string, string][] = [
  ["no-upstream", "This branch has no upstream. Push it first."],
  ["pull-conflict", "The remote changes conflict with yours. The pull was undone and your files did not change. Resolve the conflict in the terminal or have the agent do it."],
  ["agent is running", "Not possible while the agent is working; wait for it to finish."],
  ["refusing to push to the default branch", "The main branch is not pushed to directly from here; work in a separate workspace or push from the terminal."],
  ["has no 'origin' remote", "This repository has no remote (origin)."],
];
const gitErr = (e: unknown) => GIT_ERR.find(([k]) => String(e).includes(k))?.[1] ?? String(e);

function SourceControl({ ws, onOpenDoc }: { ws: Workspace; onOpenDoc: (d: string) => void }) {
  const s = useStore();
  const [st, setSt] = useState<ScmState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [okMsg, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState<Busy>(null);
  const [msg, setMsg] = useState("");
  const [discard, setDiscard] = useState<ScmChange[] | null>(null);
  const [diverged, setDiverged] = useState(false);
  const [pushed, setPushed] = useState<PushResponse | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [version, setVersion] = useState(0);
  const pulse = workspaceStatus(s.runs.filter((r) => r.workspace_id === ws.id));
  const working = pulse === "executing" || s.agentTerms[ws.id]?.status === "executing";
  const load = useCallback(() => { api.scm(ws.id).then((x) => setSt(x)).catch((e) => setErr(String(e))); }, [ws.id]);
  /** After anything that changes git state: this panel, the branch summary and open diff tabs. */
  const changed = useCallback(() => { load(); setVersion((v) => v + 1); window.dispatchEvent(new Event("ade-scm")); }, [load]);
  useEffect(() => { changed(); }, [changed, pulse]);
  useEffect(() => {
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  const model = `cli:${s.agents.find((a) => a.installed && a.chat)?.id ?? ""}`;
  const models = s.modelsFor(s.projectById(ws.project_id));
  const writer = models.find((m) => m.id === model)?.id ?? models[0]?.id;
  const act = async (kind: NonNullable<Busy>, f: () => Promise<string | void>) => {
    setBusy(kind); setErr(null); setOk(null); setDiverged(false);
    try { setOk((await f()) || null); } catch (e) {
      if (String(e).includes("diverged")) setDiverged(true); else setErr(gitErr(e));
    } finally { setBusy(null); changed(); }
  };
  const files = (action: "stage" | "unstage", paths: string[]) => act("files", async () => { await api.git(ws.id, { action, paths }); });
  const pull = (mode: "ff" | "merge" | "rebase") => act("pull", async () => {
    const n = Number((await api.git(ws.id, { action: "pull", mode })).message);
    return n ? `${n} commit${n === 1 ? "" : "s"} pulled.` : "Already up to date.";
  });

  const staged = st?.changes.filter((c) => c.staged) ?? [];
  const open = st?.changes.filter((c) => c.unstaged) ?? [];
  const count = staged.length || open.length;
  const commit = () => act("commit", async () => {
    const r = await api.commit(ws.id, msg.trim(), staged.length > 0);
    setMsg("");
    setPushed(null);
    return `Commit created: ${r.commit.slice(0, 7)}`;
  });

  const row = (c: ScmChange, isStaged: boolean) => (
    <div key={c.path} className="scm-row" title={c.path}>
      <button className="scm-file" onClick={() => onOpenDoc(`${isStaged ? "sdiff" : "wdiff"}:${c.path}`)}>
        <span className={`fst fst-${c.status === "U" ? "A" : c.status}`}>{c.status}</span>
        <span className="ellipsis">{c.path.split("/").pop()}</span>
        <span className="muted tiny ellipsis">{c.path.split("/").slice(0, -1).join("/")}</span>
      </button>
      {!isStaged && <button className="ibtn" title={c.status === "U" ? "Delete new file" : "Discard changes"} disabled={!!busy || working} onClick={() => setDiscard([c])}><Icon name="undo" size={12} /></button>}
      <button className="ibtn" title={isStaged ? "Unstage" : c.status === "C" ? "Mark as resolved" : "Stage"} disabled={!!busy} onClick={() => files(isStaged ? "unstage" : "stage", [c.path])}>
        {isStaged ? <span className="minus">−</span> : <Icon name="plus" size={12} />}
      </button>
    </div>
  );

  return (
    <div className="scm">
      {st && (
        <div className="scm-sum">
          <div className="row">
            <Icon name="branch" size={13} />
            <b className="mono ellipsis">{st.branch}</b>
            <span className="grow" />
            {st.branch !== st.base && (
              <span className="tiny" title={`Compared to ${st.base}`}>
                <span className={st.ahead ? "add" : "muted"}>↑{st.ahead}</span> <span className={st.behind ? "del" : "muted"}>↓{st.behind}</span>
              </span>
            )}
            <button className="ibtn" title="Refresh" onClick={changed}><Icon name="refresh" size={12} /></button>
          </div>
          <div className="muted tiny">
            {st.upstream ? <>Remote: <span className="mono">{st.upstream}</span> · {st.to_push} to push, {st.to_pull} to pull</> : "No remote branch"}
          </div>
          <div className="scm-remote">
            <button className="btn ghost sm" disabled={!!busy} title="Get the latest state of the remote; files do not change" onClick={() => act("fetch", async () => { await api.git(ws.id, { action: "fetch" }); return "Remote state updated."; })}>{busy === "fetch" ? "…" : "Fetch"}</button>
            <button className="btn ghost sm" disabled={!!busy || working || !st.upstream} onClick={() => pull("ff")}>{busy === "pull" ? "…" : `Pull${st.to_pull ? ` ↓${st.to_pull}` : ""}`}</button>
            <button className="btn ghost sm" disabled={!!busy || working} onClick={() => act("push", async () => { const r = await api.push(ws.id); setPushed(r); return `${r.branch} pushed.`; })}>{busy === "push" ? "…" : `Push${st.to_push ? ` ↑${st.to_push}` : ""}`}</button>
          </div>
        </div>
      )}
      {diverged && (
        <div className="ask-bar col">
          <span>Both you and the remote have new commits. How should they be combined?</span>
          <div className="row">
            <button className="btn sm" onClick={() => pull("merge")}>Merge</button>
            <button className="btn sm" onClick={() => pull("rebase")}>Rebase</button>
            <button className="btn ghost sm" onClick={() => setDiverged(false)}>Cancel</button>
          </div>
        </div>
      )}
      {discard && (
        <div className="ask-bar col">
          <span>{discard.length === 1 ? <b className="mono">{discard[0].path}</b> : <b>{discard.length} files</b>}: {discard.every((c) => c.status === "U") ? "new files will be deleted" : discard.some((c) => c.status === "U") ? "changes will be discarded and new files deleted" : "unstaged changes will be discarded"}. This cannot be undone.</span>
          <div className="row">
            <button className="btn danger sm" onClick={() => { const p = discard.map((c) => c.path); setDiscard(null); act("files", async () => { await api.git(ws.id, { action: "discard", paths: p }); }); }}>Discard changes</button>
            <button className="btn ghost sm" onClick={() => setDiscard(null)}>Cancel</button>
          </div>
        </div>
      )}
      {err && <div className="err tiny">{err}</div>}
      {okMsg && <div className="okmsg tiny">{okMsg}</div>}

      {st && st.changes.length > 0 && (
        <div className="commit-box pad8">
          <div className="commit-input">
            <textarea rows={2} value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Commit message (Ctrl+Enter)"
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && msg.trim() && !busy && !working) commit(); }} />
            <button className="ibtn ai-btn" title="Write the message with AI" disabled={!writer || !!busy} onClick={() => act("ai", async () => {
              const r = await api.aiText(ws.id, writer!, "commit");
              setMsg(r.body ? `${r.title}\n\n${r.body}` : r.title);
            })}>{busy === "ai" ? <span className="spin sm" /> : <Icon name="sparkle" size={14} />}</button>
          </div>
          <button className="btn primary sm full" disabled={!msg.trim() || !!busy || working} onClick={commit} title={working ? "Cannot commit while the agent is working" : ""}>
            <Icon name="commit" size={13} /> {busy === "commit" ? "…" : staged.length ? `Commit staged (${count})` : `Commit all (${count})`}
          </button>
        </div>
      )}
      {staged.length > 0 && (
        <div className="side-sec">
          <div className="side-sec-head static"><span className="grow">Staged</span><span>{staged.length}</span>
            <button className="ibtn" title="Unstage all" disabled={!!busy} onClick={() => files("unstage", [])}><span className="minus">−</span></button>
          </div>
          {staged.map((c) => row(c, true))}
        </div>
      )}
      {open.length > 0 && (
        <div className="side-sec">
          <div className="side-sec-head static"><span className="grow">Changes</span><span>{open.length}</span>
            <button className="ibtn" title="Discard all" disabled={!!busy || working} onClick={() => setDiscard(open.filter((c) => c.status !== "C"))}><Icon name="undo" size={12} /></button>
            <button className="ibtn" title="Stage all" disabled={!!busy} onClick={() => files("stage", [])}><Icon name="plus" size={12} /></button>
          </div>
          {open.map((c) => row(c, false))}
        </div>
      )}
      {st && st.changes.length === 0 && <div className="empty sm">No uncommitted changes.</div>}
      <Changes workspace={ws} branchOnly version={version} pushResult={pushed} />
      <CommitLog ws={ws} version={version} onOpen={(sha) => onOpenDoc(`commit:${sha}`)} />
      <div className="side-sec">
        <button className="side-sec-head" onClick={() => setShowHistory(!showHistory)}>
          <Icon name={showHistory ? "chevronDown" : "chevronRight"} size={11} /> <span className="grow">Turns and restore points</span>
        </button>
        {showHistory && <History workspace={ws} />}
      </div>
    </div>
  );
}

function CommitLog({ ws, version, onOpen }: { ws: Workspace; version: number; onOpen: (sha: string) => void }) {
  const [open, setOpen] = useState(true);
  const [list, setList] = useState<GitCommit[]>([]);
  const [more, setMore] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    api.log(ws.id).then((l) => { setList(l); setMore(l.length === 50); setErr(null); }).catch((e) => setErr(String(e)));
  }, [ws.id, version, open]);
  const next = () => api.log(ws.id, list.length).then((l) => { setList((x) => [...x, ...l]); setMore(l.length === 50); }).catch((e) => setErr(String(e)));
  return (
    <div className="side-sec">
      <button className="side-sec-head" onClick={() => setOpen(!open)}>
        <Icon name={open ? "chevronDown" : "chevronRight"} size={11} /> <span className="grow">Commit history</span>
      </button>
      {err && <div className="err tiny">{err}</div>}
      {open && list.map((c) => (
        <button key={c.sha} className="log-row" onClick={() => onOpen(c.sha)} title={`${c.short} · ${c.author}\n${c.subject}`}>
          <span className={`log-dot ${c.local ? "local" : ""}`} title={c.local ? "Not on the remote yet" : undefined} />
          <span className="grow ellipsis">{c.subject}</span>
          <span className="muted tiny nowrap">{ago(c.when)}</span>
        </button>
      ))}
      {open && more && <button className="link tiny side-note" onClick={next}>Older</button>}
    </div>
  );
}

/* ───────────────────────── Checks ───────────────────────── */

const CHECK_ICON: Record<Check["state"], { icon: "check" | "alert" | "x" | "dots"; cls: string }> = {
  ok: { icon: "check", cls: "ck-ok" },
  warn: { icon: "alert", cls: "ck-warn" },
  fail: { icon: "x", cls: "ck-fail" },
  none: { icon: "dots", cls: "ck-none" },
};

/** Last test run per workspace, kept while the app is open (survives tab switches). */
const lastTests = new Map<string, TestRun>();

function Checks({ ws }: { ws: Workspace }) {
  const s = useStore();
  const [list, setList] = useState<Check[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [test, setTestState] = useState<TestRun | null>(() => lastTests.get(ws.id) ?? null);
  const setTest = (t: TestRun) => { lastTests.set(ws.id, t); setTestState(t); };
  const [running, setRunning] = useState(false);
  const pulse = workspaceStatus(s.runs.filter((r) => r.workspace_id === ws.id));
  const load = useCallback(() => { api.checks(ws.id).then((x) => { setList(x); setErr(null); }).catch((e) => setErr(String(e))); }, [ws.id]);
  useEffect(() => { load(); }, [load, pulse]);
  const tests = list?.find((c) => c.id === "tests");
  const run = async () => {
    setRunning(true);
    setErr(null);
    try { setTest(await api.runTests(ws.id)); load(); } catch (e) { setErr(String(e)); } finally { setRunning(false); }
  };
  return (
    <div className="checks">
      <div className="side-sec-head static">
        <span className="grow">Checks</span>
        <button className="ibtn" title="Refresh" onClick={load}><Icon name="refresh" size={12} /></button>
      </div>
      {err && <div className="err tiny">{err}</div>}
      {list?.filter((c) => c.id !== "tests").map((c) => {
        const ic = CHECK_ICON[c.state];
        return (
          <div key={c.id} className="ck-row">
            <span className={`ck-ic ${ic.cls}`}><Icon name={ic.icon} size={12} /></span>
            <div className="grow">
              <div>{c.label}</div>
              <div className="muted tiny">{c.detail}</div>
            </div>
          </div>
        );
      })}
      {tests && (() => {
        const state: Check["state"] = running ? "none" : test ? (test.ok ? "ok" : "fail") : "none";
        const ic = CHECK_ICON[state];
        return (
          <div className="ck-row">
            <span className={`ck-ic ${ic.cls}`}>{running ? <span className="spin sm" /> : <Icon name={ic.icon} size={12} />}</span>
            <div className="grow">
              <div>Tests</div>
              <div className="muted tiny mono ellipsis" title={tests.detail}>{tests.detail || "No test command set"}</div>
              {test && !running && (
                <div className="muted tiny">
                  {test.ok ? "Passed" : test.timed_out ? "Timed out" : `Failed (exit code ${test.exit_code ?? "?"})`} · {(test.duration_ms / 1000).toFixed(1)}s
                </div>
              )}
            </div>
            {tests.detail
              ? <button className="btn sm" disabled={running} onClick={run}><Icon name="play" size={12} /> {running ? "Running…" : "Run"}</button>
              : <button className="btn sm" onClick={() => s.setDialog({ kind: "projectSettings", projectId: ws.project_id })}>Add…</button>}
          </div>
        );
      })()}
      {test && <pre className="test-out">{test.output || "(no output)"}</pre>}
    </div>
  );
}
