import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { DirListing, Project } from "../api/protocol";
import { getSettings } from "../state/settings";
import { useStore } from "../state/store";
import { writeWsPrefs } from "../state/wsprefs";
import { Icon } from "./icons";

const homeDir = (p: string) => p.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~");

/** Project chosen in "New bot" survives the trip through "Add project". */
let pendingBot: { name: string; identity: string; agent: string; projectId: string | null } | null = null;

function useOutside(ref: React.RefObject<HTMLElement | null>, close: () => void) {
  useEffect(() => {
    const h = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    setTimeout(() => window.addEventListener("mousedown", h));
    return () => window.removeEventListener("mousedown", h);
  }, [ref, close]);
}

/** Host picker: this computer, or "Manage hosts" (remote hosts are not supported yet). */
function HostSelect() {
  const [open, setOpen] = useState(false);
  const [info, setInfo] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setOpen(false));
  return (
    <div className="pick" ref={ref}>
      <button type="button" className="pick-btn" onClick={() => setOpen(!open)}>
        <Icon name="cpu" size={13} /> <span className="grow">Bu bilgisayar</span> <Icon name="chevronDown" size={12} />
      </button>
      {open && (
        <div className="pick-menu">
          <button type="button" className="pick-row on" onClick={() => setOpen(false)}><Icon name="check" size={12} /> Bu bilgisayar <span className="muted tiny">yerel</span></button>
          <div className="am-sep" />
          <button type="button" className="pick-row" onClick={() => { setOpen(false); setInfo(true); }}><Icon name="settings" size={12} /> Hostları yönet…</button>
        </div>
      )}
      {info && (
        <div className="note-box tiny">
          <Icon name="alert" size={13} />
          <span>Şimdilik yalnızca bu bilgisayar kullanılabilir. SSH ile başka makinede ya da ekip sunucusunda bot çalıştırma sonraki sürümde. <button type="button" className="link" onClick={() => setInfo(false)}>Tamam</button></span>
        </div>
      )}
    </div>
  );
}

export function NewBotDialog() {
  const s = useStore();
  const installed = s.agents.filter((a) => a.installed);
  const saved = pendingBot;
  const [name, setName] = useState(saved?.name ?? "");
  const [identity, setIdentity] = useState(saved?.identity ?? "");
  const [agent, setAgent] = useState(saved?.agent ?? (installed.find((a) => a.id === getSettings().agent)?.id ?? installed[0]?.id ?? ""));
  const [projectId, setProjectId] = useState<string | null>(saved?.projectId ?? null);
  const [menu, setMenu] = useState(false);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useOutside(ref, () => setMenu(false));
  useEffect(() => { pendingBot = null; }, []);
  const projects = s.projects.filter((p) => !s.botProjectIds.has(p.id));
  const shown = projects.filter((p) => p.name.toLowerCase().includes(q.toLowerCase()));
  const linked = projects.find((p) => p.id === projectId);
  const keep = () => { pendingBot = { name, identity, agent, projectId }; };

  const create = async () => {
    if (!name.trim() || !agent) return;
    setBusy(true);
    setErr(null);
    try {
      const b = await api.createBot({ name: name.trim(), identity, agent, host: "local", project_id: projectId });
      writeWsPrefs(b.workspace_id, { agent, mode: getSettings().mode, yolo: getSettings().yolo });
      await s.reloadProjects();
      s.setDialog(null);
      s.setView("workspaces");
      s.open({ kind: "workspace", workspaceId: b.workspace_id });
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };

  return (
    <div className="modal bot-modal">
      <div className="modal-head">
        <h2>Yeni bot</h2>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="bot-top">
        <div className="bot-avatar">{(name.trim()[0] ?? "?").toUpperCase()}</div>
        <label className="grow">Ad
          <input autoFocus value={name} maxLength={60} placeholder="Botunuza bir ad verin" onChange={(e) => setName(e.target.value)} />
        </label>
      </div>
      <label>Kimlik
        <textarea rows={4} value={identity} maxLength={4000} placeholder="Kim olduğu ve ne yaptığı. Örn: PR'ları inceleyen, test eksiklerini bulup düzelten titiz bir kod gözden geçirici." onChange={(e) => setIdentity(e.target.value)} />
      </label>
      <div className="bot-grid">
        <label>Host
          <HostSelect />
        </label>
        <label>Ajan
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {installed.length === 0 && <option value="">Kurulu ajan yok</option>}
            {installed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        </label>
      </div>

      <div className="pick" ref={ref}>
        {linked ? (
          <div className="linked">
            <Icon name="folder" size={13} /> <span className="grow ellipsis"><b>{linked.name}</b> <span className="muted mono tiny">{homeDir(linked.repo_url)}</span></span>
            <button type="button" className="link tiny" onClick={() => setMenu(!menu)}>Değiştir</button>
            <button type="button" className="ibtn soft" title="Projeyi kaldır" onClick={() => setProjectId(null)}><Icon name="x" size={12} /></button>
          </div>
        ) : (
          <button type="button" className="link-project" onClick={() => setMenu(!menu)}>
            <Icon name="plus" size={13} /> Projeye bağla
          </button>
        )}
        {menu && (
          <div className="pick-menu wide">
            {projects.length > 5 && <input className="pick-search" autoFocus placeholder="Proje ara…" value={q} onChange={(e) => setQ(e.target.value)} />}
            <button type="button" className={`pick-row ${projectId === null ? "on" : ""}`} onClick={() => { setProjectId(null); setMenu(false); }}>
              <span className="am-check">{projectId === null && <Icon name="check" size={12} />}</span> Yok (bağımsız)
            </button>
            {shown.map((p) => (
              <button type="button" key={p.id} className={`pick-row ${projectId === p.id ? "on" : ""}`} onClick={() => { setProjectId(p.id); setMenu(false); }}>
                <span className="am-check">{projectId === p.id && <Icon name="check" size={12} />}</span>
                <span className="grow ellipsis">{p.name}</span> <span className="muted mono tiny ellipsis">{homeDir(p.repo_url)}</span>
              </button>
            ))}
            {shown.length === 0 && q && <div className="muted tiny pick-empty">Eşleşen proje yok</div>}
            <div className="am-sep" />
            <button type="button" className="pick-row" onClick={() => { keep(); s.setDialog({ kind: "addProject", then: "newBot" }); }}><Icon name="plus" size={12} /> Proje ekle…</button>
            <button type="button" className="pick-row" onClick={() => { keep(); s.setDialog({ kind: "manageProjects" }); }}><Icon name="settings" size={12} /> Projeleri yönet</button>
          </div>
        )}
      </div>
      <div className="muted tiny">
        {linked
          ? <>Bot bu projenin <span className="mono">bot-…</span> branch'inde kendi worktree'sinde çalışır; ana klasöre dokunmaz.</>
          : <>Bağımsız bot kendi klasöründe çalışır (<span className="mono">~/ade/bots/…</span>). İstediğiniz zaman bir projeye bağlı yeni bot açabilirsiniz.</>}
      </div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn ghost" onClick={() => s.setDialog(null)}>Vazgeç</button>
        <button className="btn primary" disabled={busy || !name.trim() || !agent} onClick={create}>{busy ? "Oluşturuluyor…" : "Oluştur"}</button>
      </div>
    </div>
  );
}

/** Remembers the project just added so New bot can pre-select it. */
function afterAdd(s: ReturnType<typeof useStore>, p: Project, then?: "newBot") {
  if (then === "newBot") {
    pendingBot = { ...(pendingBot ?? { name: "", identity: "", agent: "" }), projectId: p.id };
    s.setDialog({ kind: "newBot" });
  } else {
    s.setDialog(null);
  }
}

export function AddProjectDialog({ step: initial, then }: { step?: "browse" | "clone" | "create"; then?: "newBot" }) {
  const s = useStore();
  const [step, setStep] = useState(initial);
  const back = () => (initial ? (then === "newBot" ? s.setDialog({ kind: "newBot" }) : s.setDialog(null)) : setStep(undefined));
  const done = async (p: Project) => { await s.reloadProjects(); afterAdd(s, p, then); };
  const close = () => (then === "newBot" ? s.setDialog({ kind: "newBot" }) : s.setDialog(null));
  return (
    <div className="modal add-project">
      <div className="modal-head">
        {step && <button className="ibtn" title="Geri" onClick={back}><Icon name="chevronLeft" size={15} /></button>}
        <h2>{step === "browse" ? "Klasör seç" : step === "clone" ? "URL'den klonla" : step === "create" ? "Yeni proje oluştur" : "Proje ekle"}</h2>
        <span className="grow" />
        <button className="ibtn" onClick={close} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>
      {!step && (
        <>
          <label>Host <HostSelect /></label>
          <div className="add-options">
            <button className="add-opt" onClick={() => setStep("browse")}>
              <Icon name="folder" size={18} />
              <span><b>Klasör seç</b><span className="muted tiny">Bilgisayarınızdaki bir git deposu</span></span>
            </button>
            <button className="add-opt" onClick={() => setStep("clone")}>
              <Icon name="globe" size={18} />
              <span><b>URL'den klonla</b><span className="muted tiny">GitHub, GitLab veya başka bir git adresi</span></span>
            </button>
            <button className="add-opt" onClick={() => setStep("create")}>
              <Icon name="plus" size={18} />
              <span><b>Yeni proje oluştur</b><span className="muted tiny">Boş bir git deposu açar</span></span>
            </button>
          </div>
        </>
      )}
      {step === "browse" && <BrowseStep onDone={done} />}
      {step === "clone" && <CloneStep onDone={done} />}
      {step === "create" && <CreateStep onDone={done} />}
    </div>
  );
}

/** Folder browser on this computer; any git folder can be added. */
function BrowseStep({ onDone }: { onDone: (p: Project) => void }) {
  const [list, setList] = useState<DirListing | null>(null);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const go = async (path?: string) => {
    setErr(null);
    try { const l = await api.fsList(path); setList(l); setTyped(homeDir(l.path)); } catch (e) { setErr(String(e)); }
  };
  useEffect(() => { go(); }, []);
  const add = async (path: string) => {
    setBusy(true);
    setErr(null);
    try { onDone(await api.createProject({ name: "", repo_url: path, allow_external_llm: true, approval_mode: "risky" })); }
    catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  return (
    <div className="browse">
      <form className="row" onSubmit={(e) => { e.preventDefault(); go(typed); }}>
        <button type="button" className="ibtn" title="Üst klasör" disabled={!list?.parent} onClick={() => list?.parent && go(list.parent)}><Icon name="chevronLeft" size={14} /></button>
        <button type="button" className="ibtn" title="Ev klasörü" onClick={() => go()}><Icon name="home" size={14} /></button>
        <input className="grow mono" value={typed} onChange={(e) => setTyped(e.target.value)} placeholder="~/projeler" />
      </form>
      <div className="browse-list">
        {list?.entries.length === 0 && <div className="muted tiny pick-empty">Bu klasörde alt klasör yok.</div>}
        {list?.entries.map((e) => (
          <div key={e.path} className="browse-row" onDoubleClick={() => go(e.path)}>
            <Icon name={e.is_git ? "branch" : "folder"} size={13} className={e.is_git ? "" : "muted"} />
            <button className="grow ellipsis browse-name" onClick={() => go(e.path)}>{e.name}</button>
            {e.is_git && <button className="btn sm" disabled={busy} onClick={() => add(e.path)}>Ekle</button>}
          </div>
        ))}
      </div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="muted tiny grow">{list?.is_git ? "Bu klasör bir git deposu." : "Git deposu olan klasörler dal simgesiyle görünür."}</span>
        <button className="btn primary" disabled={busy || !list?.is_git} onClick={() => list && add(list.path)}>{busy ? "Ekleniyor…" : "Bu klasörü ekle"}</button>
      </div>
    </div>
  );
}

function CloneStep({ onDone }: { onDone: (p: Project) => void }) {
  const s = useStore();
  const [url, setUrl] = useState("");
  const [parent, setParent] = useState(homeDir(s.projectsDir));
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const guess = url.trim().replace(/\/+$/, "").split(/[/:]/).pop()?.replace(/\.git$/, "") ?? "";
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try { onDone(await api.cloneProject(url.trim(), parent.trim(), folder.trim() || undefined)); }
    catch (x) { setErr(String(x)); } finally { setBusy(false); }
  };
  return (
    <form className="col" onSubmit={submit}>
      <p className="muted tiny">Git adresini girin ve nereye klonlanacağını seçin. Özel depolar için bilgisayarınızdaki git kimlik bilgileri (SSH anahtarı ya da kayıtlı token) kullanılır.</p>
      <label>Git adresi
        <input autoFocus className="mono" value={url} placeholder="https://github.com/kullanici/depo.git" onChange={(e) => setUrl(e.target.value)} />
      </label>
      <div className="bot-grid">
        <label>Üst klasör
          <input className="mono" value={parent} onChange={(e) => setParent(e.target.value)} />
        </label>
        <label>Klasör adı
          <input className="mono" value={folder} placeholder={guess || "depo"} onChange={(e) => setFolder(e.target.value)} />
        </label>
      </div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn primary" disabled={busy || !url.trim() || !parent.trim()}>{busy ? "Klonlanıyor…" : "Klonla"}</button>
      </div>
    </form>
  );
}

function CreateStep({ onDone }: { onDone: (p: Project) => void }) {
  const s = useStore();
  const [name, setName] = useState("");
  const [parent, setParent] = useState(homeDir(s.projectsDir));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try { onDone(await api.createLocalProject(name.trim(), parent.trim())); }
    catch (x) { setErr(String(x)); } finally { setBusy(false); }
  };
  return (
    <form className="col" onSubmit={submit}>
      <p className="muted tiny">Adını verin; ADE klasörü oluşturur, <span className="mono">git init</span> yapar ve README ile ilk commit'i atar.</p>
      <div className="bot-grid">
        <label>Ad
          <input autoFocus value={name} placeholder="projem" onChange={(e) => setName(e.target.value)} />
        </label>
        <label>Konum
          <input className="mono" value={parent} onChange={(e) => setParent(e.target.value)} />
        </label>
      </div>
      {name.trim() && <div className="muted tiny mono">{parent.replace(/\/$/, "")}/{name.trim().replace(/[^\p{L}\p{N}._-]+/gu, "-")}</div>}
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn primary" disabled={busy || !name.trim() || !parent.trim()}>{busy ? "Oluşturuluyor…" : "Proje oluştur"}</button>
      </div>
    </form>
  );
}

/** Copies text and reports it (clipboard may be unavailable in some webviews). */
export async function copyText(t: string): Promise<boolean> {
  try { await navigator.clipboard.writeText(t); return true; } catch { return false; }
}

export function ProjectSettingsDialog({ projectId, inline }: { projectId: string; inline?: boolean }) {
  const s = useStore();
  const p = s.projectById(projectId);
  const [saved, setSaved] = useState(false);
  const [name, setName] = useState(p?.name ?? "");
  const [branch, setBranch] = useState(p?.default_branch ?? "");
  const [test, setTest] = useState(p?.test_command ?? "");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!p) return null;
  const all = s.workspaces[p.id] ?? [];
  const worktrees = all.filter((w) => w.path !== p.repo_url).length;
  const bots = s.bots.filter((b) => b.project_id === p.id);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.updateProject(p.id, { name: name.trim(), default_branch: branch.trim(), test_command: test.trim() });
      await s.reloadProjects();
      if (inline) { setSaved(true); setTimeout(() => setSaved(false), 1800); } else s.setDialog(null);
    } catch (e) { setErr(String(e)); } finally { setBusy(false); }
  };
  const remove = async () => {
    setErr(null);
    try {
      await api.removeProject(p.id);
      for (const w of all) s.close(`ws:${w.id}`);
      await s.reloadProjects();
      if (!inline) s.setDialog(null);
    } catch (e) { setErr(String(e)); }
  };
  return (
    <div className={inline ? "set-card" : "modal"}>
      {!inline && (
        <div className="modal-head">
          <h2>Proje ayarları</h2>
          <span className="grow" />
          <button className="ibtn" onClick={() => s.setDialog(null)} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
        </div>
      )}
      <div className="muted mono tiny ellipsis" title={p.repo_url}>{homeDir(p.repo_url)}</div>
      <label>Ad <input value={name} onChange={(e) => setName(e.target.value)} /></label>
      <div className="bot-grid">
        <label>Ana branch <input className="mono" value={branch} onChange={(e) => setBranch(e.target.value)} /></label>
        <label>Test komutu <input className="mono" value={test} placeholder="örn. npm test" onChange={(e) => setTest(e.target.value)} /></label>
      </div>
      <div className="muted tiny">Yeni workspace'ler ana branch'ten açılır; birleştirme de ona yapılır.</div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        {saved && <span className="muted tiny">Kaydedildi</span>}
        {!inline && <button className="btn ghost" onClick={() => s.setDialog(null)}>Vazgeç</button>}
        <button className="btn primary" disabled={busy || !name.trim() || !branch.trim()} onClick={save}>{busy ? "Kaydediliyor…" : "Kaydet"}</button>
      </div>
      <div className="danger-zone">
        <div className="grow">
          <b>Projeyi ADE'den kaldır</b>
          <div className="muted tiny">
            Klasör{worktrees ? `, ${worktrees} worktree` : ""} ve branch'ler diskte kalır; ADE yalnızca unutur.
            {bots.length > 0 && <> Önce bu projedeki botları silin: {bots.map((b) => b.name).join(", ")}.</>}
          </div>
        </div>
        {confirm
          ? <button className="btn sm danger" onClick={remove}>Evet, kaldır</button>
          : <button className="btn sm" disabled={bots.length > 0} onClick={() => setConfirm(true)}>Kaldır…</button>}
      </div>
    </div>
  );
}

export function RenameWorkspaceDialog({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const w = s.workspaceById(workspaceId);
  const [name, setName] = useState(w?.name ?? "");
  const [err, setErr] = useState<string | null>(null);
  if (!w) return null;
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setErr(null);
    try { await api.renameWorkspace(w.id, name.trim()); await s.reloadProjects(); s.setDialog(null); } catch (x) { setErr(String(x)); }
  };
  return (
    <form className="modal" onSubmit={save}>
      <div className="modal-head">
        <h2>Workspace ayrıntıları</h2>
        <span className="grow" />
        <button type="button" className="ibtn" onClick={() => s.setDialog(null)} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <label>Ad <input autoFocus value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
      <div className="muted tiny">Branch: <span className="mono">{w.branch}</span> · Klasör: <span className="mono">{homeDir(w.path)}</span></div>
      <div className="muted tiny">Ad yalnızca ADE'de görünür; branch adı değişmez.</div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button type="button" className="btn ghost" onClick={() => s.setDialog(null)}>Vazgeç</button>
        <button className="btn primary" disabled={!name.trim()}>Kaydet</button>
      </div>
    </form>
  );
}

export function EditBotDialog({ botId }: { botId: string }) {
  const s = useStore();
  const b = s.bots.find((x) => x.id === botId);
  const [name, setName] = useState(b?.name ?? "");
  const [identity, setIdentity] = useState(b?.identity ?? "");
  const [agent, setAgent] = useState(b?.agent ?? "");
  const [err, setErr] = useState<string | null>(null);
  if (!b) return null;
  const installed = s.agents.filter((a) => a.installed || a.id === b.agent);
  const project = b.project_id ? s.projectById(b.project_id) : null;
  const save = async () => {
    setErr(null);
    try {
      await api.updateBot(b.id, { name: name.trim(), identity, agent });
      if (agent !== b.agent) {
        writeWsPrefs(b.workspace_id, { agent });
      }
      await s.reloadProjects();
      s.setDialog(null);
    } catch (e) { setErr(String(e)); }
  };
  return (
    <div className="modal bot-modal">
      <div className="modal-head">
        <h2>Botu düzenle</h2>
        <span className="grow" />
        <button className="ibtn" onClick={() => s.setDialog(null)} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="bot-top">
        <div className="bot-avatar">{(name.trim()[0] ?? "?").toUpperCase()}</div>
        <label className="grow">Ad <input autoFocus value={name} maxLength={60} onChange={(e) => setName(e.target.value)} /></label>
      </div>
      <label>Kimlik <textarea rows={4} value={identity} maxLength={4000} onChange={(e) => setIdentity(e.target.value)} /></label>
      <div className="bot-grid">
        <label>Ajan
          <select value={agent} onChange={(e) => setAgent(e.target.value)}>
            {installed.map((a) => <option key={a.id} value={a.id}>{a.name}{a.installed ? "" : " (kurulu değil)"}</option>)}
          </select>
        </label>
        <label>Proje <input disabled value={project ? project.name : "Yok (bağımsız)"} /></label>
      </div>
      <div className="muted tiny">Kimlik değişikliği yeni sohbetlerde geçerli olur. Projeyi değiştirmek için bu projeye bağlı yeni bir bot açın.</div>
      {err && <div className="err">{err}</div>}
      <div className="row">
        <span className="grow" />
        <button className="btn ghost" onClick={() => s.setDialog(null)}>Vazgeç</button>
        <button className="btn primary" disabled={!name.trim() || !agent} onClick={save}>Kaydet</button>
      </div>
    </div>
  );
}

export function ManageProjectsDialog() {
  const s = useStore();
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const projects = s.projects.filter((p) => !s.botProjectIds.has(p.id));
  const back = () => s.setDialog(pendingBot ? { kind: "newBot" } : null);
  return (
    <div className="modal">
      <div className="modal-head">
        <h2>Projeler</h2>
        <span className="grow" />
        <button className="btn sm" onClick={() => s.setDialog({ kind: "addProject", then: pendingBot ? "newBot" : undefined })}><Icon name="plus" size={12} /> Proje ekle</button>
        <button className="ibtn" onClick={back} title="Kapat (Esc)"><Icon name="x" size={15} /></button>
      </div>
      <div className="proj-list">
        {projects.map((p) => {
          const ws = (s.workspaces[p.id] ?? []).length;
          const bots = s.bots.filter((b) => b.project_id === p.id).length;
          return (
            <div key={p.id} className="proj-row">
              <Icon name="folder" size={14} className="muted" />
              <div className="grow">
                <div><b>{p.name}</b> <span className="muted tiny">· {p.default_branch} · {ws} workspace{bots ? ` · ${bots} bot` : ""}</span></div>
                <div className="muted mono tiny ellipsis">{homeDir(p.repo_url)}</div>
              </div>
              <button className="link tiny" onClick={() => s.setDialog({ kind: "projectSettings", projectId: p.id })}>Ayarlar</button>
              {confirm === p.id ? (
                <button className="btn sm danger" onClick={async () => {
                  setErr(null);
                  try { await api.removeProject(p.id); await s.reloadProjects(); setConfirm(null); } catch (e) { setErr(String(e)); }
                }}>Evet, ADE'den kaldır</button>
              ) : (
                <button className="link tiny" onClick={() => setConfirm(p.id)}>Kaldır</button>
              )}
            </div>
          );
        })}
      </div>
      <p className="muted tiny">Kaldırmak projeyi yalnızca ADE'den çıkarır; klasör ve branch'ler diskte kalır.</p>
      {err && <div className="err">{err}</div>}
      <div className="row"><span className="grow" /><button className="btn ghost" onClick={back}>{pendingBot ? "Bota dön" : "Kapat"}</button></div>
    </div>
  );
}
