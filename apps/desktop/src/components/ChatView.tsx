import { getSettings } from "../state/settings";
import { useEffect, useMemo, useRef, useState } from "react";
import { api, followRun } from "../api/client";
import type { ApprovalMode, DesignPick, Run, RunEvent } from "../api/protocol";
import { TERMINAL } from "../api/protocol";
import { fmtTokens, modelName, runTitle, STATUS_TR, useStore } from "../state/store";
import { Icon } from "./icons";
import type { IconName } from "./icons";
import StatusDot from "./StatusDot";
import TerminalView from "./TerminalView";

type Ev<T extends RunEvent["type"]> = Extract<RunEvent, { type: T }>;

type Item =
  | { k: "text"; ev: Ev<"assistant_text"> }
  | { k: "tool"; call: Ev<"tool_call">; result?: Ev<"tool_result">; approval?: Ev<"approval_requested">; decision?: Ev<"approval_resolved"> }
  | { k: "checkpoint"; ev: Ev<"checkpoint"> }
  | { k: "error"; ev: Ev<"error"> }
  | { k: "end"; ev: Ev<"status_changed"> };

interface Turn { user?: Ev<"user_message">; items: Item[]; start?: string; end?: string }

function buildTurns(events: RunEvent[]): Turn[] {
  const turns: Turn[] = [];
  const tools = new Map<string, Extract<Item, { k: "tool" }>>();
  const byApproval = new Map<string, Extract<Item, { k: "tool" }>>();
  let cur: Turn = { items: [] };
  for (const e of events) {
    if (e.type === "user_message") {
      if (cur.user || cur.items.length) turns.push(cur);
      cur = { user: e, items: [], start: e.ts };
      continue;
    }
    cur.end = e.ts;
    switch (e.type) {
      case "assistant_text": cur.items.push({ k: "text", ev: e }); break;
      case "tool_call": { const t = { k: "tool" as const, call: e }; tools.set(e.call_id, t); cur.items.push(t); break; }
      case "tool_result": { const t = tools.get(e.call_id); if (t) t.result = e; break; }
      case "approval_requested": { const t = tools.get(e.call_id); if (t) { t.approval = e; byApproval.set(e.approval_id, t); } break; }
      case "approval_resolved": { const t = byApproval.get(e.approval_id); if (t) t.decision = e; break; }
      case "checkpoint": cur.items.push({ k: "checkpoint", ev: e }); break;
      case "error": cur.items.push({ k: "error", ev: e }); break;
      case "status_changed": if (TERMINAL.includes(e.status)) cur.items.push({ k: "end", ev: e }); break;
    }
  }
  if (cur.user || cur.items.length) turns.push(cur);
  return turns;
}

const TOOL_META: Record<string, { icon: IconName; verb: string }> = {
  list_dir: { icon: "folder", verb: "Listeledi" },
  read_file: { icon: "file", verb: "Okudu" },
  search_code: { icon: "search", verb: "Aradı" },
  write_file: { icon: "edit", verb: "Yazdı" },
  edit_file: { icon: "edit", verb: "Düzenledi" },
  run_command: { icon: "terminal", verb: "Çalıştırdı" },
  run_tests: { icon: "play", verb: "Testleri çalıştırdı" },
};

/** CLI agents name their tools differently (Claude Code, Codex, Cursor, OpenCode, Gemini). */
function cliMeta(name: string): { icon: IconName; verb: string } | undefined {
  const n = name.toLowerCase().replace(/[^a-z]/g, "");
  if (["read", "readfile", "view", "cat"].includes(n)) return { icon: "file", verb: "Okudu" };
  if (["write", "writefile", "create", "createfile"].includes(n)) return { icon: "edit", verb: "Yazdı" };
  if (["edit", "multiedit", "editfile", "replace", "patch", "applypatch", "strreplace", "notebookedit"].includes(n)) return { icon: "edit", verb: "Düzenledi" };
  if (["bash", "shell", "runshellcommand", "command", "exec", "runterminalcmd"].includes(n)) return { icon: "terminal", verb: "Çalıştırdı" };
  if (["grep", "glob", "search", "find", "codebasesearch", "searchfilecontent", "ripgrep"].includes(n)) return { icon: "search", verb: "Aradı" };
  if (["ls", "list", "listdir", "listdirectory"].includes(n)) return { icon: "folder", verb: "Listeledi" };
  if (["todowrite", "todoread", "todo", "updatetodos"].includes(n)) return { icon: "tasks", verb: "Plan güncelledi" };
  if (["webfetch", "websearch", "fetch", "googlewebsearch"].includes(n)) return { icon: "globe", verb: "Web'e baktı" };
  if (["task", "agent"].includes(n)) return { icon: "bot", verb: "Alt ajan çalıştırdı" };
  return undefined;
}

function toolLabel(name: string, input: unknown) {
  const o = (input ?? {}) as Record<string, unknown>;
  const meta = TOOL_META[name] ?? cliMeta(name) ?? { icon: "zap" as IconName, verb: name.startsWith("mcp__") ? `MCP · ${name.split("__").slice(1).join(" › ")}` : name };
  const str = (...ks: string[]) => ks.map((k) => o[k]).find((v) => typeof v === "string") as string | undefined;
  const cmd = Array.isArray(o.command) ? (o.command as string[]).join(" ") : str("command", "cmd");
  const path = str("path", "file_path", "filePath", "absolute_path", "notebook_path", "target_file");
  const target = cmd ?? path ?? (str("pattern", "query") ? `"${str("pattern", "query")}"` : str("url", "description") ?? "");
  // Line counts as git counts them (a trailing newline does not start a new line).
  const lines = (t: string) => (t === "" ? 0 : t.replace(/\n$/, "").split("\n").length);
  let delta: [number, number] | null = null;
  if (name === "write_file" && typeof o.content === "string") delta = [lines(o.content), 0];
  if (name === "edit_file" && typeof o.new_text === "string" && typeof o.old_text === "string")
    delta = [lines(o.new_text), lines(o.old_text)];
  return { ...meta, target, delta };
}

const secs = (a?: string, b?: string) => (a && b ? Math.max(1, Math.round((+new Date(b) - +new Date(a)) / 1000)) : 0);

export default function ChatView({ runId, embedded }: { runId: string; embedded?: boolean }) {
  const s = useStore();
  const [run, setRun] = useState<Run | null>(null);
  const [events, setEvents] = useState<RunEvent[]>([]);
  const [live, setLive] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const split = s.chatSplit && !embedded;
  const setSplit = s.setChatSplit;
  const stick = useRef(true);

  useEffect(() => {
    api.run(runId).then(setRun).catch((e) => setErr(String(e)));
    return followRun(
      runId,
      (ev) => {
        setEvents((es) => [...es, ev]);
        if (ev.type === "status_changed") { setRun((r) => (r ? { ...r, status: ev.status } : r)); s.refresh(); }
      },
      setLive,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [events.length]);

  const turns = useMemo(() => buildTurns(events), [events]);
  const tokens = useMemo(() => events.reduce((a, e) => (e.type === "usage" ? [a[0] + e.input_tokens, a[1] + e.output_tokens] : a), [0, 0]), [events]);
  const meta = s.runs.find((r) => r.id === runId);
  const ws = meta ? s.workspaceById(meta.workspace_id) : undefined;
  const project = meta ? s.projectById(meta.project_id) : undefined;
  const status = run?.status;
  const done = status ? TERMINAL.includes(status) : false;

  const act = async (f: () => Promise<unknown>) => { setErr(null); try { await f(); } catch (e) { setErr(String(e)); } };

  return (
    <div className={`chat-wrap ${split && ws ? "split" : ""}`}>
    <div className="chat">
      {!embedded && <header className="chat-head">
        <div className="grow">
          <div className="chat-title">{run ? runTitle(run.prompt) : "…"}</div>
          <div className="muted tiny">
            {meta?.project_name} · {ws?.name ?? meta?.workspace_name} · <span className="mono">{ws?.branch}</span>
          </div>
        </div>
        <span className="muted tiny tok-label" title="Bu görevde kullanılan token">{fmtTokens(tokens[0])} giriş · {fmtTokens(tokens[1])} çıkış</span>
        {ws && (
          <button className="btn ghost sm" title="Bu workspace'in değişikliklerini incele" onClick={() => s.open({ kind: "diff", workspaceId: ws.id })}>
            <Icon name="diff" size={13} /> Farklar
          </button>
        )}
        {ws && !ws.archived && (
          <button className={`btn ghost sm ${split ? "on" : ""}`} title="Sohbetin yanında terminali aç/kapat" onClick={() => setSplit(!split)}>
            <Icon name="terminal" size={13} /> Terminal
          </button>
        )}
        {status && <span className={`pill st-${status}`}><StatusDot status={status} size={8} /> {STATUS_TR[status]}</span>}
        <span className={`live ${live ? "on" : ""}`} title={live ? "Canlı" : "Yeniden bağlanıyor — ajan sunucuda çalışmaya devam ediyor"} />
      </header>}

      <div className="chat-scroll" ref={scroller} onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
      }}>
        <div className="chat-col">
          {turns.map((t, i) => (
            <TurnView key={i} turn={t} finished={i < turns.length - 1 || done} runActive={!done}
              onDecide={(id, ok, note) => act(() => api.decide(id, ok, note))}
              onRestore={(cpId) => act(async () => { await api.restore(cpId); s.refresh(); })}
              canRestore={done}
            />
          ))}
          {!done && status && status !== "awaiting_approval" && (
            <div className="working"><span className="spin" /> {status === "executing" ? "Araç çalışıyor…" : "Düşünüyor…"}</div>
          )}
          {err && <div className="err">{err}</div>}
        </div>
      </div>

      <Composer
        disabled={!done}
        running={!done}
        model={run?.model}
        workspaceId={meta?.workspace_id}
        approvalMode={run?.model.startsWith("cli:") ? undefined : project?.approval_mode}
        placeholder={done ? "Devam talimatı verin… (Enter ile gönder)" : "Ajan çalışıyor — bitince devam talimatı verebilirsiniz"}
        onSend={(text) => act(async () => { await api.followUp(runId, text); setRun((r) => (r ? { ...r, status: "queued" } : r)); s.refresh(); })}
        onStop={() => act(() => api.cancel(runId))}
      />
    </div>
    {split && ws && (
      <div className="chat-term">
        <TerminalView key={ws.id} workspaceId={ws.id} />
      </div>
    )}
    </div>
  );
}

function TurnView({ turn, finished, runActive, onDecide, onRestore, canRestore }: {
  turn: Turn; finished: boolean; runActive: boolean; canRestore: boolean;
  onDecide: (approvalId: string, ok: boolean, note?: string) => void;
  onRestore: (checkpointId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  // In a finished turn, the last assistant message is the answer; the rest is the work log.
  const lastText = finished ? [...turn.items].reverse().find((i) => i.k === "text") : undefined;
  const work = turn.items.filter((i) => i !== lastText && i.k !== "end");
  const end = turn.items.find((i) => i.k === "end") as Extract<Item, { k: "end" }> | undefined;
  const steps = work.filter((i) => i.k === "tool").length;
  const collapsible = finished && work.length > 0;

  return (
    <div className="turn">
      {turn.user && <div className="bubble-user">{turn.user.text}</div>}
      {collapsible && (
        <button className="worked" onClick={() => setOpen(!open)}>
          {steps > 0 ? `${secs(turn.start, turn.end)} sn çalıştı · ${steps} adım` : "Ayrıntılar"}
          <Icon name={open ? "chevronDown" : "chevronRight"} size={13} />
        </button>
      )}
      {(!collapsible || open) && (
        <div className={collapsible ? "worklog" : ""}>
          {work.map((it, i) => <ItemView key={i} it={it} onDecide={onDecide} onRestore={onRestore} canRestore={canRestore} runActive={runActive} />)}
        </div>
      )}
      {lastText && <div className="answer">{lastText.ev.text}</div>}
      {end && <div className={`end-line st-${end.ev.status}`}>{end.ev.status === "completed" ? "✓ Görev tamamlandı" : end.ev.status === "cancelled" ? "Görev durduruldu" : "Görev hatayla bitti"}</div>}
    </div>
  );
}

function ItemView({ it, onDecide, onRestore, canRestore, runActive }: {
  it: Item; runActive: boolean; canRestore: boolean;
  onDecide: (approvalId: string, ok: boolean, note?: string) => void; onRestore: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  switch (it.k) {
    case "text":
      return <div className="agent-text">{it.ev.text}</div>;
    case "error":
      return <div className="err">{it.ev.message}</div>;
    case "checkpoint":
      return (
        <div className="cp-line">
          <Icon name="history" size={13} /> Kayıt noktası · adım {it.ev.step}
          <span className="mono muted">{it.ev.commit.slice(0, 7)}</span>
          {canRestore && <button className="link" onClick={() => onRestore(it.ev.checkpoint_id)}>Bu noktaya geri dön</button>}
        </div>
      );
    case "end":
      return null;
    case "tool": {
      const l = toolLabel(it.call.name, it.call.input);
      const pending = it.approval && !it.decision;
      const running = !it.result && !pending && runActive;
      return (
        <div className={`tool-line ${it.result?.is_error ? "bad" : ""}`}>
          <button className="tool-sum" onClick={() => setOpen(!open)}>
            {running ? <span className="spin sm" /> : <Icon name={l.icon} size={13} />}
            <span className="verb">{l.verb}</span>
            <span className="mono target ellipsis">{l.target}</span>
            {l.delta && <span className="delta"><span className="add">+{l.delta[0]}</span>{l.delta[1] > 0 && <span className="del"> −{l.delta[1]}</span>}</span>}
            {it.decision && <span className={`mini ${it.decision.approved ? "ok" : "no"}`}>{it.decision.approved ? "onaylandı" : "reddedildi"}</span>}
            {it.result?.is_error && <span className="mini no">hata</span>}
          </button>
          {open && (
            <div className="tool-detail">
              <pre>{JSON.stringify(it.call.input, null, 2)}</pre>
              {it.result && <pre className="out">{it.result.output}</pre>}
            </div>
          )}
          {pending && it.approval && <ApprovalCard ev={it.approval} onDecide={onDecide} />}
        </div>
      );
    }
  }
}

function ApprovalCard({ ev, onDecide }: { ev: Ev<"approval_requested">; onDecide: (id: string, ok: boolean, note?: string) => void }) {
  const [note, setNote] = useState("");
  const o = (ev.input ?? {}) as Record<string, unknown>;
  const what = ev.name === "run_command" ? "Ajan şu komutu çalıştırmak istiyor"
    : ev.name.startsWith("mcp__") ? "Ajan harici bir araç kullanmak istiyor"
    : "Ajan bir dosyayı değiştirmek istiyor";
  const body = typeof o.command === "string" ? o.command : JSON.stringify(ev.input, null, 2);
  return (
    <div className="approval-card">
      <div className="ap-head"><Icon name="shield" size={15} /> <strong>{what}</strong></div>
      <pre className="ap-code">{body}</pre>
      <div className="muted tiny">Neden onay isteniyor: {ev.reason}</div>
      <div className="ap-actions">
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Not ekle (reddederseniz ajana iletilir)" />
        <button className="btn ghost danger" onClick={() => onDecide(ev.approval_id, false, note)}>Reddet</button>
        <button className="btn primary" onClick={() => onDecide(ev.approval_id, true, note)}><Icon name="check" size={14} /> Onayla</button>
      </div>
    </div>
  );
}

const MODE_TR: Record<ApprovalMode, string> = {
  always: "Her değişiklik onaylı",
  risky: "Riskli işlemler onaylı",
  never: "Onaysız (tam yetki)",
};

// Design-mode picks waiting to be sent, per workspace (survive tab switches).
const pendingPicks: Record<string, DesignPick[]> = {};
const seenPick: Record<string, number> = {};

function pickContext(p: DesignPick) {
  const styles = Object.entries(p.styles).map(([k, v]) => `  ${k}: ${v};`).join("\n");
  return [
    `Tasarım modunda seçilen öğe — sayfa \`${p.page_url}\`, seçici \`${p.selector}\` (${Math.round(p.rect[2])}×${Math.round(p.rect[3])} px):`,
    "```html", p.html, "```",
    styles && `Hesaplanan stiller:\n\`\`\`css\n${styles}\n\`\`\``,
  ].filter(Boolean).join("\n");
}

export function Composer({ disabled, running, model, models, onModel, approvalMode, placeholder, onSend, onStop, autoFocus, workspaceId, extra }: {
  disabled?: boolean; running?: boolean; model?: string; models?: { id: string; display_name: string; external: boolean }[];
  onModel?: (m: string) => void; approvalMode?: ApprovalMode; placeholder: string;
  onSend: (text: string) => void; onStop?: () => void; autoFocus?: boolean;
  /** Enables @-mentions of files in this workspace. */
  workspaceId?: string;
  /** Extra controls placed before the model picker. */
  extra?: React.ReactNode;
}) {
  const s = useStore();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<string[] | null>(null);
  const [, bump] = useState(0);
  const watching = !!workspaceId && s.previewed.includes(workspaceId);
  useEffect(() => {
    if (!watching || !workspaceId) return;
    let stop = false;
    const poll = async () => {
      try {
        const got = await api.designPicks(workspaceId, seenPick[workspaceId] ?? 0);
        if (stop || got.length === 0) return;
        seenPick[workspaceId] = got[got.length - 1].id;
        pendingPicks[workspaceId] = [...(pendingPicks[workspaceId] ?? []), ...got].slice(-5);
        bump((n) => n + 1);
      } catch { /* server offline: try again */ }
    };
    poll();
    const t = setInterval(poll, 2000);
    return () => { stop = true; clearInterval(t); };
  }, [watching, workspaceId]);
  const picks = workspaceId ? pendingPicks[workspaceId] ?? [] : [];
  const dropPick = (id: number) => { pendingPicks[workspaceId!] = picks.filter((p) => p.id !== id); bump((n) => n + 1); };
  const [mention, setMention] = useState<{ q: string; at: number } | null>(null);
  const [mi, setMi] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);

  const matches = useMemo(() => {
    if (!mention || !files) return [];
    const q = mention.q.toLowerCase();
    const scored = files
      .map((f) => ({ f, i: f.toLowerCase().indexOf(q), base: f.split("/").pop()!.toLowerCase().startsWith(q) }))
      .filter((x) => x.i >= 0)
      .sort((a, b) => Number(b.base) - Number(a.base) || a.f.length - b.f.length);
    return scored.slice(0, 8).map((x) => x.f);
  }, [mention, files]);

  const onChange = (v: string, caret: number) => {
    setText(v);
    const m = workspaceId ? v.slice(0, caret).match(/(?:^|\s)@([\w./-]*)$/) : null;
    if (m) {
      setMention({ q: m[1], at: caret - m[1].length - 1 });
      setMi(0);
      if (!files) api.files(workspaceId!).then(setFiles).catch(() => setFiles([]));
    } else setMention(null);
  };
  const pick = (f: string) => {
    if (!mention) return;
    const end = mention.at + 1 + mention.q.length;
    const v = `${text.slice(0, mention.at)}@${f} ${text.slice(end)}`;
    setText(v);
    setMention(null);
    requestAnimationFrame(() => { const p = mention.at + f.length + 2; ta.current?.setSelectionRange(p, p); ta.current?.focus(); });
  };
  const send = () => {
    if ((!text.trim() && picks.length === 0) || disabled) return;
    const mentioned = Array.from(new Set(Array.from(text.matchAll(/(?:^|\s)@([\w./-]+)/g)).map((m) => m[1])))
      .filter((f) => !files || files.includes(f));
    const ctx = mentioned.length ? `\n\nİlgili dosyalar (önce bunları oku): ${mentioned.join(", ")}` : "";
    const design = picks.length ? `\n\n${picks.map(pickContext).join("\n\n")}` : "";
    onSend((text.trim() + ctx + design).trim());
    if (workspaceId) pendingPicks[workspaceId] = [];
    setText("");
    setMention(null);
  };
  const modelLabel = model ? modelName(s, model) : "";
  return (
    <div className="composer-wrap">
      <div className={`composer ${disabled ? "dis" : ""}`}>
        {mention && matches.length > 0 && (
          <div className="mention-pop">
            {matches.map((f, i) => (
              <button key={f} className={`mention-item ${i === mi ? "on" : ""}`} onMouseDown={(e) => { e.preventDefault(); pick(f); }}>
                <Icon name="file" size={12} /> <span className="mono">{f.split("/").pop()}</span>
                <span className="muted tiny ellipsis">{f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ""}</span>
              </button>
            ))}
          </div>
        )}
        {picks.length > 0 && (
          <div className="pick-chips">
            {picks.map((p) => (
              <span key={p.id} className="pick-chip" title={`${p.page_url}\n${p.selector}\n\n${p.html.slice(0, 400)}`}>
                <Icon name="sparkle" size={11} />
                <span className="mono ellipsis">{p.selector.split(" > ").pop()}</span>
                {p.text && <span className="muted ellipsis">“{p.text.slice(0, 24)}”</span>}
                <button className="ibtn" title="Kaldır" onClick={() => dropPick(p.id)}><Icon name="x" size={10} /></button>
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={ta}
          value={text}
          disabled={disabled}
          autoFocus={autoFocus}
          rows={text.split("\n").length > 2 ? 5 : 2}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value, e.target.selectionStart)}
          onKeyDown={(e) => {
            if (mention && matches.length > 0) {
              if (e.key === "ArrowDown") { e.preventDefault(); setMi((i) => (i + 1) % matches.length); return; }
              if (e.key === "ArrowUp") { e.preventDefault(); setMi((i) => (i - 1 + matches.length) % matches.length); return; }
              if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); pick(matches[mi]); return; }
              if (e.key === "Escape") { setMention(null); return; }
            }
            if (e.key === "Enter" && !e.shiftKey) {
              const mod = e.ctrlKey || e.metaKey;
              if (getSettings().sendKey !== "mod" || mod) { e.preventDefault(); send(); }
            }
          }}
        />
        <div className="composer-bar">
          {approvalMode && (
            <span className={`chip mode-${approvalMode}`} title="Proje onay politikası (Yönetim → Projeler)">
              <Icon name="shield" size={12} /> {MODE_TR[approvalMode]}
            </span>
          )}
          {workspaceId && (
            <button className="chip chip-btn" title="Dosya ekle (@)" onClick={() => { const v = text + (text && !text.endsWith(" ") ? " @" : "@"); onChange(v, v.length); ta.current?.focus(); }}>
              <Icon name="at" size={12} /> Dosya
            </button>
          )}
          <span className="grow" />
          {extra}
          {models && onModel ? (
            <select className="model-select" value={model} onChange={(e) => onModel(e.target.value)}>
              {models.map((m) => <option key={m.id} value={m.id}>{m.display_name}{m.external ? " · harici" : ""}</option>)}
            </select>
          ) : (
            model && <span className="chip"><Icon name={model.startsWith("cli:") ? "bot" : "cpu"} size={12} /> {modelLabel}</span>
          )}
          {running && onStop ? (
            <button className="round stop" title="Ajanı durdur" onClick={onStop}><Icon name="stop" size={12} /></button>
          ) : (
            <button className="round" title="Gönder (Enter)" disabled={(!text.trim() && picks.length === 0) || disabled} onClick={send}><Icon name="send" size={15} /></button>
          )}
        </div>
      </div>
    </div>
  );
}
