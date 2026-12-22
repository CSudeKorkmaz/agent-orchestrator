import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { Issue, IssueList } from "../api/protocol";
import { useStore } from "../state/store";
import { issueName, issuePrompt, slugify, startTask } from "../state/tasks";
import { getSettings } from "../state/settings";
import { NewProject } from "./AdminView";
import { AddProjectDialog, EditBotDialog, ManageProjectsDialog, NewBotDialog, ProjectSettingsDialog, RenameWorkspaceDialog } from "./BotDialogs";
import { Icon } from "./icons";

export default function Dialogs() {
  const s = useStore();
  const d = s.dialog;
  useEffect(() => {
    if (!d) return;
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") s.setDialog(null); };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [d, s]);
  if (!d) return null;
  return (
    <div className="modal-back" onMouseDown={(e) => { if (e.target === e.currentTarget) s.setDialog(null); }}>
      {d.kind === "newTask" && <NewTaskDialog projectId={d.projectId} />}
      {d.kind === "addRepo" && <AddRepoDialog />}
      {d.kind === "newBot" && <NewBotDialog />}
      {d.kind === "addProject" && <AddProjectDialog key={d.step ?? "start"} step={d.step} then={d.then} />}
      {d.kind === "manageProjects" && <ManageProjectsDialog />}
      {d.kind === "projectSettings" && <ProjectSettingsDialog projectId={d.projectId} />}
      {d.kind === "renameWorkspace" && <RenameWorkspaceDialog workspaceId={d.workspaceId} />}
      {d.kind === "editBot" && <EditBotDialog botId={d.botId} />}
    </div>
  );
}

const SOURCE_TR: Record<string, string> = { github: "GitHub", gitlab: "GitLab", jira: "Jira", linear: "Linear", none: "—" };

function NewTaskDialog({ projectId }: { projectId?: string }) {
  const s = useStore();
  const [pid, setPid] = useState(projectId ?? s.currentProject?.id ?? s.projects[0]?.id ?? "");
  const project = s.projectById(pid);
  const models = s.modelsFor(project);
  const [tab, setTab] = useState<"write" | "issues">("write");
  const [prompt, setPrompt] = useState("");
  const [name, setName] = useState("");
  const [nameTouched, setNameTouched] = useState(false);
  const [base, setBase] = useState(project?.default_branch ?? "main");
  const [picked, setPicked] = useState<string[]>([]);
  const [issue, setIssue] = useState<Issue | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => { setBase(project?.default_branch ?? "main"); setIssue(null); }, [project?.id, project?.default_branch]);
  useEffect(() => {
    const preferred = models.find((m) => m.id === `cli:${getSettings().agent}`) ?? models[0];
    setPicked((p) => (p.length && p.every((m) => models.some((x) => x.id === m)) ? p : preferred ? [preferred.id] : []));
  }, [models]);
  useEffect(() => { if (!nameTouched) setName(issue ? issueName(issue) : slugify(prompt.split("\n")[0])); }, [prompt, issue, nameTouched]);

  const chooseIssue = (i: Issue) => { setIssue(i); setPrompt(issuePrompt(i)); setTab("write"); };
  const toggleModel = (id: string, multi: boolean) =>
    setPicked((p) => (multi ? (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]) : [id]));

  const submit = async () => {
    if (!project || !prompt.trim() || picked.length === 0) return;
    setBusy(true);
    setErr(null);
    try {
      const t = await startTask(s, { projectId: project.id, name, base, prompt: prompt.trim(), models: picked });
      s.setDialog(null);
      s.open(t);
    } catch (e) {
      setErr(String(e));
    } finally {
      setBusy(false);
    }
  };

  if (s.projects.length === 0) {
    return (
      <div className="modal">
        <div className="modal-head"><h2>New task</h2></div>
        <p className="muted">Add a repository first.</p>
        {s.user.is_admin && <button className="btn primary" onClick={() => s.setDialog({ kind: "addRepo" })}><Icon name="plus" size={13} /> Add repository</button>}
      </div>
    );
  }

  return (
    <div className="modal wide">
      <div className="modal-head">
        <h2>New task</h2>
        <span className="muted tiny">A separate workspace (with its own branch) is created and the agent works there.</span>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>

      <div className="grid2">
        <label>Project
          <select value={pid} onChange={(e) => setPid(e.target.value)}>
            {s.projects.filter((p) => !s.botProjectIds.has(p.id) || p.id === pid).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Base branch
          <input value={base} onChange={(e) => setBase(e.target.value)} />
        </label>
      </div>

      <div className="seg">
        <button className={tab === "write" ? "on" : ""} onClick={() => setTab("write")}><Icon name="edit" size={12} /> Write the task</button>
        <button className={tab === "issues" ? "on" : ""} onClick={() => setTab("issues")}><Icon name="list" size={12} /> Pick an issue</button>
      </div>

      {tab === "issues" && project && <IssuePicker projectId={project.id} onPick={chooseIssue} />}

      {tab === "write" && (
        <>
          {issue && (
            <div className="issue-pill">
              <span className="chip">{SOURCE_TR[issue.source]} {issue.key}</span>
              <span className="grow ellipsis">{issue.title}</span>
              <button className="link tiny" onClick={() => { setIssue(null); setPrompt(""); }}>Remove</button>
            </div>
          )}
          <label>Instructions for the agent
            <textarea rows={7} autoFocus value={prompt} onChange={(e) => setPrompt(e.target.value)}
              placeholder="What should be done? E.g. The login page shows no error message for a wrong password, fix it."
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit(); }} />
          </label>
          <div className="grid2">
            <label>Task / workspace name
              <input value={name} onChange={(e) => { setName(e.target.value); setNameTouched(true); }} placeholder="fix-login-bug" />
            </label>
            <div className="field">
              <div className="field-label">Agent model {picked.length > 1 && <span className="chip"><Icon name="race" size={11} /> {picked.length} models will race</span>}</div>
              <div className="race-models">
                {models.map((m) => (
                  <label key={m.id} className={`race-model ${picked.includes(m.id) ? "on" : ""}`} title="Ctrl+click: pick several models and race them"
                    onClick={(e) => { e.preventDefault(); toggleModel(m.id, e.ctrlKey || e.metaKey || picked.length > 1); }}>
                    <input type="checkbox" readOnly checked={picked.includes(m.id)} />
                    <Icon name={m.external ? "globe" : "lock"} size={12} /> {m.display_name}
                  </label>
                ))}
              </div>
              <div className="muted tiny">If you pick more than one (Ctrl+click), each model gets the same task in its own workspace and you compare the results.</div>
            </div>
          </div>
          {models.length === 0 && <div className="err">No models available for this project.</div>}
          {err && <div className="err">{err}</div>}
          <div className="row">
            <span className="muted tiny grow">Ctrl+Enter to start</span>
            <button className="btn ghost" onClick={() => s.setDialog(null)}>Cancel</button>
            <button className="btn primary" disabled={busy || !prompt.trim() || picked.length === 0} onClick={submit}>
              {busy ? <><span className="spin sm" /> Preparing…</> : picked.length > 1 ? <><Icon name="race" size={13} /> Race</> : <><Icon name="play" size={13} /> Start</>}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function IssuePicker({ projectId, onPick }: { projectId: string; onPick: (i: Issue) => void }) {
  const [q, setQ] = useState("");
  const [list, setList] = useState<IssueList | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      setLoading(true);
      api.issues(projectId, q).then((l) => { setList(l); setErr(null); }).catch((e) => setErr(String(e))).finally(() => setLoading(false));
    }, q ? 350 : 0);
    return () => clearTimeout(timer.current);
  }, [projectId, q]);
  const issues = useMemo(() => list?.issues ?? [], [list]);
  return (
    <div className="issue-picker">
      <div className="row">
        <div className="search-in grow"><Icon name="search" size={13} /><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search issues…" /></div>
        {list && list.source !== "none" && <span className="chip">{SOURCE_TR[list.source]}</span>}
        {loading && <span className="spin sm" />}
      </div>
      {err && <div className="err">{err}</div>}
      {list?.note && <div className="note-box"><Icon name="alert" size={13} /> <span>{list.note}</span></div>}
      <div className="issue-list">
        {issues.map((i) => (
          <button key={i.url || i.key} className="issue-row" onClick={() => onPick(i)}>
            <span className="mono muted issue-key">{i.key}</span>
            <div className="grow">
              <div className="ellipsis">{i.title}</div>
              <div className="row tiny muted">
                {i.labels.slice(0, 3).map((l) => <span key={l} className="chip">{l}</span>)}
                {i.assignee && <span>{i.assignee}</span>}
              </div>
            </div>
            <Icon name="chevronRight" size={13} className="muted" />
          </button>
        ))}
        {list && !list.note && issues.length === 0 && <div className="muted pad">No open issues.</div>}
      </div>
    </div>
  );
}

function AddRepoDialog() {
  const s = useStore();
  if (s.local) return <AddProjectDialog />;
  return (
    <div className="modal wide">
      <div className="modal-head">
        <h2>Add repository</h2>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Close (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="note-box">
        <Icon name="alert" size={13} />
        <span>
          Agents run on the server and cannot see folders on your computer directly. Push your local project to your company's git server (GitLab/GitHub/Gitea) first, then enter its address. For a repository already on the server you can also enter its path there.
        </span>
      </div>
      <NewProject done={() => s.setDialog(null)} />
    </div>
  );
}
