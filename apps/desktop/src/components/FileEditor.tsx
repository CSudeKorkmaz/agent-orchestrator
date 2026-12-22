import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api } from "../api/client";
import type { FileContent } from "../api/protocol";
import { useStore } from "../state/store";
import { Icon } from "./icons";
import { OpenInButton } from "./OpenIn";
import { workspaceStatus } from "./Sidebar";

/* ── Unsaved edits: kept outside the component (and on disk) so closing a tab,
      switching workspace or restarting the app loses nothing. ── */

interface Draft { text: string; version: string }
const KEY = "ade.drafts";
let drafts: Record<string, Draft> = (() => {
  try { return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Draft>; } catch { return {}; }
})();
const subs = new Set<() => void>();
const id = (wid: string, path: string) => `${wid}:${path}`;

function put(k: string, d: Draft | null) {
  drafts = { ...drafts };
  if (d) drafts[k] = d; else delete drafts[k];
  try { localStorage.setItem(KEY, JSON.stringify(drafts)); } catch { /* too big for storage: stays in memory */ }
  subs.forEach((f) => f());
}
const useDrafts = () => useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => drafts);

export function useDirty(wid: string): (path: string) => boolean {
  const d = useDrafts();
  return (path) => !!d[id(wid, path)];
}
export const dropDraft = (wid: string, path: string) => put(id(wid, path), null);
/** Follows a rename: `from` may be a file or a folder. */
export function moveDrafts(wid: string, from: string, to: string | null) {
  for (const k of Object.keys(drafts)) {
    const p = k.startsWith(`${wid}:`) ? k.slice(wid.length + 1) : null;
    if (p === null || (p !== from && !p.startsWith(`${from}/`))) continue;
    const d = drafts[k];
    put(k, null);
    if (to !== null) put(id(wid, to + p.slice(from.length)), d);
  }
}

/** Textareas turn CRLF into LF; the file's own line ending is put back on save. */
const eolOf = (t: string): "\n" | "\r\n" | "mixed" => {
  const crlf = (t.match(/\r\n/g) ?? []).length;
  const lf = (t.match(/\n/g) ?? []).length - crlf;
  return crlf && lf ? "mixed" : /\r(?!\n)/.test(t) ? "mixed" : crlf ? "\r\n" : "\n";
};

const indentOf = (t: string) => {
  const m = t.match(/^(\t| {2,8})(?=\S)/m)?.[1];
  return !m ? "  " : m === "\t" ? "\t" : m.length >= 4 ? "    " : "  ";
};

export async function saveDraft(wid: string, path: string, content: string, version: string | null) {
  const r = await api.saveFile(wid, path, content, version);
  dropDraft(wid, path);
  return r.version;
}

export default function FileEditor({ workspaceId, path, goto }: { workspaceId: string; path: string; goto?: { line: number; n: number } }) {
  const s = useStore();
  const [f, setF] = useState<FileContent | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const scroll = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const k = id(workspaceId, path);
  const draft = useDrafts()[k];

  const load = useCallback(() => {
    api.readFile(workspaceId, path).then((x) => { setF(x); setErr(null); }).catch((e) => setErr(String(e)));
  }, [workspaceId, path]);
  useEffect(() => { load(); }, [load]);
  // Agents change files: read again when a turn ends and when the window comes back.
  const pulse = `${workspaceStatus(s.runs.filter((r) => r.workspace_id === workspaceId))}|${s.agentTerms[workspaceId]?.status ?? ""}`;
  useEffect(() => { load(); }, [pulse]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  const eol = useMemo(() => (f ? eolOf(f.content) : "\n"), [f]);
  const disk = useMemo(() => (f?.content ?? "").replace(/\r\n/g, "\n"), [f]);
  const canEdit = !!f?.editable && eol !== "mixed";
  const text = canEdit && draft ? draft.text : disk;
  const dirty = canEdit && !!draft;
  const conflict = dirty && !!f && draft.version !== f.version;
  const lines = useMemo(() => text.split("\n").length, [text]);
  const numbers = useMemo(() => Array.from({ length: lines }, (_, i) => i + 1).join("\n"), [lines]);

  const change = (t: string) => {
    if (!f) return;
    put(k, t === disk && (!draft || draft.version === f.version) ? null : { text: t, version: draft?.version ?? f.version });
  };
  const save = async (force = false) => {
    if (!f || !draft || saving) return;
    setSaving(true);
    setErr(null);
    try {
      const content = eol === "\r\n" ? draft.text.replace(/\n/g, "\r\n") : draft.text;
      const version = await saveDraft(workspaceId, path, content, force ? null : draft.version);
      setF({ ...f, content, version, size: new TextEncoder().encode(content).length });
    } catch (e) {
      if (String(e).includes("changed-on-disk")) load(); // shows the conflict bar
      else setErr(`Kaydedilemedi: ${String(e)}`);
    } finally { setSaving(false); }
  };

  const shown = useRef(0);
  useLayoutEffect(() => {
    const box = scroll.current, a = area.current;
    if (!goto || !f || !box || !a || shown.current === goto.n || !box.offsetParent) return;
    shown.current = goto.n;
    const all = text.split("\n");
    const line = Math.min(goto.line, all.length);
    const start = all.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
    a.focus({ preventScroll: true });
    a.setSelectionRange(start, start + all[line - 1].length);
    box.scrollTop = Math.max(0, ((line - 1) * a.scrollHeight) / all.length - box.clientHeight / 3);
  });

  const readOnlyWhy = !f || canEdit ? "" : f.binary ? "" : f.truncated ? "dosya büyük, salt okunur" : eol === "mixed" ? "karışık satır sonları, salt okunur" : "UTF-8 değil, salt okunur";

  return (
    <>
      <div className="pane-head">
        <Icon name="file" size={12} /> <span className="mono ellipsis" title={path}>{path}</span>
        {dirty && <span className="dirty-dot" title="Kaydedilmemiş değişiklik" />}
        <span className="grow" />
        {f && <span className="muted tiny nowrap">{f.size < 1024 ? `${f.size} B` : `${(f.size / 1024).toFixed(1)} KB`}{readOnlyWhy && ` · ${readOnlyWhy}`}</span>}
        {dirty && !conflict && <>
          <button className="btn ghost sm" onClick={() => put(k, null)}>Vazgeç</button>
          <button className="btn primary sm" disabled={saving} onClick={() => save()} title="Ctrl+S">{saving ? "…" : "Kaydet"}</button>
        </>}
        <OpenInButton target={{ workspace_id: workspaceId, file: path }} />
        <button className="link tiny" title="Diskten yeniden oku" onClick={load}><Icon name="refresh" size={12} /></button>
      </div>
      {conflict && (
        <div className="ask-bar">
          <Icon name="alert" size={13} />
          <span className="grow">Bu dosya siz düzenlerken diskte değişti (belki ajan değiştirdi).</span>
          <button className="btn sm" onClick={() => put(k, null)}>Diskteki hâlini al</button>
          <button className="btn danger sm" disabled={saving} onClick={() => save(true)}>Benimkini üzerine yaz</button>
        </div>
      )}
      {err && <div className="err">{err}</div>}
      {f?.binary && <div className="empty sm">İkili dosya; önizleme yok.</div>}
      {f && !f.binary && (
        <div className="ed-scroll" ref={scroll}>
          <pre className="ed-gut" aria-hidden>{numbers}</pre>
          <div className="ed-wrap">
            <pre className="ed-ghost" aria-hidden>{text}{"\n"}</pre>
            <textarea
              ref={area} className="ed-text" value={text} readOnly={!canEdit} spellCheck={false} wrap="off" aria-label={path}
              autoCapitalize="off" autoCorrect="off"
              onChange={(e) => change(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); if (!conflict) save(); }
                if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && canEdit) {
                  e.preventDefault();
                  document.execCommand("insertText", false, indentOf(disk)); // keeps undo working
                }
              }}
            />
          </div>
        </div>
      )}
      {f?.truncated && <div className="muted tiny pad">İlk 512 KB gösteriliyor.</div>}
    </>
  );
}
