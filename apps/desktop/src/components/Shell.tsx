import { useEffect, useRef, useState } from "react";
import { stepZoom } from "../state/settings";
import { closeCurrentTab, fmtTokens, runTitle, tabKey, useStore } from "../state/store";
import type { Tab } from "../state/store";
import AdminView from "./AdminView";
import ChatView from "./ChatView";
import CommandPalette from "./CommandPalette";
import Dialogs from "./Dialogs";
import DiffView from "./DiffView";
import RaceView from "./RaceView";
import { Icon } from "./icons";
import NewTask from "./NewTask";
import RightPanel from "./RightPanel";
import Sidebar from "./Sidebar";
import StatusDot from "./StatusDot";
import TasksView from "./TasksView";
import ActivityView, { AutomationsView } from "./ActivityView";
import Rail from "./Rail";
import SettingsDialog from "./SettingsDialog";
import Notifier from "./Notifier";
import WorkspaceView from "./WorkspaceView";
import { workspaceStatus } from "./Sidebar";

export default function Shell({ onLogout }: { onLogout: () => void }) {
  const s = useStore();
  const [palette, setPalette] = useState(false);
  const live = useRef(s);
  live.current = s;

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      const inTerm = !!(e.target as HTMLElement | null)?.closest?.(".xterm");
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setPalette((p) => !p); }
      if (mod && !e.shiftKey && !inTerm && e.key.toLowerCase() === "p") { e.preventDefault(); setPalette(true); }
      // In a terminal Ctrl+W deletes a word; Ctrl+Shift+W closes there too.
      if (mod && e.key.toLowerCase() === "w" && (!inTerm || e.shiftKey)) { e.preventDefault(); closeCurrentTab(live.current); }
      if (mod && (e.key === "+" || e.key === "=")) { e.preventDefault(); stepZoom(1); }
      if (mod && !inTerm && e.key === "-") { e.preventDefault(); stepZoom(-1); }
      if (mod && !e.shiftKey && e.key === "0") { e.preventDefault(); stepZoom(0); }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "n") { e.preventDefault(); s.setDialog({ kind: "newTask" }); }
      if ((e.ctrlKey || e.metaKey) && e.key === ",") { e.preventDefault(); s.setSettingsOpen(true); }
      if (s.local && (e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === "b" && !(e.target as HTMLElement | null)?.closest?.(".xterm")) { e.preventDefault(); s.setDialog({ kind: "newBot" }); }
    };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeTab = s.tabs.find((t) => tabKey(t) === s.active);
  // The full-screen review and race comparison need the width; the panel stays off there.
  const wide = activeTab?.kind === "diff" || activeTab?.kind === "race" || activeTab?.kind === "workspace" || (activeTab?.kind === "run" && s.chatSplit);
  const showRight = s.rightPanel && !!s.currentWorkspace && !wide;

  return (
    <div className="shell">
      <div className="shell-main">
        <Rail onSearch={() => setPalette(true)} />
        {s.view === "activity" && <div className="center-col"><div className="content"><ActivityView /></div></div>}
        {s.view === "tasks" && <div className="center-col"><div className="content"><TasksView /></div></div>}
        {s.view === "automations" && <div className="center-col"><div className="content"><AutomationsView /></div></div>}
        {s.view === "workspaces" && <>
        <Sidebar onSearch={() => setPalette(true)} onLogout={onLogout} />
        <div className="center-col">
          <div className="tabbar">
            {s.tabs.map((t) => <TabButton key={tabKey(t)} t={t} />)}
            <span className="grow" />
            {s.currentWorkspace && activeTab?.kind !== "workspace" && (
              <button className={`ibtn ${s.rightPanel ? "on" : ""}`} title="Show/hide the right panel" onClick={() => s.setRightPanel(!s.rightPanel)}>
                <Icon name="panel" size={15} />
              </button>
            )}
          </div>
          <div className="content">
            {!activeTab && <div className="empty">Select a bot or workspace on the left; press {s.local && <><kbd>Ctrl B</kbd> for a new bot, </>}<kbd>Ctrl N</kbd> for a new task or <kbd>Ctrl K</kbd> to search.</div>}
            {activeTab?.kind === "workspace" && <WorkspaceView key={activeTab.workspaceId} workspaceId={activeTab.workspaceId} />}
            {activeTab?.kind === "tasks" && <TasksView />}
            {activeTab?.kind === "admin" && <AdminView />}
            {activeTab?.kind === "new" && <NewTask key={activeTab.workspaceId} workspaceId={activeTab.workspaceId} />}
            {activeTab?.kind === "run" && <ChatView key={activeTab.runId} runId={activeTab.runId} />}
            {activeTab?.kind === "diff" && <DiffView key={activeTab.workspaceId} workspaceId={activeTab.workspaceId} />}
            {activeTab?.kind === "race" && <RaceView key={activeTab.raceId} raceId={activeTab.raceId} />}
          </div>
        </div>
        {showRight && <RightPanel key={s.currentWorkspace!.id} workspace={s.currentWorkspace!} />}
        </>}
      </div>
      <StatusBar />
      {palette && <CommandPalette onClose={() => setPalette(false)} />}
      <Dialogs />
      <SettingsDialog />
      <Notifier />
    </div>
  );
}

function TabButton({ t }: { t: Tab }) {
  const s = useStore();
  const k = tabKey(t);
  let label = "";
  let lead: React.ReactNode = null;
  if (t.kind === "tasks") { label = "Tasks"; lead = <Icon name="tasks" size={13} />; }
  if (t.kind === "workspace") {
    const w = s.workspaceById(t.workspaceId);
    label = w?.name ?? "Workspace";
    lead = <StatusDot status={workspaceStatus(s.runs.filter((r) => r.workspace_id === t.workspaceId))} size={8} />;
  }
  if (t.kind === "admin") { label = "Administration"; lead = <Icon name="settings" size={13} />; }
  if (t.kind === "new") { label = `New task · ${s.workspaceById(t.workspaceId)?.name ?? ""}`; lead = <Icon name="plus" size={13} />; }
  if (t.kind === "diff") { label = `Changes · ${s.workspaceById(t.workspaceId)?.name ?? ""}`; lead = <Icon name="diff" size={13} />; }
  if (t.kind === "race") {
    const r = s.races.find((x) => x.id === t.raceId);
    label = `Race · ${r ? runTitle(r.prompt) : ""}`;
    lead = <Icon name="race" size={13} />;
  }
  if (t.kind === "run") {
    const r = s.runs.find((x) => x.id === t.runId);
    label = r ? runTitle(r.prompt) : "Task";
    lead = r ? <StatusDot status={r.status} size={8} /> : null;
  }
  return (
    <div className={`tab ${s.active === k ? "on" : ""}`} onClick={() => s.open(t)} title={label}>
      {lead}
      <span className="ellipsis">{label}</span>
      <button className="tab-x" onClick={(e) => { e.stopPropagation(); s.close(k); }}><Icon name="x" size={12} /></button>
    </div>
  );
}

function StatusBar() {
  const s = useStore();
  return (
    <footer className="statusbar">
      <span className={`sb-conn ${s.online ? "ok" : "bad"}`}><span className="dotc" /> {s.local ? (s.online ? "Local" : "The local engine is not responding") : s.online ? "Connected to the server" : "Cannot reach the server"}</span>
      <span><Icon name="zap" size={12} /> {s.stats?.active_runs ?? 0} agents running</span>
      {!!s.stats?.awaiting_approval && (
        <button className="sb-warn" onClick={() => s.open({ kind: "tasks" })}><Icon name="shield" size={12} /> {s.stats.awaiting_approval} waiting for approval</button>
      )}
      <span className="grow" />
      {s.currentWorkspace && <span className="mono"><Icon name="branch" size={12} /> {s.currentWorkspace.branch}</span>}
      {(s.stats?.by_model_today ?? []).slice(0, 3).map((m) => {
        const info = s.models.find((x) => x.id === m.model);
        return (
          <span key={m.model} className="sb-model" title={`${info?.display_name ?? m.model}: ${m.calls} calls today, ${m.input_tokens} input / ${m.output_tokens} output tokens`}>
            <Icon name={info?.external ? "globe" : "lock"} size={11} /> {info?.display_name.split(" (")[0] ?? m.model} {fmtTokens(m.input_tokens + m.output_tokens)}
          </span>
        );
      })}
      <span title="All models today: input / output tokens">Σ {fmtTokens(s.stats?.tokens_in_today ?? 0)} ↑ {fmtTokens(s.stats?.tokens_out_today ?? 0)} ↓</span>
    </footer>
  );
}
