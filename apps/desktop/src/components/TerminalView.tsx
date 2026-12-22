import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { wsUrl } from "../api/client";
import { copyText } from "./BotDialogs";
import { Icon } from "./icons";
import { getSettings, terminalTheme, useSettings } from "../state/settings";

/** Fixed position for a context menu, kept inside the window; undoes the interface scale. */
export function menuAt(e: { clientX: number; clientY: number }, w = 230, h = 330) {
  const z = getSettings().uiZoom / 100;
  return { x: Math.max(4, Math.min(e.clientX / z, window.innerWidth / z - w)), y: Math.max(4, Math.min(e.clientY / z, window.innerHeight / z - h)) };
}

/**
 * Remote shell in the workspace worktree. The shell lives on the server: closing
 * this panel, the app or the VPN only detaches, and reattaching replays the
 * recent output. Reconnects on its own with backoff.
 */
export default function TerminalView({ workspaceId, kind = "shell", title, bare, onExit, onSplit, onClose }: {
  workspaceId: string;
  /** "shell" (the workspace shell), "shell-2"… (extra shells) or "agent" (the CLI agent's terminal). */
  kind?: string;
  /** Shown in the header instead of the default text. */
  title?: React.ReactNode;
  /** No header row (the parent pane draws one). */
  bare?: boolean;
  onExit?: () => void;
  /** Offered in the right-click menu. */
  onSplit?: (dir: "row" | "col") => void;
  onClose?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const st = useSettings();
  const theme = st.theme;
  const termRef = useRef<Terminal | null>(null);
  const sock = useRef<WebSocket | null>(null);
  const search = useRef<SearchAddon | null>(null);
  const [find, setFind] = useState<string | null>(null);
  const [found, setFound] = useState<{ i: number; n: number } | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [state, setState] = useState<"connecting" | "open" | "retrying">("connecting");

  useEffect(() => {
    const cfg = getSettings();
    const term = new Terminal({
      fontFamily: cfg.termFontFamily,
      fontSize: cfg.termFontSize,
      lineHeight: cfg.termLineHeight,
      cursorStyle: cfg.termCursor,
      cursorBlink: cfg.termBlink,
      scrollback: cfg.termScrollback,
      theme: terminalTheme(),
      allowProposedApi: true,
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
    const sa = new SearchAddon();
    term.loadAddon(sa);
    search.current = sa;
    sa.onDidChangeResults((r) => setFound({ i: r.resultIndex + 1, n: r.resultCount }));
    // Returning false hands the key to the app instead of the shell.
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || !(e.ctrlKey || e.metaKey) || e.altKey) return true;
      const k = e.key.toLowerCase();
      if (e.shiftKey && k === "f") { e.preventDefault(); setFind((x) => x ?? ""); return false; }
      if (e.shiftKey && k === "c") { e.preventDefault(); copySelection(); return false; }
      if (e.shiftKey && k === "v") return false; // the browser's own paste
      return !((e.shiftKey && k === "w") || k === "+" || k === "=" || k === "0");
    });
    term.open(host.current!);
    try { fit.fit(); } catch { /* hidden */ }

    let disposed = false;
    let delay = 500;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enc = new TextEncoder();
    const sendResize = () => {
      const ws = sock.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
    };

    const connect = async () => {
      if (disposed) return;
      setState((s) => (s === "open" ? "retrying" : s));
      try {
        const url = await wsUrl(`/v1/workspaces/${workspaceId}/pty?kind=${encodeURIComponent(kind)}`);
        if (disposed) return;
        const ws = new WebSocket(url);
        ws.binaryType = "arraybuffer";
        sock.current = ws;
        let first = true;
        ws.onopen = () => { delay = 500; setState("open"); sendResize(); if (host.current?.offsetParent) term.focus(); };
        ws.onmessage = (m) => {
          // The first frame is the server-side scrollback; start from a clean screen.
          if (first) { first = false; term.reset(); }
          term.write(typeof m.data === "string" ? m.data : new Uint8Array(m.data as ArrayBuffer));
        };
        ws.onclose = (ev) => {
          if (disposed) return;
          // 409: no agent running in this workspace (it was stopped elsewhere).
          if (kind === "agent" && ev.code !== 1000 && first) { onExit?.(); }
          setState("retrying");
          schedule();
        };
      } catch {
        setState("retrying");
        schedule();
      }
    };
    const schedule = () => { timer = setTimeout(connect, delay); delay = Math.min(delay * 2, 8000); };
    connect();

    const sub = term.onData((d) => { const ws = sock.current; if (ws?.readyState === WebSocket.OPEN) ws.send(enc.encode(d)); });
    const ro = new ResizeObserver(() => { try { fit.fit(); sendResize(); } catch { /* hidden */ } });
    ro.observe(host.current!);
    const refit = () => { try { fit.fit(); sendResize(); } catch { /* hidden */ } };
    host.current!.addEventListener("ade-refit", refit);

    return () => { disposed = true; clearTimeout(timer); ro.disconnect(); sub.dispose(); sock.current?.close(); term.element?.remove(); setTimeout(() => term.dispose(), 0); }; // xterm still has a layout step queued right after open()
  }, [workspaceId, kind]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = terminalTheme();
  }, [theme]);

  // Terminal settings apply to open terminals right away.
  useEffect(() => {
    const t = termRef.current;
    if (!t) return;
    t.options.fontFamily = st.termFontFamily;
    t.options.fontSize = st.termFontSize;
    t.options.lineHeight = st.termLineHeight;
    t.options.cursorStyle = st.termCursor;
    t.options.cursorBlink = st.termBlink;
    t.options.scrollback = st.termScrollback;
    host.current?.dispatchEvent(new Event("ade-refit"));
  }, [st.termFontFamily, st.termFontSize, st.termLineHeight, st.termCursor, st.termBlink, st.termScrollback]);

  const copySelection = () => {
    const t = termRef.current?.getSelection();
    if (t) copyText(t);
  };
  const paste = async () => {
    try { termRef.current?.paste(await navigator.clipboard.readText()); } catch { /* not allowed: Ctrl+Shift+V still works */ }
    termRef.current?.focus();
  };
  const step = (dir: 1 | -1, q = find ?? "", incremental = false) => {
    const o = { incremental, decorations: { matchOverviewRuler: "#e2b340", activeMatchColorOverviewRuler: "#7c8cff", matchBackground: "#5a4a1a", activeMatchBackground: "#7c6a1f" } };
    if (!q) { search.current?.clearDecorations(); setFound(null); return; }
    if (dir === 1) search.current?.findNext(q, o); else search.current?.findPrevious(q, o);
  };
  const closeFind = () => { setFind(null); setFound(null); search.current?.clearDecorations(); termRef.current?.focus(); };
  useEffect(() => {
    if (!menu) return;
    const f = () => setMenu(null);
    window.addEventListener("click", f);
    window.addEventListener("blur", f);
    return () => { window.removeEventListener("click", f); window.removeEventListener("blur", f); };
  }, [menu]);

  const restart = () => sock.current?.readyState === WebSocket.OPEN && sock.current.send(JSON.stringify({ type: "restart" }));

  return (
    <div className={`terminal-wrap ${bare ? "bare" : ""}`}>
      {!bare && (
        <div className="row">
          <span className={`dotc ${state === "open" ? "ok" : "wait"}`} />
          <span className="muted tiny grow ellipsis">
            {state !== "open" ? (state === "connecting" ? "Bağlanıyor…" : "Bağlantı koptu, yeniden bağlanılıyor… (terminal arka planda çalışmaya devam ediyor)")
              : title ?? "Terminal · paneli kapatsanız da arka planda çalışmaya devam eder"}
          </span>
          <button className="link tiny" title="Terminali kapatıp yenisini başlat" onClick={restart} disabled={state !== "open"}>
            <Icon name="refresh" size={11} /> Yeniden başlat
          </button>
        </div>
      )}
      {find !== null && (
        <div className="term-find">
          <Icon name="search" size={12} />
          <input autoFocus value={find} placeholder="Terminalde ara" onChange={(e) => { setFind(e.target.value); step(1, e.target.value, true); }}
            onKeyDown={(e) => { if (e.key === "Escape") closeFind(); if (e.key === "Enter") step(e.shiftKey ? -1 : 1); }} />
          <span className="muted tiny nowrap">{find && found ? (found.n ? `${found.i}/${found.n}` : "yok") : ""}</span>
          <button className="ibtn" title="Önceki (Shift+Enter)" onClick={() => step(-1)}><Icon name="chevronUp" size={13} /></button>
          <button className="ibtn" title="Sonraki (Enter)" onClick={() => step(1)}><Icon name="chevronDown" size={13} /></button>
          <button className="ibtn" title="Kapat (Esc)" onClick={closeFind}><Icon name="x" size={12} /></button>
        </div>
      )}
      <div className="terminal" ref={host} onContextMenu={(e) => { e.preventDefault(); setMenu(menuAt(e)); }} />
      {menu && (
        <div className="ws-menu ctx-menu" style={{ left: menu.x, top: menu.y }}>
          <button className="menu-item" disabled={!termRef.current?.hasSelection()} onClick={copySelection}>Kopyala <kbd>Ctrl Shift C</kbd></button>
          <button className="menu-item" onClick={paste}>Yapıştır <kbd>Ctrl Shift V</kbd></button>
          <button className="menu-item" onClick={() => termRef.current?.selectAll()}>Tümünü seç</button>
          <button className="menu-item" onClick={() => setFind("")}>Ara… <kbd>Ctrl Shift F</kbd></button>
          <div className="am-sep" />
          <button className="menu-item" onClick={() => termRef.current?.clear()}>Ekranı temizle</button>
          {kind !== "agent" && <button className="menu-item" onClick={restart}>Yeniden başlat</button>}
          {onSplit && <button className="menu-item" onClick={() => onSplit("row")}>Sağa böl</button>}
          {onSplit && <button className="menu-item" onClick={() => onSplit("col")}>Aşağı böl</button>}
          {onClose && <button className="menu-item danger" onClick={onClose}>Bu terminali kapat</button>}
        </div>
      )}
    </div>
  );
}
