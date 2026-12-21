import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { Workspace } from "../api/protocol";
import { MODE_LABEL, useSettings } from "../state/settings";
import type { AgentMode } from "../state/settings";
import { STATUS_TR, useStore } from "../state/store";
import ChatView, { Composer } from "./ChatView";
import { Icon } from "./icons";
import RightPanel from "./RightPanel";
import { workspaceStatus } from "./Sidebar";
import StatusDot from "./StatusDot";
import TerminalView from "./TerminalView";

const homeDir = (p: string) => p.replace(/^\/home\/[^/]+|^\/Users\/[^/]+/, "~");

/** Per-workspace agent choice (defaults from Settings). */
function useWorkspacePrefs(wid: string) {
  const st = useSettings();
  const key = `ade.ws.${wid}`;
  const [p, setP] = useState<{ agent?: string; mode?: AgentMode; yolo?: boolean }>(() => {
    try { return JSON.parse(localStorage.getItem(key) ?? "{}"); } catch { return {}; }
  });
  const update = (patch: typeof p) => setP((old) => { const n = { ...old, ...patch }; localStorage.setItem(key, JSON.stringify(n)); return n; });
  return { agent: p.agent ?? st.agent, mode: p.mode ?? st.mode, yolo: p.yolo ?? st.yolo, update };
}

/**
 * One workspace on one screen: the shell in its folder, the agent (chat or
 * its own terminal UI), and the review panel (turns, diff, undo, preview).
 */
export default function WorkspaceView({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const ws = s.workspaceById(workspaceId);
  const prefs = useWorkspacePrefs(workspaceId);
  const [shell, setShell] = useState(true);
  if (!ws) return <div className="empty">Workspace bulunamadı.</div>;
  const project = s.projectById(ws.project_id);
  const runs = s.runs.filter((r) => r.workspace_id === ws.id);
  const status = workspaceStatus(runs);
  const installed = s.agents.filter((a) => a.installed);
  const agentInfo = s.agents.find((a) => a.id === prefs.agent);
  const bot = s.bots.find((b) => b.workspace_id === workspaceId);

  if (ws.archived) return <RightPanel workspace={ws} embedded />;

  return (
    <div className="wsv">
      <header className="wsv-head">
        <StatusDot status={status} />
        <div className="grow">
          <div className="wsv-title ellipsis" title={bot?.identity}>{bot && <Icon name="bot" size={13} />} {ws.name}</div>
          <div className="muted tiny ellipsis">
            {bot && !bot.project_id ? "bağımsız bot" : project?.name} · <Icon name="branch" size={10} /> <span className="mono">{ws.branch}</span>
            {status !== "none" && <> · {STATUS_TR[status]}</>}
          </div>
        </div>
        <div className="agent-bar">
          <select className="model-select" value={prefs.agent} onChange={(e) => prefs.update({ agent: e.target.value })} title="Bu workspace'in ajanı">
            {installed.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            {!installed.find((a) => a.id === prefs.agent) && <option value={prefs.agent}>{agentInfo?.name ?? prefs.agent} (kurulu değil)</option>}
          </select>
          <div className="seg">
            {(["chat", "terminal"] as AgentMode[]).map((m) => (
              <button key={m} className={prefs.mode === m ? "on" : ""} onClick={() => prefs.update({ mode: m })}>
                <Icon name={m === "chat" ? "chat" : "terminal"} size={12} /> {MODE_LABEL[m]}
              </button>
            ))}
          </div>
          <label className={`yolo-chip ${prefs.yolo ? "on" : ""}`} title="Ajan izin sormadan komut çalıştırır ve dosya değiştirir. Yeni başlattığınız turlar için geçerlidir.">
            <input type="checkbox" checked={prefs.yolo} onChange={(e) => prefs.update({ yolo: e.target.checked })} /> YOLO
          </label>
        </div>
        <button className={`btn ghost sm ${shell ? "on" : ""}`} title="Kabuk terminalini göster/gizle" onClick={() => setShell(!shell)}>
          <Icon name="terminal" size={13} /> Kabuk
        </button>
        <button className="btn ghost sm" title="Tam ekran fark görünümü (satırlara not bırakıp ajana gönderin)" onClick={() => s.open({ kind: "diff", workspaceId: ws.id })}>
          <Icon name="diff" size={13} /> Farklar
        </button>
        <button className={`ibtn ${s.rightPanel ? "on" : ""}`} title="İnceleme panelini aç/kapat (turlar, değişiklikler, geri al)" onClick={() => s.setRightPanel(!s.rightPanel)}>
          <Icon name="panel" size={15} />
        </button>
      </header>
      <div className="wsv-body">
        <div className="wsv-panes">
          {shell && (
            <section className="pane pane-shell">
              <div className="pane-head">
                <Icon name="terminal" size={12} /> <span className="mono ellipsis" title={ws.path}>{homeDir(ws.path)}</span>
              </div>
              <TerminalView key={`${ws.id}-shell`} workspaceId={ws.id} kind="shell" bare />
            </section>
          )}
          <section className="pane pane-agent">
            {prefs.mode === "terminal"
              ? <AgentTerminalPane ws={ws} agent={prefs.agent} yolo={prefs.yolo} />
              : <AgentChatPane ws={ws} agent={prefs.agent} yolo={prefs.yolo} onTerminal={() => prefs.update({ mode: "terminal" })} />}
          </section>
        </div>
        {s.rightPanel && <RightPanel key={ws.id} workspace={ws} embedded />}
      </div>
    </div>
  );
}

function AgentTerminalPane({ ws, agent, yolo }: { ws: Workspace; agent: string; yolo: boolean }) {
  const s = useStore();
  const term = s.agentTerms[ws.id];
  const info = s.agents.find((a) => a.id === agent);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const running = term && term.alive;
  const start = async (fresh: boolean) => {
    setBusy(true);
    setErr(null);
    try { await api.startAgentTerminal(ws.id, agent, yolo, { fresh, prompt: prompt.trim() || undefined }); setPrompt(""); await s.refresh(); }
    catch (e) { setErr(String(e)); }
    finally { setBusy(false); }
  };
  const runningName = term ? s.agents.find((a) => a.id === term.agent)?.name ?? term.agent : "";

  if (!running) {
    return (
      <>
        <div className="pane-head"><Icon name="bot" size={12} /> {info?.name ?? agent} <span className="muted">· terminal</span></div>
        <div className="agent-start">
          {!info?.installed ? (
            <div className="note-box"><Icon name="alert" size={14} /> {info?.name ?? agent} bu bilgisayarda kurulu değil. <code>{info?.install_hint}</code></div>
          ) : (
            <>
              <div className="agent-start-title">{info.name}'u bu workspace'te başlatın</div>
              <div className="muted tiny">Ajan kendi terminal arayüzünde, <span className="mono">{homeDir(ws.path)}</span> klasöründe çalışır. {yolo ? "YOLO açık: izin sormaz." : "Komutlar için izin ister."}</div>
              <textarea rows={3} value={prompt} placeholder="İlk talimat (isteğe bağlı). Örn: Testleri çalıştır, kırık olanları düzelt" onChange={(e) => setPrompt(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) start(false); }} />
              <div className="row">
                <button className="btn primary" disabled={busy} onClick={() => start(false)}><Icon name="play" size={13} /> {busy ? "Başlatılıyor…" : "Başlat"}</button>
                {term && !term.alive && <span className="muted tiny">Önceki {runningName} oturumu sona erdi.</span>}
              </div>
            </>
          )}
          {err && <div className="err">{err}</div>}
        </div>
      </>
    );
  }
  return (
    <>
      <div className="pane-head">
        <StatusDot status={term.status} size={8} />
        <b>{runningName}</b>
        <span className="muted ellipsis">· {STATUS_TR[term.status] ?? term.status}{term.yolo ? " · YOLO" : ""}</span>
        <span className="grow" />
        {(term.agent !== agent || term.yolo !== yolo) && (
          <button className="link tiny" disabled={busy} onClick={() => start(true)} title="Seçili ajanla / ayarla yeniden başlat">
            {info?.name ?? agent}{yolo ? " (YOLO)" : ""} ile başlat
          </button>
        )}
        <button className="link tiny" disabled={busy} onClick={() => start(true)} title="Ajanı kapatıp yeniden başlat"><Icon name="refresh" size={12} /></button>
        <button className="link tiny" onClick={async () => { await api.stopAgentTerminal(ws.id); s.refresh(); }} title="Ajanı kapat"><Icon name="stop" size={12} /></button>
      </div>
      <TerminalView key={term.run_id} workspaceId={ws.id} kind="agent" bare onExit={() => s.refresh()} />
      {err && <div className="err">{err}</div>}
    </>
  );
}

function AgentChatPane({ ws, agent, yolo, onTerminal }: { ws: Workspace; agent: string; yolo: boolean; onTerminal: () => void }) {
  const s = useStore();
  const bot = s.bots.find((b) => b.workspace_id === ws.id);
  const info = s.agents.find((a) => a.id === agent);
  const chats = useMemo(() => s.runs.filter((r) => r.workspace_id === ws.id && r.mode !== "terminal"), [s.runs, ws.id]);
  const [current, setCurrent] = useState<string | null>(() => chats[0]?.id ?? null);
  const [fresh, setFresh] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    if (!current && !fresh && chats[0]) setCurrent(chats[0].id);
  }, [chats, current, fresh]);
  const run = chats.find((r) => r.id === current);

  const head = (
    <div className="pane-head">
      {run ? <StatusDot status={run.status} size={8} /> : <Icon name="bot" size={12} />}
      <b>{run ? (s.agents.find((a) => `cli:${a.id}` === run.model)?.name ?? run.model) : info?.name ?? agent}</b>
      {run && <span className="muted">· {STATUS_TR[run.status]}</span>}
      <span className="grow" />
      {chats.length > 1 && (
        <select className="mini-select" value={current ?? ""} onChange={(e) => { setCurrent(e.target.value); setFresh(false); }}>
          {chats.map((r) => <option key={r.id} value={r.id}>{r.prompt.split("\n")[0].slice(0, 40)}</option>)}
        </select>
      )}
      {run && <button className="link tiny" onClick={() => { setCurrent(null); setFresh(true); }}><Icon name="plus" size={11} /> Yeni sohbet</button>}
    </div>
  );

  if (run) {
    return <>{head}<ChatView key={run.id} runId={run.id} embedded /></>;
  }
  if (!info?.installed) {
    return <>{head}<div className="agent-start"><div className="note-box"><Icon name="alert" size={14} /> {info?.name ?? agent} bu bilgisayarda kurulu değil. <code>{info?.install_hint}</code></div></div></>;
  }
  if (!info.chat) {
    return (
      <>{head}
        <div className="agent-start">
          <div className="note-box"><Icon name="alert" size={14} /> {info.name} yapılandırılmış çıktı vermediği için yalnızca terminal modunda çalışır.</div>
          <button className="btn primary" onClick={onTerminal}><Icon name="terminal" size={13} /> Terminal moduna geç</button>
        </div>
      </>
    );
  }
  return (
    <>
      {head}
      <div className="agent-start grow-col">
        <div className="agent-start-title">{bot ? `${bot.name} ile ne yapmak istersiniz?` : `${info.name} ile ne yapmak istersiniz?`}</div>
        {bot?.identity && <div className="muted tiny">{bot.identity}</div>}
        <div className="muted tiny">Ajan <span className="mono">{homeDir(ws.path)}</span> klasöründe çalışır; her turdan önce ve sonra geri alma noktası alınır. {yolo ? "YOLO açık: izin sormaz." : "İzin isteyen komutlar reddedilir; dosya düzenlemeleri serbest. Tam onay akışı için terminal modunu kullanın."}</div>
        {err && <div className="err">{err}</div>}
      </div>
      <Composer
        autoFocus
        workspaceId={ws.id}
        model={`cli:${agent}`}
        placeholder={`${info.name}'a talimat verin… (Enter ile gönder, @ ile dosya)`}
        onSend={async (text) => {
          setErr(null);
          try {
            const r = await api.createRun(ws.id, text, `cli:${agent}`, yolo);
            setFresh(false);
            setCurrent(r.id);
            await s.refresh();
          } catch (e) { setErr(String(e)); }
        }}
      />
    </>
  );
}
