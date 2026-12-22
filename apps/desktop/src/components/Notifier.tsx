import { useEffect, useRef, useState } from "react";
import type { RunStatus } from "../api/protocol";
import { getSettings } from "../state/settings";
import type { Settings } from "../state/settings";
import { runTitle, useStore } from "../state/store";
import { Icon } from "./icons";

interface Toast { id: number; title: string; body: string; workspaceId?: string; kind: "done" | "fail" | "approval" }

let push: ((t: Omit<Toast, "id">) => void) | null = null;
let nextId = 1;

function beep(kind: Toast["kind"]) {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const notes = kind === "approval" ? [660, 880] : kind === "fail" ? [440, 330] : [523, 784];
    notes.forEach((f, i) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.frequency.value = f;
      o.type = "sine";
      g.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.14);
      g.gain.exponentialRampToValueAtTime(0.12, ctx.currentTime + i * 0.14 + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.14 + 0.13);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + i * 0.14);
      o.stop(ctx.currentTime + i * 0.14 + 0.15);
    });
    setTimeout(() => ctx.close(), 600);
  } catch { /* no audio */ }
}

function deliver(st: Settings, t: Omit<Toast, "id">, onClick?: () => void) {
  if (st.notifySound) beep(t.kind);
  // System notification while the window is in the background; in-app toast otherwise.
  if (typeof Notification !== "undefined" && Notification.permission === "granted" && !document.hasFocus()) {
    try {
      const n = new Notification(t.title, { body: t.body, tag: t.workspaceId });
      n.onclick = () => { window.focus(); onClick?.(); n.close(); };
      return;
    } catch { /* fall back to toast */ }
  }
  push?.(t);
}

export function notifyTest(st: Settings) {
  deliver(st, { title: "ADE notification", body: "Notifications will look like this.", kind: "done" });
}

const ACTIVE: RunStatus[] = ["queued", "planning", "executing", "checkpointing"];

/**
 * Watches agent runs and agent terminals; tells the user when an agent
 * finishes or needs approval. Renders the in-app toasts.
 */
export default function Notifier() {
  const s = useStore();
  const [toasts, setToasts] = useState<Toast[]>([]);
  const prev = useRef<Map<string, RunStatus> | null>(null);

  useEffect(() => {
    push = (t) => {
      const id = nextId++;
      setToasts((x) => [...x.slice(-3), { ...t, id }]);
      setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), 7000);
    };
    return () => { push = null; };
  }, []);

  useEffect(() => {
    const now = new Map<string, RunStatus>();
    const info = new Map<string, { ws: string; title: string; agent: string }>();
    for (const r of s.runs) {
      if (r.mode === "terminal") continue; // followed through its terminal below
      now.set(r.id, r.status);
      info.set(r.id, { ws: r.workspace_id, title: runTitle(r.prompt), agent: r.model.startsWith("cli:") ? r.model.slice(4) : r.model });
    }
    for (const t of Object.values(s.agentTerms)) {
      if (!t.alive) continue;
      now.set(`term:${t.workspace_id}`, t.status);
      info.set(`term:${t.workspace_id}`, { ws: t.workspace_id, title: "Terminal session", agent: t.agent });
    }
    const before = prev.current;
    prev.current = now;
    if (!before) return; // first load: no notifications for old state
    const st = getSettings();
    for (const [id, status] of now) {
      const was = before.get(id);
      if (!was || was === status) continue;
      const i = info.get(id)!;
      const visible = document.hasFocus() && s.view === "workspaces" && !s.settingsOpen && s.currentWorkspace?.id === i.ws;
      if (visible && !st.notifyVisible) continue;
      const ws = s.workspaceById(i.ws);
      const agent = s.agents.find((a) => a.id === i.agent)?.name ?? i.agent;
      const where = ws ? ws.name : "workspace";
      const open = () => s.open({ kind: "workspace", workspaceId: i.ws });
      if (status === "awaiting_approval" && st.notifyApproval) {
        deliver(st, { title: `${agent} is waiting for approval`, body: `${where}: ${i.title}`, workspaceId: i.ws, kind: "approval" }, open);
      } else if (ACTIVE.includes(was) && (status === "completed" || status === "idle") && st.notifyDone) {
        deliver(st, { title: `${agent} finished`, body: `${where}: ${i.title}`, workspaceId: i.ws, kind: "done" }, open);
      } else if (ACTIVE.includes(was) && status === "failed" && st.notifyDone) {
        deliver(st, { title: `${agent} failed`, body: `${where}: ${i.title}`, workspaceId: i.ws, kind: "fail" }, open);
      }
    }
  }, [s.runs, s.agentTerms]); // eslint-disable-line react-hooks/exhaustive-deps

  if (toasts.length === 0) return null;
  return (
    <div className="toasts">
      {toasts.map((t) => (
        <div key={t.id} className={`toast toast-${t.kind}`} onClick={() => { if (t.workspaceId) { s.setSettingsOpen(false); s.open({ kind: "workspace", workspaceId: t.workspaceId }); } setToasts((x) => x.filter((y) => y.id !== t.id)); }}>
          <Icon name={t.kind === "approval" ? "shield" : t.kind === "fail" ? "alert" : "check"} size={15} />
          <div className="grow">
            <div className="toast-title">{t.title}</div>
            <div className="muted tiny ellipsis">{t.body}</div>
          </div>
          <button className="ibtn" onClick={(e) => { e.stopPropagation(); setToasts((x) => x.filter((y) => y.id !== t.id)); }}><Icon name="x" size={12} /></button>
        </div>
      ))}
    </div>
  );
}
