import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useStore } from "../state/store";
import { startTask } from "../state/tasks";
import { Composer } from "./ChatView";
import { Icon } from "./icons";

const SUGGESTIONS = [
  "Run the tests and fix the failing ones",
  "Find and complete the TODOs in the code",
  "Update the README to match the current state of the project",
  "Explore this repository and summarize its architecture",
];

export default function NewTask({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const ws = s.workspaceById(workspaceId);
  const project = ws ? s.projectById(ws.project_id) : undefined;
  const models = s.modelsFor(project);
  const [model, setModel] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [race, setRace] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (!model && models[0]) setModel(models[0].id); }, [models, model]);
  useEffect(() => { if (race && picked.length === 0) setPicked(models.slice(0, 3).map((m) => m.id)); }, [race, picked.length, models]);

  if (!ws || !project) return <div className="empty">Workspace not found.</div>;

  const start = async (prompt: string) => {
    if (race) {
      if (picked.length < 2) { setErr("Pick at least two models to race."); return; }
      setBusy(true);
      setErr(null);
      try {
        const tab = await startTask(s, { projectId: project.id, name: `race-${s.races.length + 1}`, base: ws.base_branch, prompt, models: picked });
        s.close(`new:${ws.id}`);
        s.open(tab);
      } catch (e) {
        setErr(String(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    setErr(null);
    try {
      const r = await api.createRun(ws.id, prompt, model);
      await s.refresh();
      s.close(`new:${ws.id}`);
      s.open({ kind: "run", runId: r.id });
    } catch (e) {
      setErr(String(e));
    }
  };

  return (
    <div className="newtask">
      <div className="nt-inner">
        <div className="nt-ctx">
          <span className="chip"><Icon name="folder" size={12} /> {project.name}</span>
          <span className="chip"><Icon name="branch" size={12} /> {ws.branch}</span>
          {!project.allow_external_llm && <span className="chip"><Icon name="lock" size={12} /> In-house models only</span>}
        </div>
        <h1>What should the agent do?</h1>
        <p className="muted">
          The agent works in the <strong>{ws.name}</strong> workspace (an isolated copy on the server). It keeps going even if you close the app and asks for your approval at risky steps.
        </p>
        <Composer
          autoFocus
          model={race ? undefined : model}
          models={race ? undefined : models}
          onModel={setModel}
          approvalMode={project.approval_mode}
          workspaceId={ws.id}
          disabled={busy}
          placeholder={race ? "Describe the task to race… Each model does the same task in its own workspace." : "Describe the task… (@ to add files, Enter to start)"}
          onSend={start}
          extra={models.length > 1 && (
            <button className={`chip chip-btn ${race ? "on" : ""}`} title="Give the same task to several models in parallel and compare the results" onClick={() => setRace(!race)}>
              <Icon name="race" size={12} /> Race
            </button>
          )}
        />
        {race && (
          <div className="race-pick">
            <div className="muted tiny">A new workspace is created from <strong>{ws.base_branch}</strong> for each selected model; all of them run at the same time.</div>
            <div className="race-models">
              {models.map((m) => (
                <label key={m.id} className={`race-model ${picked.includes(m.id) ? "on" : ""}`}>
                  <input type="checkbox" checked={picked.includes(m.id)}
                    onChange={(e) => setPicked((p) => (e.target.checked ? [...p, m.id] : p.filter((x) => x !== m.id)))} />
                  <Icon name={m.external ? "globe" : "lock"} size={12} /> {m.display_name}
                </label>
              ))}
            </div>
            {busy && <div className="muted tiny"><span className="spin sm" /> Preparing workspaces…</div>}
          </div>
        )}
        {models.length === 0 && <div className="err">No models available for this project. Contact your administrator.</div>}
        {err && <div className="err">{err}</div>}
        <div className="suggest">
          {SUGGESTIONS.map((t) => (
            <button key={t} className="sugg" onClick={() => start(t)} disabled={!model || busy}>
              <Icon name="sparkle" size={13} /> {t}
            </button>
          ))}
        </div>
        <button className="link" onClick={() => s.setDialog({ kind: "newTask", projectId: project.id })}>
          <Icon name="list" size={12} /> Start from an issue (GitHub, GitLab, Jira, Linear)
        </button>
        <p className="muted tiny">
          Tip: if you are not sure which model will do better, turn on <strong>Race</strong>; compare the results side by side and pick the winner.
        </p>
      </div>
    </div>
  );
}
