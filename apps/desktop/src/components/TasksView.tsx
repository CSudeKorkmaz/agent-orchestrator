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
        <h1>Görevler</h1>
        <div className="row">
          <div className="seg">
            <button className={view === "list" ? "on" : ""} onClick={() => setV("list")} title="Liste"><Icon name="list" size={13} /> Liste</button>
            <button className={view === "board" ? "on" : ""} onClick={() => setV("board")} title="Pano"><Icon name="board" size={13} /> Pano</button>
          </div>
          <div className="seg">
            <button className={!mine ? "on" : ""} onClick={() => setMine(false)}>Herkes</button>
            <button className={mine ? "on" : ""} onClick={() => setMine(true)}>Benim</button>
          </div>
        </div>
      </div>

      <div className="kpis">
        <Kpi label="Onay bekleyen" value={s.stats?.awaiting_approval ?? 0} tone={s.stats?.awaiting_approval ? "warn" : undefined} icon="shield" />
        <Kpi label="Çalışan ajan" value={s.stats?.active_runs ?? 0} icon="zap" />
        <Kpi label="Bugün tamamlanan" value={doneToday} icon="check" />
        <Kpi label="Bugünkü token" value={`${fmtTokens(s.stats?.tokens_in_today ?? 0)} / ${fmtTokens(s.stats?.tokens_out_today ?? 0)}`} hint="giriş / çıkış" icon="cpu" />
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
                <span className="muted tiny">{r.entries.length} model · {r.winner ? "kazanan seçildi" : done ? "karşılaştırmaya hazır" : "çalışıyor"}</span>
              </button>
            );
          })}
        </div>
      )}

      {view === "board" && runs.length > 0 && (
        <div className="board">
          <Column title="Sizi bekliyor" tone="warn" runs={waiting} empty="Onay bekleyen yok" />
          <Column title="Çalışıyor" runs={active} empty="Şu an çalışan ajan yok" />
          <Column title="Tamamlandı" runs={finished.filter((r) => r.status === "completed")} empty="—" />
          <Column title="Hata / durduruldu" tone="bad" runs={finished.filter((r) => r.status !== "completed")} empty="—" />
        </div>
      )}

      {view === "list" && waiting.length > 0 && (
        <Section title="Sizi bekleyenler" hint="Bu ajanlar devam etmek için onayınızı bekliyor">
          {waiting.map((r) => <RunRow key={r.id} r={r} highlight />)}
        </Section>
      )}
      {view === "list" && active.length > 0 && <Section title="Çalışanlar">{active.map((r) => <RunRow key={r.id} r={r} />)}</Section>}
      {view === "list" && finished.length > 0 && <Section title="Son bitenler">{finished.map((r) => <RunRow key={r.id} r={r} />)}</Section>}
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
            {r.pending_approvals > 0 && <div className="bcard-warn"><Icon name="shield" size={11} /> {r.pending_approvals} onay bekliyor</div>}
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
    { done: hasProject, title: "Bir proje ekleyin", text: admin ? "Yönetim → Projeler'den git deposunun adresini girin." : "Yöneticiniz bir proje eklemeli.", action: admin ? () => s.open({ kind: "admin" }) : undefined },
    { done: hasWorkspace, title: "Workspace açın", text: "Kenar çubuğunda projenin yanındaki + ile. Her workspace kendi branch'inde ayrı bir kopyadır." },
    { done: false, title: "Ajana görev verin", text: "Workspace'e tıklayın, ne yapılacağını yazın. Riskli adımlarda onayınız istenir." },
  ];
  return (
    <div className="onboard">
      <h2>Başlarken</h2>
      {steps.map((st, i) => (
        <div key={i} className={`ob-step ${st.done ? "done" : ""}`} onClick={st.action}>
          <span className="ob-num">{st.done ? <Icon name="check" size={13} /> : i + 1}</span>
          <div><div className="ob-title">{st.title}</div><div className="muted">{st.text}</div></div>
        </div>
      ))}
    </div>
  );
}
