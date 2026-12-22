import type { RunListItem } from "../api/protocol";
import { ago, modelName, runTitle, STATUS_TR, useStore } from "../state/store";
import { Icon } from "./icons";
import StatusDot from "./StatusDot";

/** Everything the agents are doing, newest first, with what needs you on top. */
export default function ActivityView() {
  const s = useStore();
  const needsYou = s.runs.filter((r) => r.status === "awaiting_approval" || r.status === "idle");
  const working = s.runs.filter((r) => ["queued", "planning", "executing", "checkpointing"].includes(r.status));
  const recent = s.runs.filter((r) => !needsYou.includes(r) && !working.includes(r)).slice(0, 40);
  const open = (r: RunListItem) => {
    s.setView("workspaces");
    s.open(s.local ? { kind: "workspace", workspaceId: r.workspace_id } : { kind: "run", runId: r.id });
  };
  const Row = ({ r }: { r: RunListItem }) => (
    <button className="act-row" onClick={() => open(r)}>
      <StatusDot status={r.status} />
      <span className="grow">
        <span className="ellipsis act-title">{runTitle(r.prompt)}</span>
        <span className="muted tiny">{r.project_name} · {r.workspace_name} · {modelName(s, r.model)}{r.mode === "terminal" ? " (terminal)" : ""}</span>
      </span>
      <span className={`pill st-${r.status}`}>{STATUS_TR[r.status]}</span>
      <span className="muted tiny nowrap">{ago(r.updated_at)}</span>
    </button>
  );
  return (
    <div className="page">
      <h1 className="page-title">Activity</h1>
      <section className="act-sec">
        <h3><Icon name="alert" size={13} /> Waiting for you <span className="badge">{needsYou.length}</span></h3>
        {needsYou.length === 0 ? <div className="muted tiny">No agents are waiting for you right now.</div> : needsYou.map((r) => <Row key={r.id} r={r} />)}
      </section>
      <section className="act-sec">
        <h3><Icon name="zap" size={13} /> Running <span className="badge">{working.length}</span></h3>
        {working.length === 0 ? <div className="muted tiny">No agents running.</div> : working.map((r) => <Row key={r.id} r={r} />)}
      </section>
      <section className="act-sec">
        <h3><Icon name="history" size={13} /> Recently finished</h3>
        {recent.length === 0 ? <div className="muted tiny">No tasks yet.</div> : recent.map((r) => <Row key={r.id} r={r} />)}
      </section>
    </div>
  );
}

export function AutomationsView() {
  return (
    <div className="page">
      <h1 className="page-title">Automations</h1>
      <div className="card soon-card">
        <Icon name="clock" size={22} />
        <div>
          <b>Not in this version</b>
          <p className="muted">Automations will start an agent in its own workspace at a set time or on an event (new issue, PR comment, webhook); results will appear in Activity. For now, start tasks by hand: <kbd>Ctrl N</kbd>.</p>
        </div>
      </div>
    </div>
  );
}
