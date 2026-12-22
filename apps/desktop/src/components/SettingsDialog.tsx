import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { AgentInfo, AgentOverride, Bot, DeleteLoss, EditorInfo } from "../api/protocol";
import { MODE_LABEL, THEME_LABEL, resetSettings, stepZoom, updateSettings, useSettings } from "../state/settings";
import type { AgentMode, Settings, Theme } from "../state/settings";
import { useStore } from "../state/store";
import { LossConfirm } from "./Sidebar";
import AgentBadge from "./AgentBadge";
import { ProjectSettingsDialog } from "./BotDialogs";
import { Icon } from "./icons";
import type { IconName } from "./icons";
import { notifyTest } from "./Notifier";

export type Section =
  | "general" | "agents" | "bots" | "chat"
  | "workspaces" | "terminal" | "git"
  | "appearance" | "notifications" | "shortcuts" | "privacy"
  | `project:${string}`;

export const GROUPS: { title: string; items: { id: Section; label: string; icon: IconName }[] }[] = [
  { title: "", items: [{ id: "general", label: "General", icon: "settings" }] },
  { title: "Agents", items: [
    { id: "agents", label: "Agents", icon: "bot" },
    { id: "bots", label: "Bots", icon: "user" },
    { id: "chat", label: "Chat", icon: "chat" },
  ] },
  { title: "Workspace", items: [
    { id: "workspaces", label: "Workspaces and input", icon: "layers" },
    { id: "terminal", label: "Terminal", icon: "terminal" },
    { id: "git", label: "Git and review", icon: "branch" },
  ] },
  { title: "Application", items: [
    { id: "appearance", label: "Appearance", icon: "sun" },
    { id: "notifications", label: "Notifications", icon: "zap" },
    { id: "shortcuts", label: "Keyboard shortcuts", icon: "key" },
    { id: "privacy", label: "Privacy and security", icon: "shield" },
  ] },
];

export const LOCAL_ONLY: Section[] = ["agents", "bots", "workspaces", "git", "privacy"];

/** Full-window settings, grouped like an IDE's preferences. */
export default function SettingsDialog() {
  const s = useStore();
  const sec = s.settingsPage as Section;
  const setSec = (x: Section) => s.openSettings(x);
  const [q, setQ] = useState("");
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !s.dialog) s.setSettingsOpen(false); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [s]);
  if (!s.settingsOpen) return null;
  const projects = s.projects.filter((p) => !s.botProjectIds.has(p.id));
  const match = (l: string) => !q.trim() || l.toLowerCase().includes(q.trim().toLowerCase());
  const groups = GROUPS
    .map((g) => ({ ...g, items: g.items.filter((i) => (s.local || !LOCAL_ONLY.includes(i.id)) && match(i.label)) }))
    .filter((g) => g.items.length > 0);
  const shownProjects = s.local ? projects.filter((p) => match(p.name)) : [];
  const project = sec.startsWith("project:") ? s.projectById(sec.slice(8)) : null;

  return (
    <div className="settings-page">
      <nav className="set-nav">
        <div className="set-nav-head">
          <button className="ibtn" onClick={() => s.setSettingsOpen(false)} title="Back (Esc)"><Icon name="chevronLeft" size={15} /></button>
          <b>Settings</b>
        </div>
        <div className="set-search"><Icon name="search" size={13} /><input placeholder="Search sections" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {groups.map((g) => (
          <div key={g.title || "top"} className="set-group">
            {g.title && <div className="set-group-title">{g.title}</div>}
            {g.items.map((i) => (
              <button key={i.id} className={`set-item ${sec === i.id ? "on" : ""}`} onClick={() => setSec(i.id)}>
                <Icon name={i.icon} size={14} /> {i.label}
              </button>
            ))}
          </div>
        ))}
        {shownProjects.length > 0 && (
          <div className="set-group">
            <div className="set-group-title">Projects</div>
            {shownProjects.map((p) => (
              <button key={p.id} className={`set-item ${sec === `project:${p.id}` ? "on" : ""}`} onClick={() => setSec(`project:${p.id}`)}>
                <Icon name={p.name === "Home" ? "home" : "folder"} size={14} /> <span className="ellipsis">{p.name}</span>
              </button>
            ))}
          </div>
        )}
      </nav>
      <main className="set-main">
        <div className="set-inner">
          {sec === "general" && <General />}
          {sec === "agents" && <Agents />}
          {sec === "bots" && <Bots />}
          {sec === "chat" && <Chat />}
          {sec === "workspaces" && <Workspaces />}
          {sec === "terminal" && <TerminalSec />}
          {sec === "git" && <Git />}
          {sec === "appearance" && <Appearance />}
          {sec === "notifications" && <Notifications />}
          {sec === "shortcuts" && <Shortcuts />}
          {sec === "privacy" && <Privacy />}
          {project && (
            <>
              <h1>{project.name}</h1>
              <p className="muted">The project's name, main branch and test command. The test command runs from the Checks tab.</p>
              <ProjectSettingsDialog key={project.id} projectId={project.id} inline />
              <ProjectLocal projectId={project.id} />
            </>
          )}
        </div>
      </main>
    </div>
  );
}

/* ───────── building blocks ───────── */

function Row({ title, desc, children }: { title: string; desc?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="set-row">
      <div className="grow">
        <div className="set-row-title">{title}</div>
        {desc && <div className="muted tiny">{desc}</div>}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  );
}

type BoolKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return <button className={`switch ${on ? "on" : ""}`} role="switch" aria-checked={on} onClick={() => onChange(!on)}><i /></button>;
}

function Toggle({ k }: { k: BoolKey }) {
  const st = useSettings();
  return <Switch on={st[k]} onChange={(v) => updateSettings({ [k]: v } as Partial<Settings>)} />;
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => <button key={o.v} className={value === o.v ? "on" : ""} onClick={() => onChange(o.v)}>{o.label}</button>)}
    </div>
  );
}

function Card({ title, children }: { title?: string; children: React.ReactNode }) {
  return <section className="set-card">{title && <h3>{title}</h3>}{children}</section>;
}

export function useEditors() {
  const [eds, setEds] = useState<EditorInfo[] | null>(null);
  useEffect(() => { api.editors().then(setEds).catch(() => setEds([])); }, []);
  return eds;
}

/* ───────── sections ───────── */

function General() {
  const s = useStore();
  const st = useSettings();
  const eds = useEditors();
  return (
    <>
      <h1>General</h1>
      <Card>
        <Row title="Agent pane" desc="How the agent looks in new workspaces. Can also be changed per workspace.">
          <Seg<AgentMode> value={st.mode} options={(["chat", "terminal"] as AgentMode[]).map((m) => ({ v: m, label: MODE_LABEL[m] }))} onChange={(mode) => updateSettings({ mode })} />
        </Row>
        <Row title="Ask before deleting" desc="Ask for confirmation when deleting workspaces and bots."><Toggle k="confirmDelete" /></Row>
      </Card>
      {s.local && (
        <Card title="Open in">
          <Row title="Default editor" desc="“Open in editor” in the workspace header and menu uses this application.">
            <select value={st.editor} onChange={(e) => updateSettings({ editor: e.target.value })}>
              <option value="">Ask every time</option>
              {(eds ?? []).filter((e) => e.installed).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
          </Row>
          {eds && (
            <div className="muted tiny set-note">
              Found on this computer: {eds.filter((e) => e.installed).map((e) => e.name).join(", ") || "none"}.
          {eds.some((e) => !e.installed) && <> Also supported: {eds.filter((e) => !e.installed).map((e) => e.name).join(", ")}.</>}
            </div>
          )}
        </Card>
      )}
      {s.local && (
        <Card title="Folders">
          <Row title="Projects folder" desc="New projects and clones go here by default."><span className="mono tiny">{s.projectsDir}</span></Row>
          <Row title="Worktree folder" desc="Worktrees created by ADE: <project>/<branch>."><span className="mono tiny">{s.projectsDir.replace(/projects\/?$/, "worktrees")}</span></Row>
        </Card>
      )}
    </>
  );
}

function Agents() {
  const s = useStore();
  const st = useSettings();
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const scan = (refresh: boolean) => { api.agents(refresh).then((a) => { setAgents(a); s.reloadAgents(); }).catch(() => setAgents([])); };
  useEffect(() => { scan(false); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const installed = (agents ?? []).filter((a) => a.installed);
  const missing = (agents ?? []).filter((a) => !a.installed);
  return (
    <>
      <h1>Agents</h1>
      <p className="muted">Agent CLIs on this computer. Choose the default; customize the command, extra arguments and environment variables.</p>
      <Card>
        <Row title="YOLO by default" desc="In new workspaces the agent runs commands and changes files without asking."><Toggle k="yolo" /></Row>
      </Card>
      <div className="row set-sub">
        <b>{agents ? `${installed.length} agent${installed.length === 1 ? "" : "s"} installed` : "Looking for agents…"}</b>
        <span className="grow" />
        <button className="btn sm" onClick={() => { setAgents(null); scan(true); }}><Icon name="refresh" size={12} /> Scan again</button>
      </div>
      {installed.map((a) => (
        <AgentCard key={a.id} a={a} isDefault={st.agent === a.id} open={open === a.id} toggle={() => setOpen(open === a.id ? null : a.id)} onSaved={() => scan(true)} />
      ))}
      {missing.length > 0 && (
        <Card title="Not installed">
          {missing.map((a) => (
            <div key={a.id}>
              <div className="set-row">
                <AgentBadge agent={a.id} title={a.name} />
                <div className="grow">{a.name}</div>
                <code className="tiny">{a.install_hint}</code>
                <button className="link tiny" onClick={() => setOpen(open === a.id ? null : a.id)} title="If it is installed elsewhere, set the command">Customize</button>
              </div>
              {open === a.id && <AgentCard a={a} isDefault={false} open toggle={() => setOpen(null)} onSaved={() => scan(true)} bare />}
            </div>
          ))}
        </Card>
      )}
    </>
  );
}

function AgentCard({ a, isDefault, open, toggle, onSaved, bare }: { a: AgentInfo; isDefault: boolean; open: boolean; toggle: () => void; onSaved: () => void; bare?: boolean }) {
  const [cmd, setCmd] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  useEffect(() => {
    if (!open || loaded) return;
    api.agentSettings(a.id).then((x) => {
      setCmd(x.command);
      setArgs(x.args.map((v) => (/\s/.test(v) ? JSON.stringify(v) : v)).join(" "));
      setEnv(Object.entries(x.env).map(([k, v]) => `${k}=${v}`).join("\n"));
      setLoaded(true);
    }).catch((e) => setMsg({ ok: false, t: String(e) }));
  }, [open, loaded, a.id]);
  const save = async (reset = false) => {
    setMsg(null);
    try {
      const next: AgentOverride = reset ? { command: "", args: [], env: {} } : {
        command: cmd.trim(),
        args: splitArgs(args),
        env: Object.fromEntries(env.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf("="); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1)]; })),
      };
      await api.setAgentSettings(a.id, next);
      if (reset) { setCmd(""); setArgs(""); setEnv(""); }
      setMsg({ ok: true, t: reset ? "Reset to default" : "Saved; applies to newly started sessions." });
      onSaved();
    } catch (e) { setMsg({ ok: false, t: String(e) }); }
  };
  const body = open && (
    <div className="agent-cfg">
      <label>Command
        <input className="mono" placeholder={`Empty: find automatically${a.path ? ` (${a.path})` : ""}`} value={cmd} onChange={(e) => setCmd(e.target.value)} />
      </label>
      <label>Extra arguments <span className="muted tiny">added before ADE's own arguments</span>
        <input className="mono" placeholder="e.g. --model sonnet" value={args} onChange={(e) => setArgs(e.target.value)} />
      </label>
      <label>Environment variables <span className="muted tiny">one NAME=value per line</span>
        <textarea className="mono" rows={3} placeholder="EXAMPLE_VARIABLE=value" value={env} onChange={(e) => setEnv(e.target.value)} />
      </label>
      <div className="row">
        {msg && <span className={msg.ok ? "muted tiny" : "err tiny"}>{msg.t}</span>}
        <span className="grow" />
        <button className="btn ghost sm" onClick={() => save(true)}>Reset</button>
        <button className="btn primary sm" onClick={() => save(false)}>Save</button>
      </div>
    </div>
  );
  if (bare) return <>{body}</>;
  return (
    <section className="set-card agent-card">
      <div className="set-row">
        <AgentBadge agent={a.id} title={a.name} />
        <div className="grow">
          <div className="set-row-title">{a.name} {isDefault && <span className="ws-badge">default</span>}</div>
          <div className="muted tiny mono ellipsis" title={a.path ?? ""}>{a.version ?? ""}{a.path ? ` · ${a.path}` : ""}</div>
          <div className="muted tiny">{a.chat ? "Chat and terminal" : "Terminal only"}{a.yolo ? " · supports YOLO" : ""}</div>
        </div>
        {!isDefault && <button className="btn sm" onClick={() => updateSettings({ agent: a.id })}>Make default</button>}
        <button className="btn ghost sm" onClick={toggle}>{open ? "Close" : "Customize"}</button>
      </div>
      {body}
    </section>
  );
}

/** Splits a command line into arguments, honoring "quoted strings". */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3]);
  return out;
}

function Bots() {
  const s = useStore();
  const st = useSettings();
  const [confirm, setConfirm] = useState<{ id: string; loss: DeleteLoss } | null>(null);
  const remove = async (id: string, discard: boolean) => {
    setErr(null);
    try { await api.deleteBot(id, discard); setConfirm(null); await s.reloadProjects(); } catch (e) { setErr(String(e)); }
  };
  const askRemove = async (b: Bot) => {
    setErr(null);
    try {
      const loss = b.project_id ? await api.deleteLoss(b.workspace_id) : { uncommitted: 0, commits: 0 };
      if (!st.confirmDelete && loss.uncommitted + loss.commits === 0) return remove(b.id, false);
      setConfirm({ id: b.id, loss });
    } catch (e) { setErr(String(e)); }
  };
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <h1>Bots</h1>
      <p className="muted">Agents with an identity that work in their own workspace.</p>
      <div className="row set-sub">
        <b>{s.bots.length} bot{s.bots.length === 1 ? "" : "s"}</b>
        <span className="grow" />
        <button className="btn sm primary" onClick={() => { s.setSettingsOpen(false); s.setDialog({ kind: "newBot" }); }}><Icon name="plus" size={12} /> New bot</button>
      </div>
      {err && <div className="err">{err}</div>}
      {s.bots.map((b) => {
        const p = b.project_id ? s.projectById(b.project_id) : null;
        return (
          <section key={b.id} className="set-card">
            <div className="set-row">
              <div className="bot-avatar sm">{b.name[0]?.toUpperCase()}</div>
              <div className="grow">
                <div className="set-row-title">{b.name} <AgentBadge agent={b.agent} /></div>
                <div className="muted tiny">{p ? `Linked to ${p.name}` : "Standalone"}</div>
                {b.identity && <div className="muted tiny ellipsis" title={b.identity}>{b.identity}</div>}
              </div>
              <button className="btn sm" onClick={() => { s.setSettingsOpen(false); s.open({ kind: "workspace", workspaceId: b.workspace_id }); }}>Open</button>
              <button className="btn sm" onClick={() => s.setDialog({ kind: "editBot", botId: b.id })}>Edit</button>
              {confirm?.id !== b.id && <button className="btn sm" onClick={() => askRemove(b)}>Delete…</button>}
            </div>
            {confirm?.id === b.id && <LossConfirm loss={confirm.loss} keeps={!b.project_id} onYes={() => remove(b.id, true)} onNo={() => setConfirm(null)} />}
          </section>
        );
      })}
      {s.bots.length === 0 && <div className="empty sm">No bots yet.</div>}
    </>
  );
}

function Chat() {
  const st = useSettings();
  return (
    <>
      <h1>Chat</h1>
      <Card>
        <Row title="Sending messages" desc={st.sendKey === "enter" ? "Enter sends, Shift+Enter adds a new line." : "Ctrl+Enter sends, Enter adds a new line."}>
          <Seg value={st.sendKey} options={[{ v: "enter", label: "Enter" }, { v: "mod", label: "Ctrl+Enter" }]} onChange={(sendKey) => updateSettings({ sendKey })} />
        </Row>
      </Card>
    </>
  );
}

function Workspaces() {
  const s = useStore();
  const st = useSettings();
  const [prefix, setPrefix] = useState(st.branchPrefix);
  const example = `${prefix.trim() ? `${prefix.trim().replace(/\/+$/, "")}/` : ""}new-feature`;
  return (
    <>
      <h1>Workspaces and input</h1>
      <Card>
        <Row title="Branch prefix" desc={<>Added to the start of new worktree branch names. Example: <span className="mono">{example}</span></>}>
          <input className="mono" style={{ width: 150 }} placeholder="e.g. feature" value={prefix}
            onChange={(e) => setPrefix(e.target.value)} onBlur={() => updateSettings({ branchPrefix: prefix.trim() })} />
        </Row>
        <Row title="Show worktrees created elsewhere" desc="Git worktrees created from the terminal or another tool are listed too; deleted ones disappear from the list.">
          <Switch on={st.scanExternal} onChange={(v) => { updateSettings({ scanExternal: v }); s.reloadProjects(); }} />
        </Row>
        <Row title="Show the sidebar when a project opens" desc="The Explorer, Agents, Source Control and Checks panel."><Toggle k="autoSidebar" /></Row>
      </Card>
    </>
  );
}

function TerminalSec() {
  const st = useSettings();
  const fonts = ["JetBrains Mono, Menlo, Consolas, monospace", "Fira Code, monospace", "Cascadia Code, monospace", "Source Code Pro, monospace", "Ubuntu Mono, monospace", "monospace"];
  return (
    <>
      <h1>Terminal</h1>
      <Card title="Text">
        <Row title="Font size" desc="Applied to open terminals immediately.">
          <div className="row"><input type="range" min={9} max={22} value={st.termFontSize} onChange={(e) => updateSettings({ termFontSize: Number(e.target.value) })} /> <span className="mono tiny">{st.termFontSize} px</span></div>
        </Row>
        <Row title="Font">
          <select value={fonts.includes(st.termFontFamily) ? st.termFontFamily : "custom"} onChange={(e) => e.target.value !== "custom" && updateSettings({ termFontFamily: e.target.value })}>
            {fonts.map((f) => <option key={f} value={f}>{f.split(",")[0]}</option>)}
            {!fonts.includes(st.termFontFamily) && <option value="custom">{st.termFontFamily}</option>}
          </select>
        </Row>
        <Row title="Line height">
          <div className="row"><input type="range" min={1} max={1.6} step={0.05} value={st.termLineHeight} onChange={(e) => updateSettings({ termLineHeight: Number(e.target.value) })} /> <span className="mono tiny">{st.termLineHeight.toFixed(2)}</span></div>
        </Row>
      </Card>
      <Card title="Cursor">
        <Row title="Shape">
          <Seg value={st.termCursor} options={[{ v: "block", label: "Block" }, { v: "bar", label: "Bar" }, { v: "underline", label: "Underline" }]} onChange={(termCursor) => updateSettings({ termCursor })} />
        </Row>
        <Row title="Blink"><Toggle k="termBlink" /></Row>
      </Card>
      <Card title="History">
        <Row title="Scrollback" desc="Number of lines kept in the terminal.">
          <select value={st.termScrollback} onChange={(e) => updateSettings({ termScrollback: Number(e.target.value) })}>
            {[1000, 5000, 10000, 25000, 50000].map((n) => <option key={n} value={n}>{n.toLocaleString("en")}</option>)}
          </select>
        </Row>
      </Card>
      <div className="term-preview" style={{ fontFamily: st.termFontFamily, fontSize: st.termFontSize, lineHeight: st.termLineHeight }}>
        <span className="tp-g">sude@ade</span>:<span className="tp-b">~/project</span>$ git status<br />On branch main<br />nothing to commit, working tree clean<br />
        <span className="tp-g">sude@ade</span>:<span className="tp-b">~/project</span>$ <span className={`tp-cur ${st.termCursor}`}>&nbsp;</span>
      </div>
    </>
  );
}

function Git() {
  return (
    <>
      <h1>Git and review</h1>
      <Card>
        <Row title="Show files ignored by Git" desc="Files and folders matching .gitignore (node_modules, target…) are dimmed in the Explorer; when off they are hidden.">
          <Toggle k="showIgnored" />
        </Row>
        <Row title="Show diffs side by side" desc="When off, old and new lines are shown one above the other."><Toggle k="diffSplit" /></Row>
      </Card>
      <p className="muted tiny">The branch prefix is under “Workspaces and input”; the main branch and test command of each project are under “Projects”.</p>
    </>
  );
}

function Appearance() {
  const st = useSettings();
  const themes: Theme[] = ["dark", "light", "contrast"];
  return (
    <>
      <h1>Appearance</h1>
      <Card>
        <Row title="Theme">
          <Seg value={st.theme} options={themes.map((t) => ({ v: t, label: THEME_LABEL[t] }))} onChange={(theme) => updateSettings({ theme })} />
        </Row>
        <Row title="Interface scale" desc="Makes the whole app larger or smaller.">
          <div className="row">
            <button className="btn ghost sm" onClick={() => stepZoom(-1)}>−</button>
            <span className="mono tiny" style={{ width: 42, textAlign: "center" }}>{st.uiZoom}%</span>
            <button className="btn ghost sm" onClick={() => stepZoom(1)}>+</button>
            {st.uiZoom !== 100 && <button className="link tiny" onClick={() => stepZoom(0)}>Reset</button>}
          </div>
        </Row>
      </Card>
      <Card title="Left rail">
        <Row title="Activity"><Toggle k="railActivity" /></Row>
        <Row title="Tasks"><Toggle k="railTasks" /></Row>
        <Row title="Automations"><Toggle k="railAutomations" /></Row>
      </Card>
    </>
  );
}

function Notifications() {
  const st = useSettings();
  const [perm, setPerm] = useState<string>(typeof Notification !== "undefined" ? Notification.permission : "unsupported");
  return (
    <>
      <h1>Notifications</h1>
      <Card>
        <Row title="When an agent finishes" desc="When a turn completes or fails."><Toggle k="notifyDone" /></Row>
        <Row title="When an agent is waiting for approval" desc="When permission is requested for a command or a file change."><Toggle k="notifyApproval" /></Row>
        <Row title="Play sound"><Toggle k="notifySound" /></Row>
        <Row title="Also notify for the workspace I am viewing" desc="When off, only workspaces in the background send notifications."><Toggle k="notifyVisible" /></Row>
      </Card>
      <Card title="System notifications">
        <Row title="Permission" desc={perm === "granted" ? "Desktop notifications are on." : perm === "denied" ? "System notifications were denied; in-app notifications are shown." : perm === "unsupported" ? "This window does not support system notifications; in-app notifications are shown." : "If allowed, you are also notified while the app is in the background."}>
          <div className="row">
            {perm === "default" && <button className="btn sm" onClick={async () => setPerm(await Notification.requestPermission())}>Allow</button>}
            <button className="btn sm" onClick={() => notifyTest(st)}>Test notification</button>
          </div>
        </Row>
      </Card>
    </>
  );
}

const SHORTCUTS: [string, string][] = [
  ["Ctrl K / Ctrl P", "Command palette: files, workspaces, bots, settings"],
  ["Ctrl S", "Save the open file"],
  ["Ctrl W", "Close the open file or terminal, otherwise the tab (Ctrl Shift W in the terminal)"],
  ["Ctrl + / Ctrl − / Ctrl 0", "Enlarge / shrink / reset the interface"],
  ["Ctrl Shift F", "Search in the terminal"],
  ["F7 / Shift F7", "Next / previous change in diffs"],
  ["Ctrl B", "New bot (when not in the terminal)"],
  ["Ctrl N", "New task"],
  ["Ctrl ,", "Settings"],
  ["Enter / Ctrl Enter", "Send message (depends on the Chat setting)"],
  ["Shift Enter", "New line in a message"],
  ["@", "Add a file to the message"],
  ["Esc", "Close the window / settings"],
  ["Middle click", "Close the file tab"],
];

function Shortcuts() {
  return (
    <>
      <h1>Keyboard shortcuts</h1>
      <p className="muted">On macOS, use ⌘ instead of Ctrl.</p>
      <Card>
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} className="set-row"><div className="grow">{d}</div><span className="kbd-list">{k.split(/ \/ (?=Ctrl|Shift)/).map((x) => <kbd key={x}>{x}</kbd>)}</span></div>
        ))}
      </Card>
    </>
  );
}

function Privacy() {
  const s = useStore();
  const [done, setDone] = useState(false);
  return (
    <>
      <h1>Privacy and security</h1>
      <Card>
        <Row title="Usage data" desc="ADE sends no usage or diagnostic data. Your projects, chats and settings stay on this computer.">
          <span className="ws-badge">not sent</span>
        </Row>
        <Row title="Agents' network access" desc="Agent CLIs (Claude Code, Cursor…) connect to their own providers; those connections follow each tool's own settings.">
          <span />
        </Row>
        <Row title="Terminal output" desc="Recent output of shell terminals is kept on this computer in a file only you can read, so it can be shown when the app reopens; it is deleted when you close the terminal.">
          <span />
        </Row>
        <Row title="Audit log" desc="Agent sessions, approvals and project changes are written to the local log.">
          <button className="btn sm" onClick={() => { s.setSettingsOpen(false); s.setView("activity"); }}>Open Activity</button>
        </Row>
      </Card>
      <Card title="Reset">
        <Row title="Reset interface settings" desc="Theme, terminal, notification and other settings return to their defaults. Projects, bots and history are not deleted.">
          {done ? <span className="muted tiny">Reset done</span> : <button className="btn sm" onClick={() => { resetSettings(); setDone(true); }}>Reset</button>}
        </Row>
      </Card>
    </>
  );
}

/** The project's folder on this computer, with quick actions. */
function ProjectLocal({ projectId }: { projectId: string }) {
  const s = useStore();
  const eds = useEditors();
  const st = useSettings();
  const p = s.projectById(projectId);
  const main = useMemo(() => (s.workspaces[projectId] ?? []).find((w) => w.path === p?.repo_url), [s.workspaces, projectId, p]);
  const [err, setErr] = useState<string | null>(null);
  if (!p) return null;
  const ed = eds?.find((e) => e.id === st.editor);
  return (
    <Card title="On this computer">
      <Row title="Folder" desc={<span className="mono">{p.repo_url}</span>}>
        <div className="row">
          <button className="btn sm" onClick={() => api.reveal({ project_id: p.id }).catch((e) => setErr(String(e)))}><Icon name="folder" size={12} /> Open folder</button>
          {ed && <button className="btn sm" onClick={() => api.openIn(ed.id, { project_id: p.id }).catch((e) => setErr(String(e)))}>Open in {ed.name}</button>}
        </div>
      </Row>
      {main && (
        <Row title="Main worktree" desc={<>Branch <span className="mono">{main.branch}</span></>}>
          <button className="btn sm" onClick={() => { s.setSettingsOpen(false); s.open({ kind: "workspace", workspaceId: main.id }); }}>Open</button>
        </Row>
      )}
      {err && <div className="err tiny">{err}</div>}
    </Card>
  );
}
