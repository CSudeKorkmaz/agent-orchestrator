import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { AdminUser, ApprovalMode, AuditEntry, IssuedKey, Project, UsageRow } from "../api/protocol";
import { fmtTokens, useStore } from "../state/store";
import { Icon } from "./icons";

type Section = "users" | "projects" | "models" | "usage" | "audit";

export default function AdminView() {
  const [sec, setSec] = useState<Section>("users");
  return (
    <div className="page">
      <div className="page-head"><h1>Yönetim</h1></div>
      <div className="seg big">
        <button className={sec === "users" ? "on" : ""} onClick={() => setSec("users")}><Icon name="user" size={14} /> Kullanıcılar</button>
        <button className={sec === "projects" ? "on" : ""} onClick={() => setSec("projects")}><Icon name="folder" size={14} /> Projeler</button>
        <button className={sec === "models" ? "on" : ""} onClick={() => setSec("models")}><Icon name="cpu" size={14} /> Modeller</button>
        <button className={sec === "usage" ? "on" : ""} onClick={() => setSec("usage")}><Icon name="zap" size={14} /> Kullanım</button>
        <button className={sec === "audit" ? "on" : ""} onClick={() => setSec("audit")}><Icon name="list" size={14} /> Denetim kaydı</button>
      </div>
      {sec === "users" && <Users />}
      {sec === "projects" && <Projects />}
      {sec === "models" && <Models />}
      {sec === "usage" && <Usage />}
      {sec === "audit" && <Audit />}
    </div>
  );
}

// ───────────────────────────── users ─────────────────────────────

function Users() {
  const s = useStore();
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [name, setName] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const load = () => api.users().then(setUsers).catch((e) => setErr(String(e)));
  useEffect(() => { load(); }, []);

  const run = async (f: () => Promise<unknown>) => { setErr(null); try { await f(); await load(); } catch (e) { setErr(String(e)); } };

  return (
    <div className="admin-sec">
      <form className="card inline-form" onSubmit={(e) => { e.preventDefault(); run(async () => { setIssued(await api.createUser(name, isAdmin)); setName(""); setIsAdmin(false); }); }}>
        <div className="grow">
          <div className="card-title">Kullanıcı ekle</div>
          <div className="muted tiny">Kullanıcıya özel bir API anahtarı üretilir. Anahtarı kendisine güvenli bir kanaldan iletin.</div>
        </div>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Kullanıcı adı (ör. ayse)" required />
        <label className="check"><input type="checkbox" checked={isAdmin} onChange={(e) => setIsAdmin(e.target.checked)} /> Yönetici</label>
        <button className="btn primary">Ekle</button>
      </form>

      {issued && <KeyReveal issued={issued} onClose={() => setIssued(null)} />}
      {err && <div className="err">{err}</div>}

      <table className="table">
        <thead><tr><th>Kullanıcı</th><th>Rol</th><th>Aktif anahtar</th><th>Son giriş</th><th /></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.id}>
              <td><span className="avatar sm">{u.name[0]?.toUpperCase()}</span> {u.name}{u.id === s.user.id && <span className="muted tiny"> (siz)</span>}</td>
              <td>{u.is_admin ? <span className="chip">Yönetici</span> : <span className="muted">Geliştirici</span>}</td>
              <td>{u.active_keys > 0 ? u.active_keys : <span className="muted">— erişim kapalı</span>}</td>
              <td className="muted">{u.last_login ? new Date(u.last_login).toLocaleString() : "hiç"}</td>
              <td className="actions">
                <button className="btn ghost sm" onClick={() => run(async () => setIssued(await api.issueKey(u.id)))}><Icon name="key" size={13} /> Yeni anahtar</button>
                {u.id !== s.user.id && u.active_keys > 0 && (
                  confirm === u.id
                    ? <button className="btn danger sm" onClick={() => { setConfirm(null); run(() => api.revoke(u.id)); }}>Emin misiniz?</button>
                    : <button className="btn ghost danger sm" onClick={() => setConfirm(u.id)}>Erişimi kapat</button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KeyReveal({ issued, onClose }: { issued: IssuedKey; onClose: () => void }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="key-reveal">
      <div className="kr-head"><Icon name="key" size={15} /> <strong>{issued.user.name}</strong> için API anahtarı</div>
      <div className="kr-key">
        <code>{issued.api_key}</code>
        <button className="btn sm" onClick={() => { navigator.clipboard.writeText(issued.api_key); setCopied(true); }}>
          <Icon name={copied ? "check" : "copy"} size={13} /> {copied ? "Kopyalandı" : "Kopyala"}
        </button>
      </div>
      <div className="muted tiny">
        Bu anahtar yalnızca şimdi gösteriliyor; sunucu sadece özetini saklar. Kaybolursa yeni anahtar üretin.
        Kullanıcı uygulamada sunucu adresi ve bu anahtarla giriş yapar.
      </div>
      <button className="btn ghost sm" onClick={onClose}>Kaydettim, kapat</button>
    </div>
  );
}

// ──────────────────────────── projects ───────────────────────────

const MODES: { v: ApprovalMode; t: string; d: string }[] = [
  { v: "always", t: "Her değişiklik onaylı", d: "Dosya yazma, komut ve harici araçların hepsi onay ister. Hassas depolar için." },
  { v: "risky", t: "Riskli işlemler onaylı", d: "Dosya düzenlemeleri otomatik (kayıt noktasıyla geri alınabilir); komutlar ve harici araçlar onay ister. Önerilen." },
  { v: "never", t: "Onaysız", d: "Ajan hiçbir şey sormaz. Yalnızca güvenilir otomasyonlar için." },
];

function Projects() {
  const s = useStore();
  const [adding, setAdding] = useState(s.projects.length === 0);
  return (
    <div className="admin-sec">
      {adding ? <NewProject done={() => setAdding(false)} /> : (
        <button className="btn primary" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> Proje ekle</button>
      )}
      {s.projects.map((p) => <ProjectSettings key={p.id} p={p} />)}
    </div>
  );
}

export function NewProject({ done }: { done: () => void }) {
  const s = useStore();
  const [f, setF] = useState({
    name: "", repo_url: "", default_branch: "main", test_command: "", allow_external_llm: false, approval_mode: "risky",
    allow_direct_merge: false, issue_tracker: "",
  });
  const [err, setErr] = useState<string | null>(null);
  const set = (k: string, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  return (
    <form className="card form" onSubmit={async (e) => {
      e.preventDefault();
      setErr(null);
      try { await api.createProject({ ...f, test_command: f.test_command || null }); await s.reloadProjects(); done(); } catch (x) { setErr(String(x)); }
    }}>
      <div className="card-title">Yeni proje</div>
      <div className="grid2">
        <label>Proje adı<input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="ödeme-servisi" required /></label>
        <label>Ana branch<input value={f.default_branch} onChange={(e) => set("default_branch", e.target.value)} /></label>
      </div>
      <label>Git deposu adresi<input value={f.repo_url} onChange={(e) => set("repo_url", e.target.value)} placeholder="git@git.sirket.local:ekip/odeme.git veya sunucudaki yol" required /></label>
      <label>Test komutu (opsiyonel)<input value={f.test_command} onChange={(e) => set("test_command", e.target.value)} placeholder="npm test, cargo test, pytest…" /></label>
      <ModePicker value={f.approval_mode as ApprovalMode} onChange={(v) => set("approval_mode", v)} />
      <ExternalToggle value={f.allow_external_llm} onChange={(v) => set("allow_external_llm", v)} />
      <MergeToggle value={f.allow_direct_merge} onChange={(v) => set("allow_direct_merge", v)} />
      <TrackerField value={f.issue_tracker} repo={f.repo_url} onChange={(v) => set("issue_tracker", v)} />
      {err && <div className="err">{err}</div>}
      <div className="row"><button className="btn primary">Projeyi oluştur</button><button type="button" className="btn ghost" onClick={done}>Vazgeç</button></div>
    </form>
  );
}

function ProjectSettings({ p }: { p: Project }) {
  const s = useStore();
  const init = {
    test_command: p.test_command ?? "", allow_external_llm: p.allow_external_llm, approval_mode: p.approval_mode,
    default_branch: p.default_branch, allow_direct_merge: p.allow_direct_merge, issue_tracker: p.issue_tracker,
  };
  const [f, setF] = useState(init);
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  const dirty = (Object.keys(init) as (keyof typeof init)[]).some((k) => f[k] !== init[k]);
  const wsCount = s.workspaces[p.id]?.length ?? 0;
  return (
    <div className="card form">
      <div className="row">
        <div className="grow">
          <div className="card-title"><Icon name="folder" size={14} /> {p.name}</div>
          <div className="muted tiny mono">{p.repo_url}</div>
        </div>
        <span className="muted tiny">{wsCount} workspace</span>
      </div>
      <div className="grid2">
        <label>Ana branch<input value={f.default_branch} onChange={(e) => setF({ ...f, default_branch: e.target.value })} /></label>
        <label>Test komutu<input value={f.test_command} onChange={(e) => setF({ ...f, test_command: e.target.value })} placeholder="yok" /></label>
      </div>
      <ModePicker value={f.approval_mode} onChange={(v) => setF({ ...f, approval_mode: v })} />
      <ExternalToggle value={f.allow_external_llm} onChange={(v) => setF({ ...f, allow_external_llm: v })} />
      <MergeToggle value={f.allow_direct_merge} onChange={(v) => setF({ ...f, allow_direct_merge: v })} />
      <TrackerField value={f.issue_tracker} repo={p.repo_url} onChange={(v) => setF({ ...f, issue_tracker: v })} />
      {msg && <div className={msg.ok ? "okmsg" : "err"}>{msg.t}</div>}
      <div className="row">
        <button className="btn primary" disabled={!dirty} onClick={async () => {
          try { await api.updateProject(p.id, f); await s.reloadProjects(); setMsg({ ok: true, t: "Kaydedildi. Yeni görevlerde geçerli olur." }); }
          catch (e) { setMsg({ ok: false, t: String(e) }); }
        }}>Kaydet</button>
        {dirty && <span className="muted tiny">Kaydedilmemiş değişiklikler var</span>}
      </div>
    </div>
  );
}

function ModePicker({ value, onChange }: { value: ApprovalMode; onChange: (v: ApprovalMode) => void }) {
  return (
    <div className="field">
      <div className="field-label">Onay politikası</div>
      <div className="mode-grid">
        {MODES.map((m) => (
          <button type="button" key={m.v} className={`mode-opt ${value === m.v ? "on" : ""}`} onClick={() => onChange(m.v)}>
            <div className="mo-title"><Icon name="shield" size={13} /> {m.t}</div>
            <div className="muted tiny">{m.d}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function ExternalToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle-row">
      <span className={`switch ${value ? "on" : ""}`} onClick={(e) => { e.preventDefault(); onChange(!value); }}><span /></span>
      <div>
        <div>Harici (ticari) modellere izin ver</div>
        <div className="muted tiny">
          {value ? "Kod parçaları Claude/OpenAI gibi dış API'lere gönderilebilir." : "Kapalı: yalnızca kurum içi modeller (vLLM vb.) kullanılabilir; kod kurum dışına çıkmaz."}
        </div>
      </div>
    </label>
  );
}

function MergeToggle({ value, onChange }: { value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="toggle-row">
      <span className={`switch ${value ? "on" : ""}`} onClick={(e) => { e.preventDefault(); onChange(!value); }}><span /></span>
      <div>
        <div>Ana branch'e doğrudan birleştirmeye izin ver</div>
        <div className="muted tiny">
          {value ? "Geliştiriciler workspace'i ADE'den tek tıkla ana branch'e birleştirebilir (force push yok, çakışmada durur)." : "Kapalı: değişiklikler yalnızca PR/MR ile ana branch'e girer."}
        </div>
      </div>
    </label>
  );
}

function trackerAuto(repo: string) {
  if (/gitlab/i.test(repo)) return "GitLab issues";
  if (/github/i.test(repo)) return "GitHub issues";
  return null;
}

function TrackerField({ value, repo, onChange }: { value: string; repo: string; onChange: (v: string) => void }) {
  const [kind, key] = value.includes(":") ? value.split(":") : [value || "auto", ""];
  const auto = trackerAuto(repo);
  const set = (k: string, v: string) => onChange(k === "auto" ? "" : k === "none" ? "none" : `${k}:${v.toUpperCase()}`);
  return (
    <div className="field">
      <div className="field-label">Görevler nereden gelsin (issue)</div>
      <div className="row wrap">
        <div className="seg">
          <button type="button" className={kind === "auto" ? "on" : ""} onClick={() => set("auto", "")}>{auto ?? "Depo sunucusu"}</button>
          <button type="button" className={kind === "jira" ? "on" : ""} onClick={() => set("jira", key)}>Jira</button>
          <button type="button" className={kind === "linear" ? "on" : ""} onClick={() => set("linear", key)}>Linear</button>
          <button type="button" className={kind === "none" ? "on" : ""} onClick={() => set("none", "")}>Yok</button>
        </div>
        {(kind === "jira" || kind === "linear") && (
          <input className="sm-input" value={key} onChange={(e) => set(kind, e.target.value)} placeholder={kind === "jira" ? "Proje anahtarı, ör. PAY" : "Takım anahtarı, ör. ENG"} />
        )}
      </div>
      <div className="muted tiny">
        {kind === "auto" && (auto ? `${auto} depodan otomatik bulunur. Özel depo için sunucuda ADE_GITHUB_TOKEN / ADE_GITLAB_TOKEN tanımlayın.` : "Bu depo GitHub/GitLab'da değil; Jira veya Linear seçin.")}
        {kind === "jira" && "Sunucuda ADE_JIRA_URL ve ADE_JIRA_TOKEN (Jira Cloud için ayrıca ADE_JIRA_EMAIL) tanımlı olmalı."}
        {kind === "linear" && "Sunucuda ADE_LINEAR_API_KEY tanımlı olmalı."}
        {" "}Anahtarlar sunucuda kalır, uygulamaya gelmez.
      </div>
    </div>
  );
}

// ───────────────────────────── models ────────────────────────────

function Models() {
  const s = useStore();
  return (
    <div className="admin-sec">
      <p className="muted">Modeller sunucudaki <code>ade-server.toml</code> dosyasında tanımlanır; API anahtarları sunucunun ortam değişkenlerinde durur ve hiçbir zaman istemciye gelmez. Anahtarı tanımlı olmayan modeller burada görünmez.</p>
      <table className="table">
        <thead><tr><th>Model</th><th>Kimlik</th><th>Sağlayıcı</th><th>Konum</th></tr></thead>
        <tbody>
          {s.models.map((m) => (
            <tr key={m.id}>
              <td>{m.display_name}</td>
              <td className="mono muted">{m.id}</td>
              <td>{m.provider}</td>
              <td>{m.external ? <span className="chip warnchip"><Icon name="globe" size={12} /> Harici</span> : <span className="chip"><Icon name="lock" size={12} /> Kurum içi</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ───────────────────────────── usage ─────────────────────────────

function Usage() {
  const s = useStore();
  const [days, setDays] = useState(7);
  const [rows, setRows] = useState<UsageRow[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { api.usage(days).then(setRows).catch((e) => setErr(String(e))); }, [days]);
  const name = (id: string) => s.models.find((m) => m.id === id)?.display_name ?? id;
  const byModel = Object.values(rows.reduce<Record<string, UsageRow>>((acc, r) => {
    const a = acc[r.model] ?? { ...r, user_name: "", calls: 0, input_tokens: 0, output_tokens: 0 };
    a.calls += r.calls; a.input_tokens += r.input_tokens; a.output_tokens += r.output_tokens;
    acc[r.model] = a;
    return acc;
  }, {})).sort((a, b) => b.input_tokens + b.output_tokens - (a.input_tokens + a.output_tokens));
  const total = byModel.reduce((a, r) => a + r.input_tokens + r.output_tokens, 0) || 1;
  const ext = byModel.filter((r) => r.external).reduce((a, r) => a + r.input_tokens + r.output_tokens, 0);

  return (
    <div className="admin-sec">
      <div className="row">
        <div className="seg">
          {[1, 7, 30].map((d) => <button key={d} className={days === d ? "on" : ""} onClick={() => setDays(d)}>{d === 1 ? "Bugün" : `${d} gün`}</button>)}
        </div>
        <span className="grow" />
        <span className="muted tiny">Harici modellere giden pay: <strong>{Math.round((ext / total) * 100)}%</strong></span>
      </div>
      {err && <div className="err">{err}</div>}
      <div className="usage-bars">
        {byModel.map((r) => {
          const t = r.input_tokens + r.output_tokens;
          return (
            <div key={r.model} className="ub-row">
              <div className="ub-name"><Icon name={r.external ? "globe" : "lock"} size={12} /> {name(r.model)}</div>
              <div className="ub-track"><div className={`ub-fill ${r.external ? "ext" : ""}`} style={{ width: `${Math.max(2, (t / total) * 100)}%` }} /></div>
              <div className="ub-val">{fmtTokens(t)} · {r.calls} çağrı</div>
            </div>
          );
        })}
        {byModel.length === 0 && <div className="muted">Bu dönemde model çağrısı yok.</div>}
      </div>
      <table className="table">
        <thead><tr><th>Kullanıcı</th><th>Model</th><th>Konum</th><th>Çağrı</th><th>Giriş token</th><th>Çıkış token</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td>{r.user_name}</td>
              <td>{name(r.model)}</td>
              <td>{r.external ? <span className="chip warnchip"><Icon name="globe" size={12} /> Harici</span> : <span className="chip"><Icon name="lock" size={12} /> Kurum içi</span>}</td>
              <td>{r.calls}</td>
              <td>{fmtTokens(r.input_tokens)}</td>
              <td>{fmtTokens(r.output_tokens)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted tiny">Kaynak: değiştirilemez denetim kaydındaki model çağrıları. Kurum içi modellerin token maliyeti GPU kapasitesiyle sınırlıdır; harici modeller sağlayıcının fiyatıyla faturalanır.</p>
    </div>
  );
}

// ───────────────────────────── audit ─────────────────────────────

const ACTION_TR: Record<string, string> = {
  login: "Giriş", login_failed: "Başarısız giriş", logout: "Çıkış", llm_call: "Model çağrısı", llm_blocked: "Model engellendi",
  llm_error: "Model hatası", tool_call: "Araç çağrısı", approval_requested: "Onay istendi", approval_granted: "Onaylandı",
  approval_rejected: "Reddedildi", run_started: "Görev başladı", run_cancelled: "Görev durduruldu", run_follow_up: "Devam talimatı",
  workspace_created: "Workspace oluşturuldu", workspace_deleted: "Workspace silindi", checkpoint_restored: "Kayda dönüldü",
  pty_opened: "Terminal açıldı", project_created: "Proje oluşturuldu", project_updated: "Proje güncellendi",
  user_created: "Kullanıcı eklendi", key_issued: "Anahtar üretildi", keys_revoked: "Erişim kapatıldı", commit: "Commit",
  push: "Push", merged: "Ana branch'e birleştirildi", workspace_archived: "Workspace arşivlendi",
  workspace_restored: "Workspace geri yüklendi", preview_opened: "Önizleme açıldı",
};

function Audit() {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [q, setQ] = useState("");
  useEffect(() => { api.audit(1000).then(setRows); api.users().then(setUsers); }, []);
  const names = useMemo(() => Object.fromEntries(users.map((u) => [u.id, u.name])), [users]);
  const filtered = rows.filter((r) => {
    if (!q) return true;
    const hay = `${ACTION_TR[r.action] ?? r.action} ${r.action} ${names[r.user_id ?? ""] ?? ""} ${JSON.stringify(r.detail)}`.toLowerCase();
    return hay.includes(q.toLowerCase());
  });
  return (
    <div className="admin-sec">
      <div className="row">
        <input className="grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ara: kullanıcı, işlem, komut…" />
        <span className="muted tiny">{filtered.length} kayıt · değiştirilemez</span>
      </div>
      <table className="table audit">
        <thead><tr><th>Zaman</th><th>Kullanıcı</th><th>İşlem</th><th>Ayrıntı</th></tr></thead>
        <tbody>
          {filtered.map((r) => (
            <tr key={r.id}>
              <td className="muted nowrap">{new Date(r.ts).toLocaleString()}</td>
              <td>{names[r.user_id ?? ""] ?? <span className="muted">—</span>}</td>
              <td><span className={`chip act-${r.action}`}>{ACTION_TR[r.action] ?? r.action}</span></td>
              <td className="mono tiny detail">{summarizeDetail(r.detail)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function summarizeDetail(d: unknown): string {
  if (!d || typeof d !== "object") return "";
  const o = d as Record<string, unknown>;
  if (o.tool) return `${o.tool} ${JSON.stringify(o.input ?? "")}`;
  if (o.model && o.input_tokens !== undefined) return `${o.model} · ${o.input_tokens}↑ ${o.output_tokens}↓ · ${o.latency_ms} ms`;
  return Object.entries(o).map(([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`).join("  ");
}
