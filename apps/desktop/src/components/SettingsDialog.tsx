import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { AgentInfo, AgentOverride, Bot, DeleteLoss, EditorInfo } from "../api/protocol";
import { MODE_LABEL, THEME_LABEL, resetSettings, stepZoom, updateSettings, useSettings } from "../state/settings";
import type { AgentMode, Settings, Theme } from "../state/settings";
import { useStore } from "../state/store";
import { LossConfirm } from "./Sidebar";
import AgentBadge from "./AgentBadge";
import { ProjectSettingsDialog } from "./BotDialogs";
import { Icon } from "./icons";
import type { IconName } from "./icons";
import { notifyTest } from "./Notifier";

export type Section =
  | "general" | "agents" | "bots" | "chat"
  | "workspaces" | "terminal" | "git"
  | "appearance" | "notifications" | "shortcuts" | "privacy"
  | `project:${string}`;

export const GROUPS: { title: string; items: { id: Section; label: string; icon: IconName }[] }[] = [
  { title: "", items: [{ id: "general", label: "Genel", icon: "settings" }] },
  { title: "Ajanlar", items: [
    { id: "agents", label: "Ajanlar", icon: "bot" },
    { id: "bots", label: "Botlar", icon: "user" },
    { id: "chat", label: "Sohbet", icon: "chat" },
  ] },
  { title: "Çalışma alanı", items: [
    { id: "workspaces", label: "Workspace'ler ve giriş", icon: "layers" },
    { id: "terminal", label: "Terminal", icon: "terminal" },
    { id: "git", label: "Git ve inceleme", icon: "branch" },
  ] },
  { title: "Uygulama", items: [
    { id: "appearance", label: "Görünüm", icon: "sun" },
    { id: "notifications", label: "Bildirimler", icon: "zap" },
    { id: "shortcuts", label: "Klavye kısayolları", icon: "key" },
    { id: "privacy", label: "Gizlilik ve güvenlik", icon: "shield" },
  ] },
];

export const LOCAL_ONLY: Section[] = ["agents", "bots", "workspaces", "git", "privacy"];

/** Full-window settings, grouped like an IDE's preferences. */
export default function SettingsDialog() {
  const s = useStore();
  const sec = s.settingsPage as Section;
  const setSec = (x: Section) => s.openSettings(x);
  const [q, setQ] = useState("");
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && !s.dialog) s.setSettingsOpen(false); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [s]);
  if (!s.settingsOpen) return null;
  const projects = s.projects.filter((p) => !s.botProjectIds.has(p.id));
  const match = (l: string) => !q.trim() || l.toLocaleLowerCase("tr").includes(q.trim().toLocaleLowerCase("tr"));
  const groups = GROUPS
    .map((g) => ({ ...g, items: g.items.filter((i) => (s.local || !LOCAL_ONLY.includes(i.id)) && match(i.label)) }))
    .filter((g) => g.items.length > 0);
  const shownProjects = s.local ? projects.filter((p) => match(p.name)) : [];
  const project = sec.startsWith("project:") ? s.projectById(sec.slice(8)) : null;

  return (
    <div className="settings-page">
      <nav className="set-nav">
        <div className="set-nav-head">
          <button className="ibtn" onClick={() => s.setSettingsOpen(false)} title="Geri (Esc)"><Icon name="chevronLeft" size={15} /></button>
          <b>Ayarlar</b>
        </div>
        <div className="set-search"><Icon name="search" size={13} /><input placeholder="Bölüm ara" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        {groups.map((g) => (
          <div key={g.title || "top"} className="set-group">
            {g.title && <div className="set-group-title">{g.title}</div>}
            {g.items.map((i) => (
              <button key={i.id} className={`set-item ${sec === i.id ? "on" : ""}`} onClick={() => setSec(i.id)}>
                <Icon name={i.icon} size={14} /> {i.label}
              </button>
            ))}
          </div>
        ))}
        {shownProjects.length > 0 && (
          <div className="set-group">
            <div className="set-group-title">Projeler</div>
            {shownProjects.map((p) => (
              <button key={p.id} className={`set-item ${sec === `project:${p.id}` ? "on" : ""}`} onClick={() => setSec(`project:${p.id}`)}>
                <Icon name={p.name === "Home" ? "home" : "folder"} size={14} /> <span className="ellipsis">{p.name}</span>
              </button>
            ))}
          </div>
        )}
      </nav>
      <main className="set-main">
        <div className="set-inner">
          {sec === "general" && <General />}
          {sec === "agents" && <Agents />}
          {sec === "bots" && <Bots />}
          {sec === "chat" && <Chat />}
          {sec === "workspaces" && <Workspaces />}
          {sec === "terminal" && <TerminalSec />}
          {sec === "git" && <Git />}
          {sec === "appearance" && <Appearance />}
          {sec === "notifications" && <Notifications />}
          {sec === "shortcuts" && <Shortcuts />}
          {sec === "privacy" && <Privacy />}
          {project && (
            <>
              <h1>{project.name}</h1>
              <p className="muted">Projenin adı, ana branch'i ve test komutu. Test komutu Checks sekmesinden çalıştırılır.</p>
              <ProjectSettingsDialog key={project.id} projectId={project.id} inline />
              <ProjectLocal projectId={project.id} />
            </>
          )}
        </div>
      </main>
    </div>
  );
}

/* ───────── building blocks ───────── */

function Row({ title, desc, children }: { title: string; desc?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="set-row">
      <div className="grow">
        <div className="set-row-title">{title}</div>
        {desc && <div className="muted tiny">{desc}</div>}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  );
}

type BoolKey = { [K in keyof Settings]: Settings[K] extends boolean ? K : never }[keyof Settings];

function Switch({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return <button className={`switch ${on ? "on" : ""}`} role="switch" aria-checked={on} onClick={() => onChange(!on)}><i /></button>;
}

function Toggle({ k }: { k: BoolKey }) {
  const st = useSettings();
  return <Switch on={st[k]} onChange={(v) => updateSettings({ [k]: v } as Partial<Settings>)} />;
}

function Seg<T extends string>({ value, options, onChange }: { value: T; options: { v: T; label: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => <button key={o.v} className={value === o.v ? "on" : ""} onClick={() => onChange(o.v)}>{o.label}</button>)}
    </div>
  );
}

function Card({ title, children }: { title?: string; children: React.ReactNode }) {
  return <section className="set-card">{title && <h3>{title}</h3>}{children}</section>;
}

export function useEditors() {
  const [eds, setEds] = useState<EditorInfo[] | null>(null);
  useEffect(() => { api.editors().then(setEds).catch(() => setEds([])); }, []);
  return eds;
}

/* ───────── sections ───────── */

function General() {
  const s = useStore();
  const st = useSettings();
  const eds = useEditors();
  return (
    <>
      <h1>Genel</h1>
      <Card>
        <Row title="Ajan penceresi" desc="Yeni workspace'lerde ajanın nasıl görüneceği. Her workspace'te ayrıca değiştirilebilir.">
          <Seg<AgentMode> value={st.mode} options={(["chat", "terminal"] as AgentMode[]).map((m) => ({ v: m, label: MODE_LABEL[m] }))} onChange={(mode) => updateSettings({ mode })} />
        </Row>
        <Row title="Silmeden önce sor" desc="Workspace ve bot silerken onay iste."><Toggle k="confirmDelete" /></Row>
      </Card>
      {s.local && (
        <Card title="Şurada aç">
          <Row title="Varsayılan editör" desc="Workspace başlığındaki ve menüsündeki “Editörde aç” bu uygulamayı kullanır.">
            <select value={st.editor} onChange={(e) => updateSettings({ editor: e.target.value })}>
              <option value="">Her seferinde sor</option>
              {(eds ?? []).filter((e) => e.installed).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
            </select>
          </Row>
          {eds && (
            <div className="muted tiny set-note">
              Bu bilgisayarda bulunanlar: {eds.filter((e) => e.installed).map((e) => e.name).join(", ") || "yok"}.
              {eds.some((e) => !e.installed) && <> Desteklenen diğerleri: {eds.filter((e) => !e.installed).map((e) => e.name).join(", ")}.</>}
            </div>
          )}
        </Card>
      )}
      {s.local && (
        <Card title="Klasörler">
          <Row title="Projeler klasörü" desc="Yeni proje oluşturma ve klonlama varsayılan olarak buraya yapılır."><span className="mono tiny">{s.projectsDir}</span></Row>
          <Row title="Worktree klasörü" desc="ADE'nin açtığı worktree'ler: <proje>/<branch>."><span className="mono tiny">{s.projectsDir.replace(/projects\/?$/, "worktrees")}</span></Row>
        </Card>
      )}
    </>
  );
}

function Agents() {
  const s = useStore();
  const st = useSettings();
  const [agents, setAgents] = useState<AgentInfo[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const scan = (refresh: boolean) => { api.agents(refresh).then((a) => { setAgents(a); s.reloadAgents(); }).catch(() => setAgents([])); };
  useEffect(() => { scan(false); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const installed = (agents ?? []).filter((a) => a.installed);
  const missing = (agents ?? []).filter((a) => !a.installed);
  return (
    <>
      <h1>Ajanlar</h1>
      <p className="muted">Bilgisayardaki ajan CLI'ları. Varsayılanı seçin; komutu, ek argümanları ve ortam değişkenlerini özelleştirin.</p>
      <Card>
        <Row title="YOLO varsayılan" desc="Yeni workspace'lerde ajan izin sormadan komut çalıştırır ve dosya değiştirir."><Toggle k="yolo" /></Row>
      </Card>
      <div className="row set-sub">
        <b>{agents ? `${installed.length} ajan kurulu` : "Ajanlar aranıyor…"}</b>
        <span className="grow" />
        <button className="btn sm" onClick={() => { setAgents(null); scan(true); }}><Icon name="refresh" size={12} /> Yeniden tara</button>
      </div>
      {installed.map((a) => (
        <AgentCard key={a.id} a={a} isDefault={st.agent === a.id} open={open === a.id} toggle={() => setOpen(open === a.id ? null : a.id)} onSaved={() => scan(true)} />
      ))}
      {missing.length > 0 && (
        <Card title="Kurulu olmayanlar">
          {missing.map((a) => (
            <div key={a.id}>
              <div className="set-row">
                <AgentBadge agent={a.id} title={a.name} />
                <div className="grow">{a.name}</div>
                <code className="tiny">{a.install_hint}</code>
                <button className="link tiny" onClick={() => setOpen(open === a.id ? null : a.id)} title="Başka bir yerde kuruluysa komutu belirtin">Özelleştir</button>
              </div>
              {open === a.id && <AgentCard a={a} isDefault={false} open toggle={() => setOpen(null)} onSaved={() => scan(true)} bare />}
            </div>
          ))}
        </Card>
      )}
    </>
  );
}

function AgentCard({ a, isDefault, open, toggle, onSaved, bare }: { a: AgentInfo; isDefault: boolean; open: boolean; toggle: () => void; onSaved: () => void; bare?: boolean }) {
  const [cmd, setCmd] = useState("");
  const [args, setArgs] = useState("");
  const [env, setEnv] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; t: string } | null>(null);
  useEffect(() => {
    if (!open || loaded) return;
    api.agentSettings(a.id).then((x) => {
      setCmd(x.command);
      setArgs(x.args.map((v) => (/\s/.test(v) ? JSON.stringify(v) : v)).join(" "));
      setEnv(Object.entries(x.env).map(([k, v]) => `${k}=${v}`).join("\n"));
      setLoaded(true);
    }).catch((e) => setMsg({ ok: false, t: String(e) }));
  }, [open, loaded, a.id]);
  const save = async (reset = false) => {
    setMsg(null);
    try {
      const next: AgentOverride = reset ? { command: "", args: [], env: {} } : {
        command: cmd.trim(),
        args: splitArgs(args),
        env: Object.fromEntries(env.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.indexOf("="); return i < 0 ? [l, ""] : [l.slice(0, i).trim(), l.slice(i + 1)]; })),
      };
      await api.setAgentSettings(a.id, next);
      if (reset) { setCmd(""); setArgs(""); setEnv(""); }
      setMsg({ ok: true, t: reset ? "Varsayılana döndü" : "Kaydedildi; yeni başlatılan oturumlarda geçerli." });
      onSaved();
    } catch (e) { setMsg({ ok: false, t: String(e) }); }
  };
  const body = open && (
    <div className="agent-cfg">
      <label>Komut
        <input className="mono" placeholder={`Boş: otomatik bul${a.path ? ` (${a.path})` : ""}`} value={cmd} onChange={(e) => setCmd(e.target.value)} />
      </label>
      <label>Ek argümanlar <span className="muted tiny">ADE'nin kendi argümanlarından önce eklenir</span>
        <input className="mono" placeholder="örn. --model sonnet" value={args} onChange={(e) => setArgs(e.target.value)} />
      </label>
      <label>Ortam değişkenleri <span className="muted tiny">satır başına AD=değer</span>
        <textarea className="mono" rows={3} placeholder="ÖRNEK_DEGISKEN=deger" value={env} onChange={(e) => setEnv(e.target.value)} />
      </label>
      <div className="row">
        {msg && <span className={msg.ok ? "muted tiny" : "err tiny"}>{msg.t}</span>}
        <span className="grow" />
        <button className="btn ghost sm" onClick={() => save(true)}>Sıfırla</button>
        <button className="btn primary sm" onClick={() => save(false)}>Kaydet</button>
      </div>
    </div>
  );
  if (bare) return <>{body}</>;
  return (
    <section className="set-card agent-card">
      <div className="set-row">
        <AgentBadge agent={a.id} title={a.name} />
        <div className="grow">
          <div className="set-row-title">{a.name} {isDefault && <span className="ws-badge">varsayılan</span>}</div>
          <div className="muted tiny mono ellipsis" title={a.path ?? ""}>{a.version ?? ""}{a.path ? ` · ${a.path}` : ""}</div>
          <div className="muted tiny">{a.chat ? "Sohbet ve terminal" : "Yalnızca terminal"}{a.yolo ? " · YOLO destekli" : ""}</div>
        </div>
        {!isDefault && <button className="btn sm" onClick={() => updateSettings({ agent: a.id })}>Varsayılan yap</button>}
        <button className="btn ghost sm" onClick={toggle}>{open ? "Kapat" : "Özelleştir"}</button>
      </div>
      {body}
    </section>
  );
}

/** Splits a command line into arguments, honoring "quoted strings". */
function splitArgs(s: string): string[] {
  const out: string[] = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3]);
  return out;
}

function Bots() {
  const s = useStore();
  const st = useSettings();
  const [confirm, setConfirm] = useState<{ id: string; loss: DeleteLoss } | null>(null);
  const remove = async (id: string, discard: boolean) => {
    setErr(null);
    try { await api.deleteBot(id, discard); setConfirm(null); await s.reloadProjects(); } catch (e) { setErr(String(e)); }
  };
  const askRemove = async (b: Bot) => {
    setErr(null);
    try {
      const loss = b.project_id ? await api.deleteLoss(b.workspace_id) : { uncommitted: 0, commits: 0 };
      if (!st.confirmDelete && loss.uncommitted + loss.commits === 0) return remove(b.id, false);
      setConfirm({ id: b.id, loss });
    } catch (e) { setErr(String(e)); }
  };
  const [err, setErr] = useState<string | null>(null);
  return (
    <>
      <h1>Botlar</h1>
      <p className="muted">Kimliği olan, kendi workspace'inde çalışan ajanlar.</p>
      <div className="row set-sub">
        <b>{s.bots.length} bot</b>
        <span className="grow" />
        <button className="btn sm primary" onClick={() => { s.setSettingsOpen(false); s.setDialog({ kind: "newBot" }); }}><Icon name="plus" size={12} /> Yeni bot</button>
      </div>
      {err && <div className="err">{err}</div>}
      {s.bots.map((b) => {
        const p = b.project_id ? s.projectById(b.project_id) : null;
        return (
          <section key={b.id} className="set-card">
            <div className="set-row">
              <div className="bot-avatar sm">{b.name[0]?.toUpperCase()}</div>
              <div className="grow">
                <div className="set-row-title">{b.name} <AgentBadge agent={b.agent} /></div>
                <div className="muted tiny">{p ? `${p.name} projesine bağlı` : "Bağımsız"}</div>
                {b.identity && <div className="muted tiny ellipsis" title={b.identity}>{b.identity}</div>}
              </div>
              <button className="btn sm" onClick={() => { s.setSettingsOpen(false); s.open({ kind: "workspace", workspaceId: b.workspace_id }); }}>Aç</button>
              <button className="btn sm" onClick={() => s.setDialog({ kind: "editBot", botId: b.id })}>Düzenle</button>
              {confirm?.id !== b.id && <button className="btn sm" onClick={() => askRemove(b)}>Sil…</button>}
            </div>
            {confirm?.id === b.id && <LossConfirm loss={confirm.loss} keeps={!b.project_id} onYes={() => remove(b.id, true)} onNo={() => setConfirm(null)} />}
          </section>
        );
      })}
      {s.bots.length === 0 && <div className="empty sm">Henüz bot yok.</div>}
    </>
  );
}

function Chat() {
  const st = useSettings();
  return (
    <>
      <h1>Sohbet</h1>
      <Card>
        <Row title="Mesaj gönderme" desc={st.sendKey === "enter" ? "Enter gönderir, Shift+Enter yeni satır." : "Ctrl+Enter gönderir, Enter yeni satır."}>
          <Seg value={st.sendKey} options={[{ v: "enter", label: "Enter" }, { v: "mod", label: "Ctrl+Enter" }]} onChange={(sendKey) => updateSettings({ sendKey })} />
        </Row>
      </Card>
    </>
  );
}

function Workspaces() {
  const s = useStore();
  const st = useSettings();
  const [prefix, setPrefix] = useState(st.branchPrefix);
  const example = `${prefix.trim() ? `${prefix.trim().replace(/\/+$/, "")}/` : ""}yeni-ozellik`;
  return (
    <>
      <h1>Workspace'ler ve giriş</h1>
      <Card>
        <Row title="Branch öneki" desc={<>Yeni worktree branch'lerinin başına eklenir. Örnek: <span className="mono">{example}</span></>}>
          <input className="mono" style={{ width: 150 }} placeholder="örn. feature" value={prefix}
            onChange={(e) => setPrefix(e.target.value)} onBlur={() => updateSettings({ branchPrefix: prefix.trim() })} />
        </Row>
        <Row title="Dışarıda açılan worktree'leri göster" desc="Terminalden ya da başka bir araçla açılan git worktree'leri de listelenir; silinenler listeden kalkar.">
          <Switch on={st.scanExternal} onChange={(v) => { updateSettings({ scanExternal: v }); s.reloadProjects(); }} />
        </Row>
        <Row title="Projeyi açınca kenar çubuğunu göster" desc="Explorer, Agents, Source Control ve Checks paneli."><Toggle k="autoSidebar" /></Row>
      </Card>
    </>
  );
}

function TerminalSec() {
  const st = useSettings();
  const fonts = ["JetBrains Mono, Menlo, Consolas, monospace", "Fira Code, monospace", "Cascadia Code, monospace", "Source Code Pro, monospace", "Ubuntu Mono, monospace", "monospace"];
  return (
    <>
      <h1>Terminal</h1>
      <Card title="Yazı">
        <Row title="Yazı boyutu" desc="Açık terminallere hemen uygulanır.">
          <div className="row"><input type="range" min={9} max={22} value={st.termFontSize} onChange={(e) => updateSettings({ termFontSize: Number(e.target.value) })} /> <span className="mono tiny">{st.termFontSize} px</span></div>
        </Row>
        <Row title="Yazı tipi">
          <select value={fonts.includes(st.termFontFamily) ? st.termFontFamily : "custom"} onChange={(e) => e.target.value !== "custom" && updateSettings({ termFontFamily: e.target.value })}>
            {fonts.map((f) => <option key={f} value={f}>{f.split(",")[0]}</option>)}
            {!fonts.includes(st.termFontFamily) && <option value="custom">{st.termFontFamily}</option>}
          </select>
        </Row>
        <Row title="Satır yüksekliği">
          <div className="row"><input type="range" min={1} max={1.6} step={0.05} value={st.termLineHeight} onChange={(e) => updateSettings({ termLineHeight: Number(e.target.value) })} /> <span className="mono tiny">{st.termLineHeight.toFixed(2)}</span></div>
        </Row>
      </Card>
      <Card title="İmleç">
        <Row title="Biçim">
          <Seg value={st.termCursor} options={[{ v: "block", label: "Blok" }, { v: "bar", label: "Çubuk" }, { v: "underline", label: "Alt çizgi" }]} onChange={(termCursor) => updateSettings({ termCursor })} />
        </Row>
        <Row title="Yanıp sönsün"><Toggle k="termBlink" /></Row>
      </Card>
      <Card title="Geçmiş">
        <Row title="Kaydırma geçmişi" desc="Terminalde tutulacak satır sayısı.">
          <select value={st.termScrollback} onChange={(e) => updateSettings({ termScrollback: Number(e.target.value) })}>
            {[1000, 5000, 10000, 25000, 50000].map((n) => <option key={n} value={n}>{n.toLocaleString("tr")}</option>)}
          </select>
        </Row>
      </Card>
      <div className="term-preview" style={{ fontFamily: st.termFontFamily, fontSize: st.termFontSize, lineHeight: st.termLineHeight }}>
        <span className="tp-g">sude@ade</span>:<span className="tp-b">~/proje</span>$ git status<br />On branch main<br />nothing to commit, working tree clean<br />
        <span className="tp-g">sude@ade</span>:<span className="tp-b">~/proje</span>$ <span className={`tp-cur ${st.termCursor}`}>&nbsp;</span>
      </div>
    </>
  );
}

function Git() {
  return (
    <>
      <h1>Git ve inceleme</h1>
      <Card>
        <Row title="Git'in yok saydığı dosyaları göster" desc="Explorer'da .gitignore ile eşleşen dosya ve klasörler (node_modules, target…) soluk gösterilir; kapalıysa gizlenir.">
          <Toggle k="showIgnored" />
        </Row>
        <Row title="Farkları yan yana göster" desc="Kapalıysa eski ve yeni satırlar alt alta görünür."><Toggle k="diffSplit" /></Row>
      </Card>
      <p className="muted tiny">Branch öneki “Workspace'ler ve giriş” bölümünde; projeye özel ana branch ve test komutu “Projeler” altında.</p>
    </>
  );
}

function Appearance() {
  const st = useSettings();
  const themes: Theme[] = ["dark", "light", "contrast"];
  return (
    <>
      <h1>Görünüm</h1>
      <Card>
        <Row title="Tema">
          <Seg value={st.theme} options={themes.map((t) => ({ v: t, label: THEME_LABEL[t] }))} onChange={(theme) => updateSettings({ theme })} />
        </Row>
        <Row title="Arayüz ölçeği" desc="Tüm uygulamayı büyütür ya da küçültür.">
          <div className="row">
            <button className="btn ghost sm" onClick={() => stepZoom(-1)}>−</button>
            <span className="mono tiny" style={{ width: 42, textAlign: "center" }}>{st.uiZoom}%</span>
            <button className="btn ghost sm" onClick={() => stepZoom(1)}>+</button>
            {st.uiZoom !== 100 && <button className="link tiny" onClick={() => stepZoom(0)}>Sıfırla</button>}
          </div>
        </Row>
      </Card>
      <Card title="Sol çubuk">
        <Row title="Etkinlik"><Toggle k="railActivity" /></Row>
        <Row title="Görevler"><Toggle k="railTasks" /></Row>
        <Row title="Otomasyonlar"><Toggle k="railAutomations" /></Row>
      </Card>
    </>
  );
}

function Notifications() {
  const st = useSettings();
  const [perm, setPerm] = useState<string>(typeof Notification !== "undefined" ? Notification.permission : "unsupported");
  return (
    <>
      <h1>Bildirimler</h1>
      <Card>
        <Row title="Ajan işini bitirince" desc="Bir tur tamamlanınca ya da hatayla bitince."><Toggle k="notifyDone" /></Row>
        <Row title="Ajan onay bekleyince" desc="Bir komut ya da dosya değişikliği için izin istendiğinde."><Toggle k="notifyApproval" /></Row>
        <Row title="Ses çal"><Toggle k="notifySound" /></Row>
        <Row title="Baktığım workspace için de bildir" desc="Kapalıyken yalnızca arka plandaki workspace'ler bildirilir."><Toggle k="notifyVisible" /></Row>
      </Card>
      <Card title="Sistem bildirimleri">
        <Row title="İzin" desc={perm === "granted" ? "Masaüstü bildirimleri açık." : perm === "denied" ? "Sistem bildirimleri reddedildi; uygulama içi bildirim gösterilir." : perm === "unsupported" ? "Bu pencere sistem bildirimlerini desteklemiyor; uygulama içi bildirim gösterilir." : "İzin verilirse uygulama arka plandayken de bildirim gelir."}>
          <div className="row">
            {perm === "default" && <button className="btn sm" onClick={async () => setPerm(await Notification.requestPermission())}>İzin ver</button>}
            <button className="btn sm" onClick={() => notifyTest(st)}>Deneme bildirimi</button>
          </div>
        </Row>
      </Card>
    </>
  );
}

const SHORTCUTS: [string, string][] = [
  ["Ctrl K / Ctrl P", "Komut paleti: dosya, workspace, bot, ayar"],
  ["Ctrl S", "Açık dosyayı kaydet"],
  ["Ctrl W", "Açık dosyayı ya da terminali, yoksa sekmeyi kapat (terminalde Ctrl Shift W)"],
  ["Ctrl + / Ctrl − / Ctrl 0", "Arayüzü büyüt / küçült / sıfırla"],
  ["Ctrl Shift F", "Terminalde ara"],
  ["F7 / Shift F7", "Farklarda sonraki / önceki değişiklik"],
  ["Ctrl B", "Yeni bot (terminal dışındayken)"],
  ["Ctrl N", "Yeni görev"],
  ["Ctrl ,", "Ayarlar"],
  ["Enter / Ctrl Enter", "Mesaj gönder (Sohbet ayarına göre)"],
  ["Shift Enter", "Mesajda yeni satır"],
  ["@", "Mesaja dosya ekle"],
  ["Esc", "Pencereyi / ayarları kapat"],
  ["Orta tık", "Dosya sekmesini kapat"],
];

function Shortcuts() {
  return (
    <>
      <h1>Klavye kısayolları</h1>
      <p className="muted">macOS'ta Ctrl yerine ⌘ kullanılır.</p>
      <Card>
        {SHORTCUTS.map(([k, d]) => (
          <div key={k} className="set-row"><div className="grow">{d}</div><span className="kbd-list">{k.split(/ \/ (?=Ctrl|Shift)/).map((x) => <kbd key={x}>{x}</kbd>)}</span></div>
        ))}
      </Card>
    </>
  );
}

function Privacy() {
  const s = useStore();
  const [done, setDone] = useState(false);
  return (
    <>
      <h1>Gizlilik ve güvenlik</h1>
      <Card>
        <Row title="Kullanım verisi" desc="ADE hiçbir kullanım ya da tanılama verisi göndermez. Projeleriniz, sohbetleriniz ve ayarlarınız bu bilgisayarda kalır.">
          <span className="ws-badge">gönderilmiyor</span>
        </Row>
        <Row title="Ajanların ağ erişimi" desc="Ajan CLI'ları (Claude Code, Cursor…) kendi sağlayıcılarına bağlanır; bu bağlantılar ilgili aracın kendi ayarlarına tabidir.">
          <span />
        </Row>
        <Row title="Terminal çıktıları" desc="Kabuk terminallerinin son çıktısı, uygulama yeniden açıldığında gösterilmek üzere bu bilgisayarda yalnızca sizin okuyabildiğiniz bir dosyada tutulur; terminali kapatınca silinir.">
          <span />
        </Row>
        <Row title="Denetim kaydı" desc="Ajan oturumları, onaylar ve proje değişiklikleri yerel kayda yazılır.">
          <button className="btn sm" onClick={() => { s.setSettingsOpen(false); s.setView("activity"); }}>Etkinliği aç</button>
        </Row>
      </Card>
      <Card title="Sıfırla">
        <Row title="Arayüz ayarlarını sıfırla" desc="Tema, terminal, bildirim ve diğer ayarlar varsayılana döner. Projeler, botlar ve geçmiş silinmez.">
          {done ? <span className="muted tiny">Sıfırlandı</span> : <button className="btn sm" onClick={() => { resetSettings(); setDone(true); }}>Sıfırla</button>}
        </Row>
      </Card>
    </>
  );
}

/** The project's folder on this computer, with quick actions. */
function ProjectLocal({ projectId }: { projectId: string }) {
  const s = useStore();
  const eds = useEditors();
  const st = useSettings();
  const p = s.projectById(projectId);
  const main = useMemo(() => (s.workspaces[projectId] ?? []).find((w) => w.path === p?.repo_url), [s.workspaces, projectId, p]);
  const [err, setErr] = useState<string | null>(null);
  if (!p) return null;
  const ed = eds?.find((e) => e.id === st.editor);
  return (
    <Card title="Bu bilgisayarda">
      <Row title="Klasör" desc={<span className="mono">{p.repo_url}</span>}>
        <div className="row">
          <button className="btn sm" onClick={() => api.reveal({ project_id: p.id }).catch((e) => setErr(String(e)))}><Icon name="folder" size={12} /> Klasörde aç</button>
          {ed && <button className="btn sm" onClick={() => api.openIn(ed.id, { project_id: p.id }).catch((e) => setErr(String(e)))}>{ed.name} ile aç</button>}
        </div>
      </Row>
      {main && (
        <Row title="Ana worktree" desc={<>Branch <span className="mono">{main.branch}</span></>}>
          <button className="btn sm" onClick={() => { s.setSettingsOpen(false); s.open({ kind: "workspace", workspaceId: main.id }); }}>Aç</button>
        </Row>
      )}
      {err && <div className="err tiny">{err}</div>}
    </Card>
  );
}
