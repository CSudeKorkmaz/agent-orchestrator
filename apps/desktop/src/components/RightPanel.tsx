import { useCallback, useEffect, useState } from "react";
import { api, openExternal, openPreview } from "../api/client";
import type { AiTextResponse, Checkpoint, DiffResponse, MergeResponse, PushResponse, Workspace } from "../api/protocol";
import { TERMINAL } from "../api/protocol";
import { ago, modelName, runTitle, useStore } from "../state/store";
import { Icon } from "./icons";
import TerminalView from "./TerminalView";

type PanelTab = "changes" | "terminal" | "preview" | "history";

export default function RightPanel({ workspace, embedded }: { workspace: Workspace; embedded?: boolean }) {
  const s = useStore();
  const [tab, setTab] = useState<PanelTab>(embedded ? "history" : "changes");
  if (workspace.archived) {
    return (
      <aside className="rpanel">
        <div className="rp-body">
          <div className="empty sm">
            <p><strong>{workspace.name}</strong> arşivde. Klasörü sunucudan kaldırıldı; branch'i (<span className="mono">{workspace.branch}</span>) ve görev geçmişi duruyor.</p>
            <button className="btn primary sm" onClick={async () => { await api.unarchive(workspace.id); await s.reloadProjects(); }}>Geri yükle</button>
          </div>
        </div>
      </aside>
    );
  }
  const T = (k: PanelTab, icon: "diff" | "terminal" | "globe" | "history" | "undo", label: string) => (
    <button className={tab === k ? "on" : ""} onClick={() => setTab(k)} title={label}><Icon name={icon} size={14} /> <span className="rp-label">{label}</span></button>
  );
  return (
    <aside className="rpanel">
      <div className="rp-tabs">
        {T("history", "undo", "Turlar")}
        {T("changes", "diff", "Değişiklikler")}
        {!embedded && T("terminal", "terminal", "Terminal")}
        {T("preview", "globe", "Önizleme")}
      </div>
      <div className="rp-body">
        {tab === "changes" && <Changes workspace={workspace} />}
        {tab === "terminal" && <TerminalView key={workspace.id} workspaceId={workspace.id} />}
        {tab === "preview" && <Preview workspace={workspace} />}
        {tab === "history" && <History workspace={workspace} />}
      </div>
    </aside>
  );
}

function Preview({ workspace }: { workspace: Workspace }) {
  const s = useStore();
  const [ports, setPorts] = useState<number[] | null>(null);
  const [port, setPort] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => { api.ports(workspace.id).then(setPorts).catch((e) => setErr(String(e))); }, [workspace.id]);
  useEffect(() => { load(); const t = setInterval(load, 5000); return () => clearInterval(t); }, [load]);
  const open = async (p: number) => {
    setErr(null);
    s.markPreviewed(workspace.id);
    try { await openPreview(workspace.id, p); } catch (e) { setErr(String(e)); }
  };
  return (
    <div className="changes">
      <p className="muted tiny">
        Workspace'te çalışan web uygulamasını ayrı bir pencerede açar. Pencerenin sağ altındaki <strong>◆ Tasarım modu</strong> ile
        sayfadaki bir öğeye tıklayın: HTML'i ve stilleri ajana yazdığınız mesaja eklenir.
      </p>
      <div className="sub-head">Çalışan sunucular</div>
      {ports === null && <span className="spin sm" />}
      {ports?.length === 0 && (
        <div className="muted tiny">
          Dinleyen port bulunamadı. Terminalde geliştirme sunucusunu başlatın, ör. <code>npm run dev -- --host 127.0.0.1 --port 5173</code>,
          ya da ajana "uygulamayı 5173 portunda başlat" deyin.
        </div>
      )}
      <div className="files">
        {ports?.map((p) => (
          <button key={p} className="file-row" onClick={() => open(p)}>
            <Icon name="globe" size={13} /> <span className="grow mono">127.0.0.1:{p}</span>
            <span className="tiny muted">Aç</span> <Icon name="external" size={12} />
          </button>
        ))}
      </div>
      <form className="row" onSubmit={(e) => { e.preventDefault(); const n = Number(port); if (n) open(n); }}>
        <input className="grow" value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ""))} placeholder="Port, ör. 5173" />
        <button className="btn sm" disabled={!port}>Aç</button>
      </form>
      {s.previewed.includes(workspace.id) && <div className="okmsg">Önizleme açık. Tasarım modunda seçtiğiniz öğeler mesaj kutusunda görünür.</div>}
      {err && <div className="err">{err}</div>}
      <p className="muted tiny">Not: Önizlenen uygulamanın kendi <code>/v1/</code> yolları ADE'ninkilerle çakışır; bu yollar önizlemede çalışmaz.</p>
    </div>
  );
}

/** `branchOnly`: uncommitted files and committing are shown elsewhere. `version` changes when git state did. */
export function Changes({ workspace, branchOnly, version, pushResult }: { workspace: Workspace; branchOnly?: boolean; version?: number; pushResult?: PushResponse | null }) {
  const s = useStore();
  const project = s.projectById(workspace.project_id);
  const [local, setLocal] = useState<DiffResponse | null>(null);
  const [branch, setBranch] = useState<DiffResponse | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState<null | "commit" | "push" | "ai" | "pr" | "merge" | "archive">(null);
  const [merged, setMerged] = useState<MergeResponse | null>(null);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [ownPush, setPushed] = useState<PushResponse | null>(null);
  const pushed = ownPush ?? pushResult ?? null;
  const [pr, setPr] = useState<AiTextResponse | null>(null);
  const models = s.modelsFor(project);
  const [model, setModel] = useState("");
  useEffect(() => { if (!model && models[0]) setModel(models[0].id); }, [models, model]);
  const busyRun = s.runs.some((r) => r.workspace_id === workspace.id && !TERMINAL.includes(r.status));
  const sig = s.runs.filter((r) => r.workspace_id === workspace.id).map((r) => r.updated_at).join();
  const openNotes = s.notes.filter((n) => n.workspaceId === workspace.id && !n.resolved && !n.sentAt).length;

  const load = useCallback(() => {
    api.diff(workspace.id, "uncommitted").then(setLocal).catch((e) => setNote({ ok: false, text: String(e) }));
    api.diff(workspace.id, "branch").then(setBranch).catch(() => setBranch(null));
  }, [workspace.id]);
  useEffect(load, [load, sig, version]);

  const act = async (kind: NonNullable<typeof busy>, f: () => Promise<void>) => {
    setBusy(kind);
    setNote(null);
    try { await f(); } catch (e) { setNote({ ok: false, text: String(e) }); } finally { setBusy(null); }
  };
  const commit = () => act("commit", async () => {
    const r = await api.commit(workspace.id, msg.trim());
    setNote({ ok: true, text: `Commit oluşturuldu: ${r.commit.slice(0, 7)}` });
    setMsg("");
    setPushed(null);
    load();
  });
  const push = () => act("push", async () => {
    const r = await api.push(workspace.id);
    setPushed(r);
    setNote({ ok: true, text: `${r.branch} uzak depoya gönderildi.` });
  });
  const draftCommit = () => act("ai", async () => {
    const t = await api.aiText(workspace.id, model, "commit");
    setMsg(t.body ? `${t.title}\n\n${t.body}` : t.title);
  });
  const merge = () => act("merge", async () => {
    setConfirmMerge(false);
    const r = await api.merge(workspace.id);
    setMerged(r);
    setNote({ ok: true, text: `${r.base} branch'ine birleştirildi (${r.kind === "fast-forward" ? "ileri sarma" : "birleştirme commit'i"}, ${r.commit.slice(0, 7)}).` });
    load();
  });
  const archive = () => act("archive", async () => {
    await api.archive(workspace.id);
    await s.reloadProjects();
  });
  const draftPr = () => act("pr", async () => setPr(await api.aiText(workspace.id, model, "pr")));

  const lf = local?.files ?? [];
  const bf = branch?.files ?? [];
  const adds = bf.reduce((a, f) => a + f.additions, 0);
  const dels = bf.reduce((a, f) => a + f.deletions, 0);
  const aiLines = branch ? Object.values(branch.ai_lines).reduce((a, v) => a + v.length, 0) : 0;
  const stage: "clean" | "commit" | "push" | "pr" = lf.length > 0 && !branchOnly ? "commit" : bf.length === 0 ? "clean" : pushed ? "pr" : "push";

  return (
    <div className="changes">
      <div className="ch-head">
        <span className="mono tiny ellipsis" title={`${workspace.branch} → ${workspace.base_branch}`}><Icon name="branch" size={11} /> {workspace.branch} → {workspace.base_branch}</span>
        <span className="grow" />
        {bf.length > 0 && <span className="tiny" title="Ana branch'e göre toplam"><span className="add">+{adds}</span> <span className="del">−{dels}</span></span>}
        <button className="ibtn" title="Yenile" onClick={load}><Icon name="refresh" size={13} /></button>
      </div>

      {bf.length > 0 && (
        <button className="review-cta" onClick={() => s.open({ kind: "diff", workspaceId: workspace.id })}>
          <Icon name="diff" size={15} />
          <div className="grow">
            <div>Değişiklikleri incele</div>
            <div className="muted tiny">
              {bf.length} dosya{aiLines > 0 ? ` · ${aiLines} satır ajandan` : ""}{openNotes > 0 ? ` · ${openNotes} gönderilmemiş not` : " · satırlara not bırakıp ajana gönderin"}
            </div>
          </div>
          <Icon name="chevronRight" size={14} className="muted" />
        </button>
      )}

      {stage === "clean" && !branchOnly && <div className="empty sm">Henüz değişiklik yok. Ajan dosya değiştirdikçe burada görünür.</div>}

      {lf.length > 0 && !branchOnly && (
        <>
          <div className="sub-head">Commit edilmemiş · {lf.length} dosya</div>
          <div className="files">
            {lf.map((f) => (
              <button key={f.path} className="file-row" onClick={() => s.open({ kind: "diff", workspaceId: workspace.id })} title={f.path}>
                <span className={`fst fst-${f.status}`}>{f.status}</span>
                <span className="grow ellipsis mono">{f.path}</span>
                <span className="tiny"><span className="add">+{f.additions}</span> <span className="del">−{f.deletions}</span></span>
              </button>
            ))}
          </div>
          <div className="commit-box">
            <div className="commit-input">
              <textarea rows={3} value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Commit mesajı (Ctrl+Enter)"
                onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && msg.trim()) commit(); }} />
              <button className="ibtn ai-btn" title="Mesajı yapay zekâ ile yaz" disabled={!model || busy !== null} onClick={draftCommit}>
                {busy === "ai" ? <span className="spin sm" /> : <Icon name="sparkle" size={14} />}
              </button>
            </div>
            <button className="btn primary sm full" disabled={!msg.trim() || busy !== null || busyRun} onClick={commit}
              title={busyRun ? "Ajan çalışırken commit yapılamaz" : ""}>
              <Icon name="commit" size={13} /> {busy === "commit" ? "…" : `Commit (${lf.length} dosya)`}
            </button>
          </div>
        </>
      )}

      {stage === "push" && !branchOnly && (
        <div className="git-step">
          <div className="muted tiny">Tüm değişiklikler commit edildi. Branch'i projenin deposuna gönderin; ana branch'e asla doğrudan gönderilmez.</div>
          <button className="btn primary sm full" disabled={busy !== null || busyRun} onClick={push}>
            <Icon name="upload" size={13} /> {busy === "push" ? "Gönderiliyor…" : `Push · ${workspace.branch}`}
          </button>
        </div>
      )}

      {stage === "pr" && pushed && (
        <div className="git-step">
          {pushed.compare_url ? (
            <button className="btn primary sm full" onClick={() => openExternal(pushed.compare_url!)}>
              <Icon name="pr" size={13} /> PR / MR aç <Icon name="external" size={12} />
            </button>
          ) : (
            <div className="muted tiny">Bu deponun web adresi tanınmadı (GitHub/GitLab/Bitbucket değil). Branch gönderildi; PR'ı deponuzun arayüzünden açabilirsiniz.</div>
          )}
          <button className="btn sm full" disabled={!model || busy !== null} onClick={draftPr}>
            {busy === "pr" ? <span className="spin sm" /> : <Icon name="sparkle" size={13} />} PR başlığı ve açıklaması yaz
          </button>
          <button className="link tiny" onClick={push}>Tekrar push et</button>
        </div>
      )}

      {project?.allow_direct_merge && bf.length > 0 && lf.length === 0 && !merged && (
        <div className="git-step">
          <div className="muted tiny">Ya da PR açmadan doğrudan <strong>{workspace.base_branch}</strong> branch'ine birleştirin. Zorla gönderilmez; çakışma varsa durur.</div>
          {confirmMerge ? (
            <div className="row">
              <button className="btn primary sm grow" disabled={busy !== null || busyRun} onClick={merge}>{busy === "merge" ? "Birleştiriliyor…" : `Evet, ${workspace.base_branch}'e birleştir`}</button>
              <button className="btn ghost sm" onClick={() => setConfirmMerge(false)}>Vazgeç</button>
            </div>
          ) : (
            <button className="btn sm full" disabled={busy !== null || busyRun} onClick={() => setConfirmMerge(true)}>
              <Icon name="branch" size={13} /> {workspace.base_branch}'e birleştir
            </button>
          )}
        </div>
      )}

      {(merged || (stage === "pr" && pushed)) && (
        <div className="git-step done-step">
          <div className="muted tiny">İş bitti mi? Workspace'i arşivleyin: sunucudaki klasörü silinir, branch'i ve görev geçmişi kalır; istediğinizde geri yüklenir.</div>
          <button className="btn ghost sm full" disabled={busy !== null || busyRun} onClick={archive}>
            <Icon name="history" size={13} /> {busy === "archive" ? "Arşivleniyor…" : "Workspace'i arşivle"}
          </button>
        </div>
      )}

      {pr && (
        <div className="pr-draft">
          <div className="row"><strong className="grow">{pr.title}</strong><CopyBtn text={pr.title} /></div>
          {pr.body && <><pre className="pr-body">{pr.body}</pre><div className="row"><span className="grow" /><CopyBtn text={pr.body} label="Açıklamayı kopyala" /></div></>}
        </div>
      )}

      {models.length > 1 && (busy === null) && ((lf.length > 0 && !branchOnly) || stage === "pr") && (
        <label className="tiny muted row">Yazım modeli
          <select className="model-select" value={model} onChange={(e) => setModel(e.target.value)}>
            {models.map((m) => <option key={m.id} value={m.id}>{m.display_name}</option>)}
          </select>
        </label>
      )}
      {note && <div className={note.ok ? "okmsg" : "err"}>{note.text}</div>}
    </div>
  );
}

function CopyBtn({ text, label = "Kopyala" }: { text: string; label?: string }) {
  const [ok, setOk] = useState(false);
  return (
    <button className="link tiny" onClick={() => { navigator.clipboard.writeText(text); setOk(true); setTimeout(() => setOk(false), 1500); }}>
      <Icon name={ok ? "check" : "copy"} size={11} /> {ok ? "Kopyalandı" : label}
    </button>
  );
}

const BUSY = ["queued", "planning", "executing", "checkpointing"];

/**
 * Turn log of the workspace: every checkpoint the agents took (before and
 * after each turn), what each one changed, and a one-click way back to it.
 */
export function History({ workspace }: { workspace: Workspace }) {
  const s = useStore();
  const runs = s.runs.filter((r) => r.workspace_id === workspace.id);
  const [cps, setCps] = useState<Record<string, Checkpoint[]>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, DiffResponse>>({});
  const [msg, setMsg] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const sig = runs.map((r) => r.updated_at).join();
  useEffect(() => {
    Promise.all(runs.map(async (r) => [r.id, await api.checkpoints(r.id)] as const)).then((e) => setCps(Object.fromEntries(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  const busy = runs.some((r) => BUSY.includes(r.status));
  const items = runs
    .flatMap((r) => (cps[r.id] ?? []).map((c) => ({ c, r })))
    .sort((a, b) => b.c.created_at.localeCompare(a.c.created_at));
  const toggle = async (id: string) => {
    if (open === id) { setOpen(null); return; }
    setOpen(id);
    if (!diffs[id]) {
      try { const d = await api.checkpointDiff(id); setDiffs((x) => ({ ...x, [id]: d })); } catch (e) { setMsg(String(e)); }
    }
  };
  const restore = async (c: Checkpoint) => {
    setConfirm(null);
    try { await api.restore(c.id); setMsg(`Çalışma kopyası ${ago(c.created_at)} önceki haline getirildi.`); s.refresh(); } catch (e) { setMsg(String(e)); }
  };

  return (
    <div className="history">
      <p className="muted tiny">Ajan her turdan önce ve sonra, dosyalar değiştiyse otomatik bir geri alma noktası alır. Geri almak yalnızca bu workspace'in dosyalarını o ana getirir; commit geçmişi değişmez.</p>
      {msg && <div className="okmsg">{msg}</div>}
      {items.length === 0 && <div className="empty sm">Henüz geri alma noktası yok. Ajan dosya değiştirdiğinde burada görünür.</div>}
      <div className="timeline">
        {items.map(({ c, r }, i) => {
          const d = diffs[c.id];
          return (
            <div key={c.id} className={`tl-item ${open === c.id ? "open" : ""}`}>
              <div className="tl-dot" />
              <div className="tl-main">
                <div className="row">
                  <button className="grow tl-title" onClick={() => toggle(c.id)}>
                    <Icon name={open === c.id ? "chevronDown" : "chevronRight"} size={12} />
                    <span className="ellipsis">{c.step <= 1 && i === items.length - 1 ? "Başlangıç" : runTitle(r.prompt)}</span>
                  </button>
                  <span className="muted tiny nowrap">{ago(c.created_at)}</span>
                </div>
                <div className="row tiny muted">
                  <span className="mono">{c.commit.slice(0, 7)}</span>
                  <span>· {modelName(s, r.model)}</span>
                  {d && <span>· {d.files.length} dosya <span className="add">+{d.files.reduce((a, f) => a + f.additions, 0)}</span> <span className="del">−{d.files.reduce((a, f) => a + f.deletions, 0)}</span></span>}
                  <span className="grow" />
                  {confirm === c.id ? (
                    <>
                      <button className="link" onClick={() => restore(c)}>Evet, geri al</button>
                      <button className="link muted" onClick={() => setConfirm(null)}>Vazgeç</button>
                    </>
                  ) : (
                    <button className="link" disabled={busy} title={busy ? "Ajan çalışırken geri alınamaz" : "Dosyaları bu ana getir"} onClick={() => setConfirm(c.id)}>
                      <Icon name="undo" size={11} /> Buraya geri al
                    </button>
                  )}
                </div>
                {open === c.id && (
                  d ? (
                    d.diff.trim() ? <MiniDiff text={d.diff} /> : <div className="muted tiny">Bu noktada dosya değişikliği yok (başlangıç durumu).</div>
                  ) : <div className="muted tiny"><span className="spin" /> Yükleniyor…</div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function MiniDiff({ text }: { text: string }) {
  return (
    <pre className="mini-diff">
      {text.split("\n").filter((l) => !l.startsWith("index ") && !l.startsWith("--- ") && !l.startsWith("+++ ")).map((l, i) => (
        <div key={i} className={l.startsWith("diff --git") ? "md-file" : l.startsWith("@@") ? "md-hunk" : l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : ""}>
          {l.startsWith("diff --git") ? l.replace(/^diff --git a\/(.*) b\/.*$/, "$1") : l}
        </div>
      ))}
    </pre>
  );
}
