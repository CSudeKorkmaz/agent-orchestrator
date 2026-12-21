import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { wsUrl } from "../api/client";
import { Icon } from "./icons";
import { terminalTheme, useSettings } from "../state/settings";

/**
 * Remote shell in the workspace worktree. The shell lives on the server: closing
 * this panel, the app or the VPN only detaches, and reattaching replays the
 * recent output. Reconnects on its own with backoff.
 */
export default function TerminalView({ workspaceId, kind = "shell", title, bare, onExit }: {
  workspaceId: string;
  /** "shell" (the workspace shell), "shell-2"… (extra shells) or "agent" (the CLI agent's terminal). */
  kind?: string;
  /** Shown in the header instead of the default text. */
  title?: React.ReactNode;
  /** No header row (the parent pane draws one). */
  bare?: boolean;
  onExit?: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const theme = useSettings().theme;
  const termRef = useRef<Terminal | null>(null);
  const sock = useRef<WebSocket | null>(null);
  const [state, setState] = useState<"connecting" | "open" | "retrying">("connecting");

  useEffect(() => {
    const term = new Terminal({
      fontFamily: "JetBrains Mono, Menlo, Consolas, monospace",
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: terminalTheme(),
      allowProposedApi: true,
    });
    termRef.current = term;
    const fit = new FitAddon();
    term.loadAddon(fit);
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
        ws.onopen = () => { delay = 500; setState("open"); sendResize(); term.focus(); };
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

    return () => { disposed = true; clearTimeout(timer); ro.disconnect(); sub.dispose(); sock.current?.close(); term.dispose(); };
  }, [workspaceId, kind]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = terminalTheme();
  }, [theme]);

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
      <div className="terminal" ref={host} />
    </div>
  );
}
