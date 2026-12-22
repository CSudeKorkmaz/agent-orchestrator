import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Workspace } from "../api/protocol";
import { MODE_LABEL } from "../state/settings";
import type { AgentMode } from "../state/settings";
import { STATUS_TR, useStore } from "../state/store";
import ChatView, { Composer } from "./ChatView";
import { Icon } from "./icons";
import RightPanel from "./RightPanel";
import { workspaceStatus } from "./Sidebar";
import StatusDot from "./StatusDot";
import TerminalView from "./TerminalView";
import AgentBadge from "./AgentBadge";
import WorkspaceSidebar from "./WorkspaceSidebar";
import FileEditor, { dropDraft, moveDrafts, useDirty } from "./FileEditor";
import PlainDiff from "./PlainDiff";
import { useWorkspacePrefs } from "../state/wsprefs";
import { OpenInButton } from "./OpenIn";

const homeDir = (p: string) => p.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~");

/** A terminal tab: one shell, or several side by side / stacked. */
interface ShellTab { id: string; panes: string[]; dir: "row" | "col" }
/** What is open in a workspace; kept so tabs survive switching workspaces and restarts. */
interface Layout {
  tab: string;
  shells: ShellTab[];
  /** "file:<path>", "wdiff:<path>" (working tree), "sdiff:<path>" (staged), "commit:<sha>". */
  docs: string[];
}

function readLayout(wid: string): Layout {
  try {
    const v = JSON.parse(localStorage.getItem(`ade.layout.${wid}`) ?? "null") as Layout | null;
    if (v && Array.isArray(v.shells) && Array.isArray(v.docs) && typeof v.tab === "string") return v;
  } catch { /* default */ }
  return { tab: "agent", shells: [{ id: "shell", panes: ["shell"], dir: "row" }], docs: [] };
}

const shellTitle = (kind: string) => (kind === "shell" ? "Terminal" : `Terminal ${kind.slice(6)}`);
const docPath = (d: string) => d.slice(d.indexOf(":") + 1);

/**
 * One workspace on one screen: tabs for the agent (chat or its own terminal
 * UI), the shell and opened files, with the workspace sidebar on the right
 * (explorer, agents, source control, checks).
 */
export default function WorkspaceView({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const ws = s.workspaceById(workspaceId);
  const prefs = useWorkspacePrefs(workspaceId);
  const [lay, setLay] = useState<Layout>(() => readLayout(workspaceId));
  useEffect(() => { localStorage.setItem(`ade.layout.${workspaceId}`, JSON.stringify(lay)); }, [workspaceId, lay]);
  const { tab, shells, docs } = lay;
  const setTab = (t: string) => setLay((l) => ({ ...l, tab: t }));
  // A shell starts when its tab is first shown, not when the workspace opens.
  const started = useRef(new Set<string>());
  if (tab.startsWith("shell:")) started.current.add(tab.slice(6));
  const [goto, setGoto] = useState<{ path: string; line: number; n: number } | null>(null);
  /** A question about closing something: a running program or unsaved edits. */
  const [ask, setAsk] = useState<{ text: string; yes: string; run: () => void } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const isDirty = useDirty(workspaceId);

  const openDoc = (d: string) => setLay((l) => ({ ...l, tab: d, docs: l.docs.includes(d) ? l.docs : [...l.docs, d] }));
  const openFile = (path: string, line?: number) => {
    openDoc(`file:${path}`);
    if (line) setGoto((g) => ({ path, line, n: (g?.n ?? 0) + 1 }));
  };
  const closeDoc = (d: string, force = false) => {
    if (!force && d.startsWith("file:") && isDirty(docPath(d))) {
      setAsk({ text: `${docPath(d)} has unsaved changes.`, yes: "Close without saving", run: () => { dropDraft(workspaceId, docPath(d)); closeDoc(d, true); } });
      return;
    }
    setLay((l) => {
      const i = l.docs.indexOf(d);
      const next = l.docs.filter((x) => x !== d);
      return { ...l, docs: next, tab: l.tab === d ? next[Math.max(0, i - 1)] ?? "agent" : l.tab };
    });
  };
  /** A file or folder was renamed or deleted in the explorer. */
  const moved = (from: string, to: string | null) => {
    moveDrafts(workspaceId, from, to);
    setLay((l) => {
      const f = (d: string) => {
        const p = docPath(d);
        if (d.startsWith("commit:") || (p !== from && !p.startsWith(`${from}/`))) return d;
        return to === null ? null : `${d.slice(0, d.indexOf(":") + 1)}${to}${p.slice(from.length)}`;
      };
      return { ...l, docs: l.docs.map(f).filter((x): x is string => !!x), tab: f(l.tab) ?? "agent" };
    });
  };
  const freeKind = (l: Layout) => {
    const used = new Set(l.shells.flatMap((x) => [x.id, ...x.panes]));
    if (!used.has("shell")) return "shell";
    for (let i = 2; i < 100; i++) if (!used.has(`shell-${i}`)) return `shell-${i}`;
    return null;
  };
  const strip = useRef<HTMLDivElement>(null);
  useEffect(() => { strip.current?.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [tab, docs.length, shells.length]);
  const newShell = () => setLay((l) => {
    const k = freeKind(l);
    return k ? { ...l, shells: [...l.shells, { id: k, panes: [k], dir: "row" }], tab: `shell:${k}` } : l;
  });
  const split = (id: string, dir: "row" | "col") => setLay((l) => {
    const k = freeKind(l);
    return k ? { ...l, shells: l.shells.map((x) => (x.id === id ? { ...x, dir, panes: [...x.panes, k] } : x)) } : l;
  });
  const closeShell = async (id: string, kinds: string[], force = false) => {
    setErr(null);
    for (const k of kinds) {
      try { await api.closeShell(workspaceId, k, force); } catch (e) {
        if (String(e).includes("program-running")) {
          setAsk({ text: `A program is running in ${shellTitle(k)}; closing the terminal stops it.`, yes: "Stop and close", run: () => closeShell(id, kinds, true) });
        } else setErr(String(e));
        return;
      }
      setLay((l) => {
        const next = l.shells.map((x) => (x.id === id ? { ...x, panes: x.panes.filter((p) => p !== k) } : x)).filter((x) => x.panes.length);
        return { ...l, shells: next, tab: l.tab === `shell:${id}` && !next.some((x) => x.id === id) ? "agent" : l.tab };
      });
    }
  };

  // Ctrl+W closes the open file or terminal first; on the agent tab, the workspace's own tab.
  const closer = useRef<() => boolean>(() => false);
  closer.current = () => {
    if (docs.includes(tab)) { closeDoc(tab); return true; }
    const sh = shells.find((x) => tab === `shell:${x.id}`);
    if (sh) { closeShell(sh.id, sh.panes); return true; }
    return false;
  };
  useEffect(() => {
    const f = (e: Event) => { if (closer.current()) e.preventDefault(); };
    window.addEventListener("ade-close-inner", f);
    return () => window.removeEventListener("ade-close-inner", f);
  }, []);
  // A file picked in the command palette.
  const pending = s.pendingFile;
  useEffect(() => {
    if (pending?.workspaceId !== workspaceId) return;
    openFile(pending.path, pending.line);
    s.setPendingFile(null);
  }, [pending]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!ws) return <div className="empty">Workspace not found.</div>;
  const project = s.projectById(ws.project_id);
  const runs = s.runs.filter((r) => r.workspace_id === ws.id);
  const status = workspaceStatus(runs);
  const installed = s.agents.filter((a) => a.installed);
  const agentInfo = s.agents.find((a) => a.id === prefs.agent);
  const bot = s.bots.find((b) => b.workspace_id === workspaceId);
  const term = s.agentTerms[ws.id];
  const agentStatus = prefs.mode === "terminal" ? (term?.alive ? term.status : "none") : status;

  if (ws.archived) return <RightPanel workspace={ws} embedded />;

  return (
    <div className="wsv">
      <header className="wsv-head">
        <StatusDot status={status} />
        <div className="grow">
          <div className="wsv-title ellipsis" title={bot?.identity}>{bot && <Icon name="bot" size={13} />} {ws.name}</div>
          <div className="muted tiny ellipsis">
            {bot && !bot.project_id ? "standalone bot" : project?.name} · <Icon name="branch" size={10} /> <span className="mono">{ws.branch}</span>
            {status !== "none" && <> · {STATUS_TR[status]}</>}
          </div>
        </div>
        <div className="agent-bar">
          <select className="model-select" value={prefs.agent} onChange={(e) => prefs.update({ agent: e.target.value })} title="This workspace's agent">
            {installed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            {!installed.find((a) => a.id === prefs.agent) && <option value={prefs.agent}>{agentInfo?.name ?? prefs.agent} (not installed)</option>}
          </select>
          <div className="seg">
            {(["chat", "terminal"] as AgentMode[]).map((m) => (
              <button key={m} className={prefs.mode === m ? "on" : ""} onClick={() => prefs.update({ mode: m })}>
                <Icon name={m === "chat" ? "chat" : "terminal"} size={12} /> {MODE_LABEL[m]}
              </button>
            ))}
          </div>
          <label className={`yolo-chip ${prefs.yolo ? "on" : ""}`} title="The agent runs commands and changes files without asking. Applies to turns you start from now on.">
            <input type="checkbox" checked={prefs.yolo} onChange={(e) => prefs.update({ yolo: e.target.checked })} /> YOLO
          </label>
        </div>
        {s.local && <OpenInButton target={{ workspace_id: ws.id }} />}
        <button className="btn ghost sm" title="Full-screen diff view (leave notes on lines and send them to the agent)" onClick={() => s.open({ kind: "diff", workspaceId: ws.id })}>
          <Icon name="diff" size={13} /> Changes
        </button>
        <button className={`ibtn ${s.rightPanel ? "on" : ""}`} title="Show/hide the sidebar (Explorer, Agents, Source Control, Checks)" onClick={() => s.setRightPanel(!s.rightPanel)}>
          <Icon name="panel" size={15} />
        </button>
      </header>
      <div className="wsv-body">
        <div className="wsv-main">
          <div className="wsv-tabs" role="tablist" ref={strip}>
            <button role="tab" className={tab === "agent" ? "on" : ""} onClick={() => setTab("agent")} title="Agent">
              <StatusDot status={agentStatus} size={7} />
              <AgentBadge agent={prefs.agent} title={agentInfo?.name} />
              <span className="muted tiny">{prefs.mode === "terminal" ? "terminal" : "chat"}</span>
            </button>
            {shells.map((x) => {
              const k = `shell:${x.id}`;
              return (
                <button key={k} role="tab" className={`file-tab ${tab === k ? "on" : ""}`} onClick={() => setTab(k)} title={`Shell: ${homeDir(ws.path)}`}
                  onAuxClick={(e) => { if (e.button === 1) closeShell(x.id, x.panes); }}>
                  <Icon name="terminal" size={12} /> {shellTitle(x.id)}{x.panes.length > 1 && <span className="muted tiny">×{x.panes.length}</span>}
                  <span className="tab-x" onClick={(e) => { e.stopPropagation(); closeShell(x.id, x.panes); }} title="Close"><Icon name="x" size={11} /></span>
                </button>
              );
            })}
            <button className="tab-add" title="New terminal" onClick={newShell}><Icon name="plus" size={13} /></button>
            {docs.map((d) => {
              const p = docPath(d), file = d.startsWith("file:"), commit = d.startsWith("commit:");
              return (
                <button key={d} role="tab" className={`file-tab ${tab === d ? "on" : ""}`} onClick={() => setTab(d)} title={p}
                  onAuxClick={(e) => { if (e.button === 1) closeDoc(d); }}>
                  <Icon name={file ? "file" : commit ? "commit" : "diff"} size={12} /> <span className="ellipsis">{commit ? p.slice(0, 8) : p.split("/").pop()}</span>
                  {file && isDirty(p) && <span className="dirty-dot" title="Unsaved" />}
                  <span className="tab-x" onClick={(e) => { e.stopPropagation(); closeDoc(d); }} title="Close"><Icon name="x" size={11} /></span>
                </button>
              );
            })}
          </div>
          {ask && (
            <div className="ask-bar">
              <Icon name="alert" size={13} /> <span className="grow">{ask.text}</span>
              <button className="btn danger sm" onClick={() => { const r = ask.run; setAsk(null); r(); }}>{ask.yes}</button>
              <button className="btn ghost sm" onClick={() => setAsk(null)}>Cancel</button>
            </div>
          )}
          {err && <div className="err">{err}</div>}
          <div className="wsv-panes">
            <section className="pane pane-agent" hidden={tab !== "agent"}>
              {prefs.mode === "terminal"
                ? <AgentTerminalPane ws={ws} agent={prefs.agent} yolo={prefs.yolo} />
                : <AgentChatPane ws={ws} agent={prefs.agent} yolo={prefs.yolo} onTerminal={() => prefs.update({ mode: "terminal" })} />}
            </section>
            {shells.filter((x) => started.current.has(x.id)).map((x) => (
              <section key={x.id} className="pane pane-shell" hidden={tab !== `shell:${x.id}`}>
                <div className="pane-head">
                  <Icon name="terminal" size={12} /> <span className="mono ellipsis" title={ws.path}>{homeDir(ws.path)}</span>
                  <span className="grow" />
                  <button className="link tiny" onClick={() => split(x.id, "row")} title="Second terminal side by side">Split right</button>
                  <button className="link tiny" onClick={() => split(x.id, "col")} title="Second terminal below">Split down</button>
                </div>
                <div className={`shell-split ${x.dir}`}>
                  {x.panes.map((k) => (
                    <TerminalView key={k} workspaceId={ws.id} kind={k} bare onSplit={(d) => split(x.id, d)} onClose={() => closeShell(x.id, [k])} />
                  ))}
                </div>
              </section>
            ))}
            {docs.map((d) => (
              <section key={d} className="pane" hidden={tab !== d}>
                {d.startsWith("file:")
                  ? <FileEditor workspaceId={ws.id} path={docPath(d)} goto={goto?.path === docPath(d) ? goto : undefined} />
                  : <PlainDiff workspaceId={ws.id} onOpenFile={openFile}
                      src={d.startsWith("commit:") ? { kind: "commit", sha: docPath(d) } : { kind: "file", path: docPath(d), staged: d.startsWith("sdiff:") }} />}
              </section>
            ))}
          </div>
        </div>
        {s.rightPanel && (
          <WorkspaceSidebar
            key={ws.id}
            ws={ws}
            onOpenFile={openFile}
            onOpenDoc={openDoc}
            onMoved={moved}
            onShowAgent={(agent, mode) => { prefs.update({ ...(agent ? { agent } : {}), ...(mode ? { mode } : {}) }); setTab("agent"); }}
            onShowShell={() => (shells[0] ? setTab(`shell:${shells[0].id}`) : newShell())}
          />
        )}
      </div>
    </div>
  );
}

function AgentTerminalPane({ ws, agent, yolo }: { ws: Workspace; agent: string; yolo: boolean }) {
  const s = useStore();
  const term = s.agentTerms[ws.id];
  const info = s.agents.find((a) => a.id === agent);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const running = term && term.alive;
  // The app takes agent terminals with it when it closes; the agent can pick its conversation up again.
  const canResume = !!info?.resume && s.runs.some((r) => r.workspace_id === ws.id && r.mode === "terminal" && r.model === `cli:${agent}`);
  const start = async (fresh: boolean, resume = false) => {
    setBusy(true);
    setErr(null);
    try { await api.startAgentTerminal(ws.id, agent, yolo, { fresh, resume, prompt: prompt.trim() || undefined }); setPrompt(""); await s.refresh(); }
    catch (e) { setErr(String(e)); }
    finally { setBusy(false); }
  };
  const runningName = term ? s.agents.find((a) => a.id === term.agent)?.name ?? term.agent : "";

  if (!running) {
    return (
      <>
        <div className="pane-head"><Icon name="bot" size={12} /> {info?.name ?? agent} <span className="muted">· terminal</span></div>
        <div className="agent-start">
          {!info?.installed ? (
            <div className="note-box"><Icon name="alert" size={14} /> {info?.name ?? agent} is not installed on this computer. <code>{info?.install_hint}</code></div>
          ) : (
            <>
              <div className="agent-start-title">Start {info.name} in this workspace</div>
              <div className="muted tiny">The agent runs in its own terminal interface in <span className="mono">{homeDir(ws.path)}</span>. {yolo ? "YOLO is on: it does not ask." : "It asks before running commands."}</div>
              <textarea rows={3} value={prompt} placeholder="First instruction (optional). E.g. Run the tests and fix the broken ones" onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) start(false); }} />
              <div className="row">
                <button className="btn primary" disabled={busy} onClick={() => start(false)}><Icon name="play" size={13} /> {busy ? "Starting…" : canResume ? "New session" : "Start"}</button>
                {canResume && <button className="btn" disabled={busy} onClick={() => start(false, true)} title="Continues the agent's last conversation in this folder"><Icon name="history" size={13} /> Resume where it left off</button>}
                {term && !term.alive && <span className="muted tiny">The previous {runningName} session ended.</span>}
              </div>
            </>
          )}
          {err && <div className="err">{err}</div>}
        </div>
      </>
    );
  }
  return (
    <>
      <div className="pane-head">
        <StatusDot status={term.status} size={8} />
        <b>{runningName}</b>
        <span className="muted ellipsis">· {STATUS_TR[term.status] ?? term.status}{term.yolo ? " · YOLO" : ""}</span>
        <span className="grow" />
        {(term.agent !== agent || term.yolo !== yolo) && (
          <button className="link tiny" disabled={busy} onClick={() => start(true)} title="Restart with the selected agent / setting">
            Start with {info?.name ?? agent}{yolo ? " (YOLO)" : ""}
          </button>
        )}
        <button className="link tiny" disabled={busy} onClick={() => start(true)} title="Close the agent and restart"><Icon name="refresh" size={12} /></button>
        <button className="link tiny" onClick={async () => { await api.stopAgentTerminal(ws.id); s.refresh(); }} title="Close agent"><Icon name="stop" size={12} /></button>
      </div>
      <TerminalView key={term.run_id} workspaceId={ws.id} kind="agent" bare onExit={() => s.refresh()} />
      {err && <div className="err">{err}</div>}
    </>
  );
}

function AgentChatPane({ ws, agent, yolo, onTerminal }: { ws: Workspace; agent: string; yolo: boolean; onTerminal: () => void }) {
  const s = useStore();
  const bot = s.bots.find((b) => b.workspace_id === ws.id);
  const info = s.agents.find((a) => a.id === agent);
  const chats = useMemo(() => s.runs.filter((r) => r.workspace_id === ws.id && r.mode !== "terminal"), [s.runs, ws.id]);
  const [current, setCurrent] = useState<string | null>(() => chats[0]?.id ?? null);
  const [fresh, setFresh] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!current && !fresh && chats[0]) setCurrent(chats[0].id);
  }, [chats, current, fresh]);
  const run = chats.find((r) => r.id === current);

  const head = (
    <div className="pane-head">
      {run ? <StatusDot status={run.status} size={8} /> : <Icon name="bot" size={12} />}
      <b>{run ? (s.agents.find((a) => `cli:${a.id}` === run.model)?.name ?? run.model) : info?.name ?? agent}</b>
      {run && <span className="muted">· {STATUS_TR[run.status]}</span>}
      <span className="grow" />
      {chats.length > 1 && (
        <select className="mini-select" value={current ?? ""} onChange={(e) => { setCurrent(e.target.value); setFresh(false); }}>
          {chats.map((r) => <option key={r.id} value={r.id}>{r.prompt.split("\n")[0].slice(0, 40)}</option>)}
        </select>
      )}
      {run && <button className="link tiny" onClick={() => { setCurrent(null); setFresh(true); }}><Icon name="plus" size={11} /> New chat</button>}
    </div>
  );

  if (run) {
    return <>{head}<ChatView key={run.id} runId={run.id} embedded /></>;
  }
  if (!info?.installed) {
    return <>{head}<div className="agent-start"><div className="note-box"><Icon name="alert" size={14} /> {info?.name ?? agent} is not installed on this computer. <code>{info?.install_hint}</code></div></div></>;
  }
  if (!info.chat) {
    return (
      <>{head}
        <div className="agent-start">
          <div className="note-box"><Icon name="alert" size={14} /> {info.name} works only in terminal mode because it has no structured output.</div>
          <button className="btn primary" onClick={onTerminal}><Icon name="terminal" size={13} /> Switch to terminal mode</button>
        </div>
      </>
    );
  }
  return (
    <>
      {head}
      <div className="agent-start grow-col">
        <div className="agent-start-title">{bot ? `What would you like to do with ${bot.name}?` : `What would you like to do with ${info.name}?`}</div>
        {bot?.identity && <div className="muted tiny">{bot.identity}</div>}
        <div className="muted tiny">The agent works in <span className="mono">{homeDir(ws.path)}</span>; a restore point is taken before and after every turn. {yolo ? "YOLO is on: it does not ask." : "Commands that need permission are rejected; file edits are allowed. Use terminal mode for the full approval flow."}</div>
        {err && <div className="err">{err}</div>}
      </div>
      <Composer
        autoFocus
        workspaceId={ws.id}
        model={`cli:${agent}`}
        placeholder={`Give ${info.name} an instruction… (Enter to send, @ for files)`}
        onSend={async (text) => {
          setErr(null);
          try {
            const r = await api.createRun(ws.id, text, `cli:${agent}`, yolo);
            setFresh(false);
            setCurrent(r.id);
            await s.refresh();
          } catch (e) { setErr(String(e)); }
        }}
      />
    </>
  );
}
