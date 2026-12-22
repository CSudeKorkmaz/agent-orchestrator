import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { RunEvent } from "../api/protocol";
import { TERMINAL } from "../api/protocol";
import { fmtTokens, modelName, STATUS_TR, useStore } from "../state/store";
import { Icon } from "./icons";
import StatusDot from "./StatusDot";

interface Summary {
  steps: number;
  tokensIn: number;
  tokensOut: number;
  tests: "passed" | "failed" | null;
  answer: string;
  files: number;
  adds: number;
  dels: number;
}

async function summarize(runId: string, workspaceId: string): Promise<Summary> {
  const [evs, diff] = await Promise.all([api.events(runId), api.diff(workspaceId, "branch").catch(() => null)]);
  const calls = new Map<string, string>();
  let steps = 0, tokensIn = 0, tokensOut = 0, answer = "";
  let tests: Summary["tests"] = null;
  for (const e of evs as RunEvent[]) {
    if (e.type === "tool_call") { steps++; calls.set(e.call_id, e.name); }
    if (e.type === "usage") { tokensIn += e.input_tokens; tokensOut += e.output_tokens; }
    if (e.type === "assistant_text") answer = e.text;
    if (e.type === "tool_result" && calls.get(e.call_id) === "run_tests") tests = /exit_code: 0\b/.test(e.output) ? "passed" : "failed";
  }
  const files = diff?.files ?? [];
  return {
    steps, tokensIn, tokensOut, tests, answer: answer.trim(),
    files: files.length, adds: files.reduce((a, f) => a + f.additions, 0), dels: files.reduce((a, f) => a + f.deletions, 0),
  };
}

export default function RaceView({ raceId }: { raceId: string }) {
  const s = useStore();
  const race = s.races.find((r) => r.id === raceId);
  const [sum, setSum] = useState<Record<string, Summary>>({});
  const [confirm, setConfirm] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const runs = race ? race.entries.map((e) => s.runs.find((r) => r.id === e.runId)) : [];
  const sig = runs.map((r) => r?.updated_at).join();

  useEffect(() => {
    if (!race) return;
    // A deleted workspace has nothing left to read; keep the summary taken while it existed.
    const live = race.entries.filter((e) => s.workspaceById(e.workspaceId));
    Promise.all(live.map(async (e) => [e.runId, await summarize(e.runId, e.workspaceId)] as const))
      .then((x) => setSum((old) => ({ ...old, ...Object.fromEntries(x) })))
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [raceId, sig]);

  if (!race) return <div className="empty">Race not found.</div>;
  // A run missing from the list belonged to a workspace that was deleted.
  const allDone = runs.every((r) => !r || TERMINAL.includes(r.status) || r.status === "idle");
  const losers = race.entries.filter((e) => e.runId !== race.winner && s.workspaceById(e.workspaceId));

  const cleanup = async () => {
    setConfirm(false);
    try {
      for (const e of losers) await api.deleteWorkspace(e.workspaceId, true);
      await s.reloadProjects();
      setMsg(`${losers.length} workspace${losers.length === 1 ? "" : "s"} deleted; the winning workspace is kept.`);
    } catch (x) {
      setMsg(String(x));
    }
  };

  return (
    <div className="page race">
      <div className="page-head">
        <div>
          <h1><Icon name="race" size={18} /> Race</h1>
          <div className="muted race-prompt">{race.prompt}</div>
        </div>
        {!allDone && <span className="muted tiny"><span className="spin sm" /> Agents are working…</span>}
      </div>

      <div className="race-grid" style={{ gridTemplateColumns: `repeat(${race.entries.length}, minmax(220px, 1fr))` }}>
        {race.entries.map((e, i) => {
          const r = runs[i];
          const m = s.models.find((x) => x.id === e.model);
          const x = sum[e.runId];
          const secs = r ? Math.max(1, Math.round((+new Date(r.updated_at) - +new Date(r.created_at)) / 1000)) : 0;
          const winner = race.winner === e.runId;
          const gone = !s.workspaceById(e.workspaceId);
          return (
            <div key={e.runId} className={`race-card ${winner ? "winner" : ""}`}>
              <div className="rc-head">
                <Icon name={m?.external ? "globe" : "lock"} size={13} className="muted" />
                <strong className="grow ellipsis">{modelName(s, e.model)}</strong>
                {winner && <span className="chip win-chip"><Icon name="trophy" size={12} /> Winner</span>}
              </div>
              {r && <span className={`pill st-${r.status}`}><StatusDot status={r.status} size={8} /> {STATUS_TR[r.status]}</span>}
              <div className="rc-stats">
                <div><span className="muted tiny">Duration</span><b>{secs ? `${secs}s` : "—"}</b></div>
                <div><span className="muted tiny">Steps</span><b>{x?.steps ?? "—"}</b></div>
                <div><span className="muted tiny">Tokens</span><b>{x ? fmtTokens(x.tokensIn + x.tokensOut) : "—"}</b></div>
                <div><span className="muted tiny">Tests</span><b className={x?.tests === "passed" ? "add" : x?.tests === "failed" ? "del" : ""}>
                  {x?.tests === "passed" ? "Passed" : x?.tests === "failed" ? "Failed" : "—"}</b></div>
                <div><span className="muted tiny">Changes</span><b>{x ? <>{x.files} file{x.files === 1 ? "" : "s"} <span className="add">+{x.adds}</span> <span className="del">−{x.dels}</span></> : "—"}</b></div>
              </div>
              {x?.answer && <div className="rc-answer">{x.answer}</div>}
              <div className="rc-actions">
                <button className="btn ghost sm" onClick={() => s.open({ kind: "run", runId: e.runId })}><Icon name="comment" size={12} /> Chat</button>
                <button className="btn ghost sm" disabled={gone} onClick={() => s.open({ kind: "diff", workspaceId: e.workspaceId })}><Icon name="diff" size={12} /> Changes</button>
                {allDone && !winner && !gone && (
                  <button className="btn sm" onClick={() => s.setRaces((rs) => rs.map((y) => (y.id === race.id ? { ...y, winner: e.runId } : y)))}>
                    <Icon name="trophy" size={12} /> Pick
                  </button>
                )}
              </div>
              {gone && <div className="muted tiny">Workspace deleted.</div>}
            </div>
          );
        })}
      </div>

      {race.winner && losers.length > 0 && (
        <div className="card race-clean">
          <div className="grow">
            <div className="card-title">Clean up the other attempts</div>
            <div className="muted tiny">The {losers.length} losing workspace(s) and their branches are permanently deleted, including uncommitted changes. You can review the winner and commit/push it.</div>
          </div>
          {confirm
            ? <button className="btn danger sm" onClick={cleanup}>Are you sure? Delete</button>
            : <button className="btn ghost danger sm" onClick={() => setConfirm(true)}><Icon name="trash" size={12} /> Delete</button>}
        </div>
      )}
      {msg && <div className="okmsg">{msg}</div>}
    </div>
  );
}
