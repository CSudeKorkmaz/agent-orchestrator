import { useEffect, useRef, useState } from "react";
import { THEME_LABEL, stepZoom, updateSettings, useSettings } from "../state/settings";
import type { Theme } from "../state/settings";
import { closeCurrentTab, tabKey, useStore } from "../state/store";
import type { View } from "../state/store";
import { Icon } from "./icons";
import type { IconName } from "./icons";

const NAV: { v: View; icon: IconName; label: string }[] = [
  { v: "workspaces", icon: "layers", label: "Workspaces" },
  { v: "activity", icon: "activity", label: "Activity" },
  { v: "tasks", icon: "tasks", label: "Tasks" },
  { v: "automations", icon: "clock", label: "Automations" },
];

/** Leftmost vertical bar: the app menu and the main destinations. */
export default function Rail({ onSearch }: { onSearch: () => void }) {
  const s = useStore();
  const [menu, setMenu] = useState(false);
  const st = useSettings();
  const waiting = s.runs.filter((r) => r.status === "awaiting_approval" || r.status === "idle").length;
  return (
    <nav className="rail">
      <div className="rail-menu-anchor">
        <button className={`rail-btn ${menu ? "on" : ""}`} title="Menu" onClick={() => setMenu(!menu)}><Icon name="dots" size={18} /></button>
        {menu && <AppMenu onClose={() => setMenu(false)} onSearch={onSearch} />}
      </div>
      <div className="rail-sep" />
      {NAV.filter((n) => (n.v !== "activity" || st.railActivity) && (n.v !== "tasks" || st.railTasks) && (n.v !== "automations" || st.railAutomations)).map((n) => (
        <button key={n.v} className={`rail-btn ${s.view === n.v ? "on" : ""}`} title={n.label} onClick={() => s.setView(n.v)}>
          <Icon name={n.icon} size={18} />
          {n.v === "activity" && waiting > 0 && <span className="rail-badge">{waiting}</span>}
        </button>
      ))}
      <span className="grow" />
      <button className="rail-btn" title="Search (Ctrl K)" onClick={onSearch}><Icon name="search" size={17} /></button>
      {!s.local && s.user.is_admin && (
        <button className={`rail-btn ${s.active === "admin" ? "on" : ""}`} title="Administration" onClick={() => { s.setView("workspaces"); s.open({ kind: "admin" }); }}>
          <Icon name="shield" size={17} />
        </button>
      )}
      <button className="rail-btn" title="Settings" onClick={() => s.setSettingsOpen(true)}><Icon name="settings" size={17} /></button>
    </nav>
  );
}

type Item = { label: string; keys?: string; run?: () => void; disabled?: boolean; checked?: boolean } | "sep";

function AppMenu({ onClose, onSearch }: { onClose: () => void; onSearch: () => void }) {
  const s = useStore();
  const st = useSettings();
  const [sub, setSub] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) onClose(); };
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    setTimeout(() => window.addEventListener("mousedown", h));
    window.addEventListener("keydown", k);
    return () => { window.removeEventListener("mousedown", h); window.removeEventListener("keydown", k); };
  }, [onClose]);
  const exec = (cmd: string) => () => { document.execCommand(cmd); };
  const activeTab = s.tabs.find((t) => tabKey(t) === s.active);
  const menus: Record<string, Item[]> = {
    File: [
      ...(s.local ? [{ label: "New bot…", keys: "Ctrl B", run: () => s.setDialog({ kind: "newBot" }) }] : []),
      { label: "New task…", keys: "Ctrl N", run: () => s.setDialog({ kind: "newTask" }) },
      { label: s.local ? "Add project…" : "Add repository…", run: () => s.setDialog(s.local ? { kind: "addProject" } : { kind: "addRepo" }) },
      ...(s.local ? [{ label: "Manage projects…", run: () => s.setDialog({ kind: "manageProjects" }) }] : []),
      "sep",
      { label: "Settings…", keys: "Ctrl ,", run: () => s.setSettingsOpen(true) },
    ],
    Edit: [
      { label: "Undo", keys: "Ctrl Z", run: exec("undo") },
      { label: "Redo", keys: "Ctrl Y", run: exec("redo") },
      "sep",
      { label: "Cut", keys: "Ctrl X", run: exec("cut") },
      { label: "Copy", keys: "Ctrl C", run: exec("copy") },
      { label: "Paste", keys: "Ctrl V", run: () => navigator.clipboard?.readText().then((t) => document.execCommand("insertText", false, t)).catch(() => {}) },
      { label: "Select all", keys: "Ctrl A", run: exec("selectAll") },
    ],
    View: [
      { label: "Command palette", keys: "Ctrl K", run: onSearch },
      { label: "Review panel", checked: s.rightPanel, run: () => s.setRightPanel(!s.rightPanel) },
      "sep",
      ...(["dark", "light", "contrast"] as Theme[]).map((t) => ({ label: `Theme: ${THEME_LABEL[t]}`, checked: st.theme === t, run: () => updateSettings({ theme: t }) })),
      "sep",
      { label: "Zoom in", keys: "Ctrl +", run: () => stepZoom(1) },
      { label: "Zoom out", keys: "Ctrl −", run: () => stepZoom(-1) },
      { label: "Actual size", keys: "Ctrl 0", run: () => stepZoom(0) },
    ],
    Window: [
      ...s.tabs.slice(0, 10).map((t) => ({
        label: tabLabel(s, t),
        checked: tabKey(t) === s.active,
        run: () => { s.setView("workspaces"); s.open(t); },
      })),
      ...(s.tabs.length ? ["sep" as const] : []),
      { label: "Close tab", keys: "Ctrl W", disabled: !activeTab, run: () => closeCurrentTab(s) },
      { label: "Full screen", keys: "F11", run: () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {}) },
    ],
  };
  return (
    <div className="app-menu" ref={ref}>
      {Object.keys(menus).map((m) => (
        <div key={m} className={`am-item ${sub === m ? "on" : ""}`} onMouseEnter={() => setSub(m)} onClick={() => setSub(m)}>
          <span className="grow">{m}</span> <Icon name="chevronRight" size={12} />
          {sub === m && (
            <div className="am-sub">
              {menus[m].map((it, i) => it === "sep" ? <div key={i} className="am-sep" /> : (
                <button key={i} className="am-row" disabled={it.disabled} onClick={(e) => { e.stopPropagation(); onClose(); it.run?.(); }}>
                  <span className="am-check">{it.checked ? <Icon name="check" size={12} /> : null}</span>
                  <span className="grow ellipsis">{it.label}</span>
                  {it.keys && <kbd>{it.keys}</kbd>}
                </button>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}

function tabLabel(s: ReturnType<typeof useStore>, t: Parameters<typeof tabKey>[0]): string {
  switch (t.kind) {
    case "workspace": return s.workspaceById(t.workspaceId)?.name ?? "Workspace";
    case "diff": return `Changes · ${s.workspaceById(t.workspaceId)?.name ?? ""}`;
    case "new": return `New task · ${s.workspaceById(t.workspaceId)?.name ?? ""}`;
    case "run": return s.runs.find((r) => r.id === t.runId)?.prompt.split("\n")[0].slice(0, 40) ?? "Task";
    case "race": return "Race";
    case "tasks": return "Tasks";
    case "admin": return "Administration";
  }
}
