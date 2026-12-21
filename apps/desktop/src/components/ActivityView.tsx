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
      <h1 className="page-title">Etkinlik</h1>
      <section className="act-sec">
        <h3><Icon name="alert" size={13} /> Sizi bekleyenler <span className="badge">{needsYou.length}</span></h3>
        {needsYou.length === 0 ? <div className="muted tiny">Şu an sizden bir şey bekleyen ajan yok.</div> : needsYou.map((r) => <Row key={r.id} r={r} />)}
      </section>
      <section className="act-sec">
        <h3><Icon name="zap" size={13} /> Çalışanlar <span className="badge">{working.length}</span></h3>
        {working.length === 0 ? <div className="muted tiny">Çalışan ajan yok.</div> : working.map((r) => <Row key={r.id} r={r} />)}
      </section>
      <section className="act-sec">
        <h3><Icon name="history" size={13} /> Son biten</h3>
        {recent.length === 0 ? <div className="muted tiny">Henüz görev yok.</div> : recent.map((r) => <Row key={r.id} r={r} />)}
      </section>
    </div>
  );
}

export function AutomationsView() {
  return (
    <div className="page">
      <h1 className="page-title">Otomasyonlar</h1>
      <div className="card soon-card">
        <Icon name="clock" size={22} />
        <div>
          <b>Bu sürümde yok</b>
          <p className="muted">Otomasyonlar, bir ajanı belirli bir zamanda ya da bir olayda (yeni issue, PR yorumu, webhook) kendi workspace'inde başlatacak; sonuç Etkinlik'te görünecek. Şimdilik görevleri elle başlatın: <kbd>Ctrl N</kbd>.</p>
        </div>
      </div>
    </div>
  );
}
