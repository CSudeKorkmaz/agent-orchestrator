import { useState } from "react";
import type { RunListItem } from "../api/protocol";
import { TERMINAL } from "../api/protocol";
import { ago, fmtTokens, runTitle, STATUS_TR, useStore } from "../state/store";
import { Icon } from "./icons";
import StatusDot from "./StatusDot";

export default function TasksView() {
  const s = useStore();
  const [mine, setMine] = useState(false);
  const [view, setView] = useState<"list" | "board">(() => (localStorage.getItem("ade.tasks.view") as "list" | "board") ?? "list");
  const setV = (v: "list" | "board") => { setView(v); localStorage.setItem("ade.tasks.view", v); };
  const runs = s.runs.filter((r) => !mine || r.created_by === s.user.id);
  const waiting = runs.filter((r) => r.status === "awaiting_approval");
  const active = runs.filter((r) => !TERMINAL.includes(r.status) && r.status !== "awaiting_approval");
  const finished = runs.filter((r) => TERMINAL.includes(r.status)).slice(0, 30);
  const today = new Date().toDateString();
  const doneToday = s.runs.filter((r) => r.status === "completed" && new Date(r.updated_at).toDateString() === today).length;
  const hasWorkspace = Object.values(s.workspaces).some((w) => w.length > 0);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Tasks</h1>
        <div className="row">
          <div className="seg">
            <button className={view === "list" ? "on" : ""} onClick={() => setV("list")} title="List"><Icon name="list" size={13} /> List</button>
            <button className={view === "board" ? "on" : ""} onClick={() => setV("board")} title="Board"><Icon name="board" size={13} /> Board</button>
          </div>
          <div className="seg">
            <button className={!mine ? "on" : ""} onClick={() => setMine(false)}>Everyone</button>
            <button className={mine ? "on" : ""} onClick={() => setMine(true)}>Mine</button>
          </div>
        </div>
      </div>

      <div className="kpis">
        <Kpi label="Waiting for approval" value={s.stats?.awaiting_approval ?? 0} tone={s.stats?.awaiting_approval ? "warn" : undefined} icon="shield" />
        <Kpi label="Running agents" value={s.stats?.active_runs ?? 0} icon="zap" />
        <Kpi label="Completed today" value={doneToday} icon="check" />
        <Kpi label="Tokens today" value={`${fmtTokens(s.stats?.tokens_in_today ?? 0)} / ${fmtTokens(s.stats?.tokens_out_today ?? 0)}`} hint="input / output" icon="cpu" />
      </div>

      {s.runs.length === 0 && <Onboarding hasProject={s.projects.length > 0} hasWorkspace={hasWorkspace} admin={s.user.is_admin} />}

      {s.races.length > 0 && (
        <div className="race-strip">
          {s.races.slice(0, 4).map((r) => {
            const rs = r.entries.map((e) => s.runs.find((x) => x.id === e.runId));
            const done = rs.every((x) => x && TERMINAL.includes(x.status));
            return (
              <button key={r.id} className="race-chip" onClick={() => s.open({ kind: "race", raceId: r.id })}>
                <Icon name={r.winner ? "trophy" : "race"} size={13} />
                <span className="ellipsis">{runTitle(r.prompt)}</span>
                <span className="muted tiny">{r.entries.length} models · {r.winner ? "winner picked" : done ? "ready to compare" : "running"}</span>
              </button>
            );
          })}
        </div>
      )}

      {view === "board" && runs.length > 0 && (
        <div className="board">
          <Column title="Waiting for you" tone="warn" runs={waiting} empty="Nothing waiting for approval" />
          <Column title="Running" runs={active} empty="No agents running right now" />
          <Column title="Completed" runs={finished.filter((r) => r.status === "completed")} empty="—" />
          <Column title="Failed / stopped" tone="bad" runs={finished.filter((r) => r.status !== "completed")} empty="—" />
        </div>
      )}

      {view === "list" && waiting.length > 0 && (
        <Section title="Waiting for you" hint="These agents need your approval to continue">
          {waiting.map((r) => <RunRow key={r.id} r={r} highlight />)}
        </Section>
      )}
      {view === "list" && active.length > 0 && <Section title="Running">{active.map((r) => <RunRow key={r.id} r={r} />)}</Section>}
      {view === "list" && finished.length > 0 && <Section title="Recently finished">{finished.map((r) => <RunRow key={r.id} r={r} />)}</Section>}
    </div>
  );
}

function Column({ title, runs, empty, tone }: { title: string; runs: RunListItem[]; empty: string; tone?: "warn" | "bad" }) {
  const s = useStore();
  return (
    <div className={`bcol ${tone ?? ""}`}>
      <div className="bcol-head"><span>{title}</span><span className="badge">{runs.length}</span></div>
      {runs.length === 0 && <div className="muted tiny pad">{empty}</div>}
      {runs.map((r) => {
        const model = s.models.find((m) => m.id === r.model)?.display_name ?? r.model;
        return (
          <button key={r.id} className="bcard" onClick={() => s.open({ kind: "run", runId: r.id })}>
            <div className="row"><StatusDot status={r.status} size={8} /><span className="grow ellipsis">{runTitle(r.prompt)}</span></div>
            <div className="muted tiny ellipsis">{r.project_name} · {r.workspace_name}</div>
            <div className="row tiny muted"><span className="ellipsis grow">{model}</span><span>{r.created_by_name} · {ago(r.updated_at)}</span></div>
            {r.pending_approvals > 0 && <div className="bcard-warn"><Icon name="shield" size={11} /> {r.pending_approvals} waiting for approval</div>}
          </button>
        );
      })}
    </div>
  );
}

function Kpi({ label, value, hint, tone, icon }: { label: string; value: string | number; hint?: string; tone?: "warn"; icon: "shield" | "zap" | "check" | "cpu" }) {
  return (
    <div className={`kpi ${tone ?? ""}`}>
      <div className="kpi-label"><Icon name={icon} size={13} /> {label}</div>
      <div className="kpi-value">{value}</div>
      {hint && <div className="muted tiny">{hint}</div>}
    </div>
  );
}

function Section({ title, hint, children }: { title: string; hint?: string; children: React.ReactNode }) {
  return (
    <section className="section">
      <div className="section-head"><h2>{title}</h2>{hint && <span className="muted tiny">{hint}</span>}</div>
      <div className="list">{children}</div>
    </section>
  );
}

function RunRow({ r, highlight }: { r: RunListItem; highlight?: boolean }) {
  const s = useStore();
  const model = s.models.find((m) => m.id === r.model)?.display_name ?? r.model;
  return (
    <button className={`run-row ${highlight ? "hl" : ""}`} onClick={() => s.open({ kind: "run", runId: r.id })}>
      <StatusDot status={r.status} />
      <div className="grow">
        <div className="ellipsis">{runTitle(r.prompt)}</div>
        <div className="muted tiny">{r.project_name} · {r.workspace_name} · {r.created_by_name}</div>
      </div>
      <span className="chip">{model}</span>
      <span className={`pill st-${r.status}`}>{STATUS_TR[r.status]}</span>
      <span className="muted tiny when">{ago(r.updated_at)}</span>
      <Icon name="chevronRight" size={14} className="muted" />
    </button>
  );
}

function Onboarding({ hasProject, hasWorkspace, admin }: { hasProject: boolean; hasWorkspace: boolean; admin: boolean }) {
  const s = useStore();
  const steps = [
    { done: hasProject, title: "Add a project", text: admin ? "Enter the git repository address in Administration → Projects." : "Your administrator needs to add a project.", action: admin ? () => s.open({ kind: "admin" }) : undefined },
    { done: hasWorkspace, title: "Create a workspace", text: "Use the + next to the project in the sidebar. Each workspace is a separate copy on its own branch." },
    { done: false, title: "Give the agent a task", text: "Click the workspace and write what should be done. You are asked for approval at risky steps." },
  ];
  return (
    <div className="onboard">
      <h2>Getting started</h2>
      {steps.map((st, i) => (
        <div key={i} className={`ob-step ${st.done ? "done" : ""}`} onClick={st.action}>
          <span className="ob-num">{st.done ? <Icon name="check" size={13} /> : i + 1}</span>
          <div><div className="ob-title">{st.title}</div><div className="muted">{st.text}</div></div>
        </div>
      ))}
    </div>
  );
}
