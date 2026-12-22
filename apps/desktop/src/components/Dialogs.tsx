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
        <div className="modal-head"><h2>Yeni görev</h2></div>
        <p className="muted">Önce bir depo eklenmeli.</p>
        {s.user.is_admin && <button className="btn primary" onClick={() => s.setDialog({ kind: "addRepo" })}><Icon name="plus" size={13} /> Depo ekle</button>}
      </div>
    );
  }

  return (
    <div className="modal wide">
      <div className="modal-head">
        <h2>Yeni görev</h2>
        <span className="muted tiny">Ayrı bir workspace (kendi branch'i) açılır ve ajan orada çalışır.</span>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>

      <div className="grid2">
        <label>Proje
          <select value={pid} onChange={(e) => setPid(e.target.value)}>
            {s.projects.filter((p) => !s.botProjectIds.has(p.id) || p.id === pid).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <label>Hangi branch'ten
          <input value={base} onChange={(e) => setBase(e.target.value)} />
        </label>
      </div>

      <div className="seg">
        <button className={tab === "write" ? "on" : ""} onClick={() => setTab("write")}><Icon name="edit" size={12} /> Görevi yaz</button>
        <button className={tab === "issues" ? "on" : ""} onClick={() => setTab("issues")}><Icon name="list" size={12} /> Issue'dan seç</button>
      </div>

      {tab === "issues" && project && <IssuePicker projectId={project.id} onPick={chooseIssue} />}

      {tab === "write" && (
        <>
          {issue && (
            <div className="issue-pill">
              <span className="chip">{SOURCE_TR[issue.source]} {issue.key}</span>
              <span className="grow ellipsis">{issue.title}</span>
              <button className="link tiny" onClick={() => { setIssue(null); setPrompt(""); }}>Kaldır</button>
            </div>
          )}
          <label>Ajana talimat
            <textarea rows={7} autoFocus value={prompt} onChange={(e) => setPrompt(e.target.value)}
              placeholder="Ne yapılmasını istiyorsunuz? Örn: Giriş sayfasında yanlış şifrede hata mesajı görünmüyor, düzelt."
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit(); }} />
          </label>
          <div className="grid2">
            <label>Görev / workspace adı
              <input value={name} onChange={(e) => { setName(e.target.value); setNameTouched(true); }} placeholder="fix-login-bug" />
            </label>
            <div className="field">
              <div className="field-label">Ajan modeli {picked.length > 1 && <span className="chip"><Icon name="race" size={11} /> {picked.length} model yarışacak</span>}</div>
              <div className="race-models">
                {models.map((m) => (
                  <label key={m.id} className={`race-model ${picked.includes(m.id) ? "on" : ""}`} title="Ctrl+tık: birden fazla model seçip yarıştırın"
                    onClick={(e) => { e.preventDefault(); toggleModel(m.id, e.ctrlKey || e.metaKey || picked.length > 1); }}>
                    <input type="checkbox" readOnly checked={picked.includes(m.id)} />
                    <Icon name={m.external ? "globe" : "lock"} size={12} /> {m.display_name}
                  </label>
                ))}
              </div>
              <div className="muted tiny">Birden fazla seçerseniz (Ctrl+tık) aynı görev her modele ayrı workspace'te verilir ve sonuçları karşılaştırırsınız.</div>
            </div>
          </div>
          {models.length === 0 && <div className="err">Bu proje için kullanılabilir model yok.</div>}
          {err && <div className="err">{err}</div>}
          <div className="row">
            <span className="muted tiny grow">Ctrl+Enter ile başlat</span>
            <button className="btn ghost" onClick={() => s.setDialog(null)}>Vazgeç</button>
            <button className="btn primary" disabled={busy || !prompt.trim() || picked.length === 0} onClick={submit}>
              {busy ? <><span className="spin sm" /> Hazırlanıyor…</> : picked.length > 1 ? <><Icon name="race" size={13} /> Yarıştır</> : <><Icon name="play" size={13} /> Başlat</>}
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
        <div className="search-in grow"><Icon name="search" size={13} /><input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Issue ara…" /></div>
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
        {list && !list.note && issues.length === 0 && <div className="muted pad">Açık issue yok.</div>}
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
        <h2>Depo ekle</h2>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="note-box">
        <Icon name="alert" size={13} />
        <span>
          Ajanlar sunucuda çalışır; bilgisayarınızdaki bir klasörü doğrudan göremez. Yerel projenizi önce şirketin git sunucusuna
          (GitLab/GitHub/Gitea) gönderin ve adresini girin. Sunucuda zaten duran bir depo için sunucudaki yolu da yazabilirsiniz.
        </span>
      </div>
      <NewProject done={() => s.setDialog(null)} />
    </div>
  );
}
