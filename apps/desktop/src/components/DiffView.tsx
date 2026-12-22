import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api/client";
import type { DiffResponse } from "../api/protocol";
import { TERMINAL } from "../api/protocol";
import type { ReviewNote } from "../state/store";
import { useStore } from "../state/store";
import { useSettings } from "../state/settings";
import { SplitToggle, pairRows } from "./PlainDiff";
import type { Pair } from "./PlainDiff";
import { Icon } from "./icons";

// ───────────────────────────── parsing ─────────────────────────────

export interface Row { t: "add" | "del" | "ctx" | "hunk"; old?: number; new?: number; text: string }
export interface FileDiff { path: string; rows: Row[]; binary: boolean }

export function parseDiff(diff: string): FileDiff[] {
  const files: FileDiff[] = [];
  let cur: FileDiff | null = null;
  let o = 0, n = 0, inHunk = false;
  for (const line of diff.split("\n")) {
    const m = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (m) { cur = { path: m[2], rows: [], binary: false }; files.push(cur); inHunk = false; continue; }
    if (!cur) continue;
    if (!inHunk) {
      if (line.startsWith("Binary files")) cur.binary = true;
      if (!line.startsWith("@@")) continue;
    }
    const h = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
    if (h) { inHunk = true; o = +h[1]; n = +h[2]; cur.rows.push({ t: "hunk", text: h[3].trim() }); continue; }
    if (line.startsWith("+")) cur.rows.push({ t: "add", new: n++, text: line.slice(1) });
    else if (line.startsWith("-")) cur.rows.push({ t: "del", old: o++, text: line.slice(1) });
    else if (line.startsWith(" ")) cur.rows.push({ t: "ctx", old: o++, new: n++, text: line.slice(1) });
  }
  return files;
}

/** One revision prompt from all unsent review notes, anchored to file and line. */
export function notesPrompt(notes: ReviewNote[]): string {
  const parts = notes.map((n, i) => {
    const where = n.line === n.endLine ? `satır ${n.line}` : `satır ${n.line}–${n.endLine}`;
    const side = n.side === "old" ? " (silinen satır)" : "";
    const quote = n.quote.split("\n").slice(0, 6).map((l) => `   > ${l}`).join("\n");
    return `${i + 1}. \`${n.file}\` ${where}${side}\n${quote}\n   Not: ${n.text}`;
  });
  return `Kod incelemesinden ${notes.length} not var. Her notu ilgili dosya ve satırda uygula; ` +
    `bitince testler varsa çalıştır ve neyi nasıl değiştirdiğini kısaca özetle.\n\n${parts.join("\n\n")}`;
}

// ───────────────────────────── view ─────────────────────────────

type Draft = { file: string; line: number; endLine: number; side: "new" | "old"; quote: string; text: string; editId?: string };

export default function DiffView({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const ws = s.workspaceById(workspaceId);
  const project = ws ? s.projectById(ws.project_id) : undefined;
  const split = useSettings().diffSplit;
  const [scope, setScope] = useState<"branch" | "uncommitted">("branch");
  const [d, setD] = useState<DiffResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [only, setOnly] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [anchor, setAnchor] = useState<{ file: string; n: number; side: "new" | "old" } | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [sendOpen, setSendOpen] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const changeIdx = useRef(-1);

  const sig = s.runs.filter((r) => r.workspace_id === workspaceId).map((r) => r.updated_at).join();
  const load = useCallback(() => {
    api.diff(workspaceId, scope).then((x) => { setD(x); setErr(null); }).catch((e) => setErr(String(e)));
  }, [workspaceId, scope]);
  useEffect(load, [load, sig]);

  const files = useMemo(() => (d ? parseDiff(d.diff) : []), [d]);
  const shown = only ? files.filter((f) => f.path === only) : files;
  const notes = s.notes.filter((n) => n.workspaceId === workspaceId);
  const open = notes.filter((n) => !n.resolved);
  const unsent = open.filter((n) => !n.sentAt);
  const aiCount = d ? Object.values(d.ai_lines).reduce((a, v) => a + v.length, 0) : 0;
  const stats = d?.files ?? [];

  const runs = s.runs.filter((r) => r.workspace_id === workspaceId);
  const lastRun = runs[0];
  const lastRunActive = !!lastRun && !TERMINAL.includes(lastRun.status);
  const models = s.modelsFor(project);

  // F7 / Shift+F7: next / previous change block.
  const jump = useCallback((dir: 1 | -1) => {
    const blocks = Array.from(body.current?.querySelectorAll<HTMLElement>("[data-change-start]") ?? []);
    if (!blocks.length) return;
    changeIdx.current = (changeIdx.current + dir + blocks.length) % blocks.length;
    blocks[changeIdx.current].scrollIntoView({ block: "center", behavior: "smooth" });
    blocks[changeIdx.current].classList.add("flash");
    setTimeout(() => blocks[changeIdx.current]?.classList.remove("flash"), 700);
  }, []);
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "F7") { e.preventDefault(); jump(e.shiftKey ? -1 : 1); } };
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [jump]);

  if (!ws) return <div className="empty">Workspace bulunamadı.</div>;

  const startNote = (f: FileDiff, row: Row, shift: boolean) => {
    const side = row.t === "del" ? "old" : "new";
    const n = (side === "old" ? row.old : row.new)!;
    let line = n, endLine = n;
    if (shift && anchor && anchor.file === f.path && anchor.side === side) {
      line = Math.min(anchor.n, n);
      endLine = Math.max(anchor.n, n);
    }
    setAnchor({ file: f.path, n, side });
    const quote = f.rows
      .filter((r) => (side === "old" ? r.t === "del" && r.old! >= line && r.old! <= endLine : r.t !== "del" && r.t !== "hunk" && r.new! >= line && r.new! <= endLine))
      .map((r) => r.text)
      .join("\n");
    setDraft({ file: f.path, line, endLine, side, quote, text: "" });
  };

  const saveDraft = () => {
    if (!draft || !draft.text.trim()) return;
    if (draft.editId) {
      s.setNotes((ns) => ns.map((n) => (n.id === draft.editId ? { ...n, text: draft.text.trim(), sentAt: undefined } : n)));
    } else {
      const note: ReviewNote = {
        id: crypto.randomUUID(), workspaceId, file: draft.file, line: draft.line, endLine: draft.endLine,
        side: draft.side, quote: draft.quote, text: draft.text.trim(), resolved: false,
      };
      s.setNotes((ns) => [...ns, note]);
    }
    setDraft(null);
  };

  const send = async (mode: "follow" | "new", model?: string) => {
    setSendOpen(false);
    setErr(null);
    const prompt = notesPrompt(unsent);
    try {
      let runId: string;
      if (mode === "follow" && lastRun) runId = (await api.followUp(lastRun.id, prompt)).id;
      else runId = (await api.createRun(workspaceId, prompt, model!)).id;
      const now = new Date().toISOString();
      const ids = new Set(unsent.map((n) => n.id));
      s.setNotes((ns) => ns.map((n) => (ids.has(n.id) ? { ...n, sentAt: now } : n)));
      await s.refresh();
      s.open({ kind: "run", runId });
    } catch (e) {
      setErr(String(e));
    }
  };

  return (
    <div className="diffview">
      <div className="dv-toolbar">
        <div className="seg">
          <button className={scope === "branch" ? "on" : ""} onClick={() => setScope("branch")} title={`${ws.branch} branch'inin ${ws.base_branch}'den ayrıldığı noktadan bu yana her şey`}>
            Tüm branch
          </button>
          <button className={scope === "uncommitted" ? "on" : ""} onClick={() => setScope("uncommitted")}>Commit edilmemiş</button>
        </div>
        <span className="mono tiny muted"><Icon name="branch" size={11} /> {ws.branch} → {ws.base_branch}</span>
        {aiCount > 0 && <span className="chip ai-chip" title="Ajanın yazdığı ve sonradan elle değiştirilmemiş satırlar"><span className="ai-swatch" /> {aiCount} satır ajandan</span>}
        <span className="grow" />
        <SplitToggle />
        <button className="ibtn" title="Önceki değişiklik (Shift+F7)" onClick={() => jump(-1)}><Icon name="chevronUp" size={15} /></button>
        <button className="ibtn" title="Sonraki değişiklik (F7)" onClick={() => jump(1)}><Icon name="chevronDown" size={15} /></button>
        <button className="ibtn" title="Yenile" onClick={load}><Icon name="refresh" size={14} /></button>
        <div className="send-wrap">
          <button className="btn primary sm" disabled={unsent.length === 0} onClick={() => setSendOpen(!sendOpen)}
            title={unsent.length === 0 ? "Satırların yanındaki + ile not bırakın" : "Notları tek bir revizyon talimatı olarak ajana gönder"}>
            <Icon name="send" size={13} /> Ajana gönder{unsent.length > 0 ? ` (${unsent.length})` : ""}
          </button>
          {sendOpen && (
            <div className="menu" onMouseLeave={() => setSendOpen(false)}>
              <div className="menu-title">Notları gönder</div>
              {lastRun && (
                <button className="menu-item" disabled={lastRunActive} onClick={() => send("follow")}>
                  <Icon name="comment" size={13} />
                  <div><div>Son görevin devamı olarak</div><div className="muted tiny">{lastRunActive ? "Ajan hâlâ çalışıyor" : "Aynı sohbet, aynı bağlam"}</div></div>
                </button>
              )}
              {models.map((m) => (
                <button key={m.id} className="menu-item" disabled={lastRunActive} onClick={() => send("new", m.id)}>
                  <Icon name="plus" size={13} />
                  <div><div>Yeni görev · {m.display_name}</div><div className="muted tiny">{m.external ? "Harici model" : "Kurum içi model"}</div></div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      {err && <div className="err dv-err">{err}</div>}

      <div className="dv-main">
        <nav className="dv-files">
          <button className={`dv-file ${only === null ? "on" : ""}`} onClick={() => setOnly(null)}>
            <Icon name="list" size={13} /> <span className="grow">Tüm dosyalar</span> <span className="muted tiny">{stats.length}</span>
          </button>
          {stats.map((f) => {
            const c = open.filter((n) => n.file === f.path).length;
            return (
              <button key={f.path} className={`dv-file ${only === f.path ? "on" : ""}`} onClick={() => setOnly(only === f.path ? null : f.path)} title={f.path}>
                <span className={`fst fst-${f.status}`}>{f.status}</span>
                <span className="grow ellipsis mono">{f.path.split("/").pop()}</span>
                {c > 0 && <span className="badge note-badge">{c}</span>}
                <span className="tiny"><span className="add">+{f.additions}</span> <span className="del">−{f.deletions}</span></span>
              </button>
            );
          })}
          {open.length > 0 && <div className="dv-hint muted tiny">Shift+tık ile birden fazla satırı seçip not bırakabilirsiniz.</div>}
          {notes.some((n) => n.resolved) && (
            <label className="check tiny dv-hint"><input type="checkbox" checked={showResolved} onChange={(e) => setShowResolved(e.target.checked)} /> Çözülen notları göster</label>
          )}
        </nav>

        <div className="dv-body" ref={body}>
          {d && files.length === 0 && (
            <div className="empty">{scope === "branch" ? `Bu branch'te ${ws.base_branch}'e göre değişiklik yok.` : "Commit edilmemiş değişiklik yok."}</div>
          )}
          {!d && !err && <div className="empty"><span className="spin" /></div>}
          {shown.map((f) => {
            const ai = new Set(d?.ai_lines[f.path] ?? []);
            const fnotes = notes.filter((n) => n.file === f.path && (showResolved || !n.resolved));
            const st = stats.find((x) => x.path === f.path);
            return (
              <section key={f.path} className="dv-filesec">
                <header className="dv-fhead">
                  <span className={`fst fst-${st?.status ?? "M"}`}>{st?.status ?? "M"}</span>
                  <span className="mono">{f.path}</span>
                  <span className="grow" />
                  {st && <span className="tiny"><span className="add">+{st.additions}</span> <span className="del">−{st.deletions}</span></span>}
                </header>
                {f.binary ? <div className="muted pad tiny">İkili dosya — içerik gösterilmiyor.</div> : (
                  <table className={`dv-table ${split ? "split" : ""}`}>
                    {split && <colgroup><col width={44} /><col width={22} /><col /><col width={44} /><col width={22} /><col /></colgroup>}
                    <tbody>
                      {(split ? pairRows(f.rows) : f.rows.map((r): Pair => [r, r])).map(([l, r], i, all) => {
                        // Inline: one row on both sides. Side by side: old line left, new line right.
                        const first = (l ?? r)!;
                        if (first.t === "hunk") return <tr key={i} className="dv-hunk"><td colSpan={split ? 6 : 4}>@@ {first.text}</td></tr>;
                        const isChange = (p?: Pair) => !!p && [p[0], p[1]].some((x) => x?.t === "add" || x?.t === "del");
                        const start = isChange([l, r]) && !isChange(all[i - 1]) ? { "data-change-start": "" } : {};
                        // A note belongs to the old side of a deleted line, else to the new side.
                        const at = (x: Row | null) => x && { side: x.t === "del" ? "old" : "new", n: x.t === "del" ? x.old : x.new };
                        const spots = (l === r ? [at(r)] : [l?.t === "del" ? at(l) : null, at(r)]).filter((x) => !!x);
                        const here = fnotes.filter((x) => spots.some((p) => x.side === p.side && x.endLine === p.n));
                        const inRange = (row: Row | null) => (x: { side: string; line: number; endLine: number }) => { const p = at(row); return !!p && x.side === p.side && p.n !== undefined && p.n >= x.line && p.n <= x.endLine; };
                        const marked = (row: Row | null) => fnotes.some(inRange(row)) || (draft?.file === f.path && inRange(row)(draft));
                        const isDraftEnd = draft && draft.file === f.path && spots.some((p) => draft.side === p.side && draft.endLine === p.n);
                        const gut = (row: Row | null, notable: boolean, c = "") => (
                          <td className={`gut ${c}`}>
                            {row?.t === "add" && ai.has(row.new!) && <span className="ai-mark" title="Ajan yazdı" />}
                            {row && notable && <button className="add-note" title="Not ekle (Shift+tık: aralık)" onClick={(e) => startNote(f, row, e.shiftKey)}><Icon name="plus" size={11} /></button>}
                          </td>
                        );
                        const cls = (row: Row | null) => `${!row ? "void" : row.t === "ctx" ? "" : row.t} ${marked(row) ? "mk" : ""}`;
                        const cols = split ? 6 : 4;
                        return (
                          <Fragment key={i}>
                            {split ? (
                              <tr className="dv-row" {...start}>
                                <td className={`ln ${cls(l)}`}>{l?.old ?? ""}</td>{gut(l, l?.t === "del", cls(l))}<td className={`code ${cls(l)}`}>{l?.text ?? ""}</td>
                                <td className={`ln ${cls(r)}`}>{r?.new ?? ""}</td>{gut(r, true, cls(r))}<td className={`code ${cls(r)}`}>{r?.text ?? ""}</td>
                              </tr>
                            ) : (
                              <tr className={`dv-row ${r!.t} ${marked(r) ? "marked" : ""}`} {...start}>
                                <td className="ln">{r!.old ?? ""}</td>
                                <td className="ln">{r!.new ?? ""}</td>
                                {gut(r, true)}
                                <td className="code"><span className="sig">{r!.t === "add" ? "+" : r!.t === "del" ? "−" : " "}</span>{r!.text || " "}</td>
                              </tr>
                            )}
                            {here.map((x) => (
                              <tr key={x.id} className="dv-note-row"><td colSpan={cols}>
                                <NoteCard note={x}
                                  onEdit={() => setDraft({ file: x.file, line: x.line, endLine: x.endLine, side: x.side, quote: x.quote, text: x.text, editId: x.id })}
                                  onResolve={() => s.setNotes((ns) => ns.map((y) => (y.id === x.id ? { ...y, resolved: !y.resolved } : y)))}
                                  onDelete={() => s.setNotes((ns) => ns.filter((y) => y.id !== x.id))} />
                              </td></tr>
                            ))}
                            {isDraftEnd && (
                              <tr className="dv-note-row"><td colSpan={cols}>
                                <div className="note-editor">
                                  <div className="muted tiny">
                                    {draft!.line === draft!.endLine ? `Satır ${draft!.line}` : `Satır ${draft!.line}–${draft!.endLine}`}{draft!.side === "old" ? " (silinen)" : ""}
                                  </div>
                                  <textarea autoFocus rows={3} value={draft!.text} placeholder="Ajana ne düzeltmesini söylemek istiyorsunuz? (Enter kaydeder, Shift+Enter yeni satır, Esc vazgeçer)"
                                    onChange={(e) => setDraft({ ...draft!, text: e.target.value })}
                                    onKeyDown={(e) => {
                                      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); saveDraft(); }
                                      if (e.key === "Escape") setDraft(null);
                                    }} />
                                  <div className="row">
                                    <button className="btn primary sm" disabled={!draft!.text.trim()} onClick={saveDraft}>Notu kaydet</button>
                                    <button className="btn ghost sm" onClick={() => setDraft(null)}>Vazgeç</button>
                                  </div>
                                </div>
                              </td></tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </section>
            );
          })}
        </div>
      </div>
    </div>
  );
}

function NoteCard({ note, onEdit, onResolve, onDelete }: { note: ReviewNote; onEdit: () => void; onResolve: () => void; onDelete: () => void }) {
  return (
    <div className={`note-card ${note.resolved ? "resolved" : ""}`}>
      <Icon name="comment" size={13} className="muted" />
      <div className="grow">
        <div className="note-text">{note.text}</div>
        <div className="muted tiny">
          {note.line === note.endLine ? `Satır ${note.line}` : `Satır ${note.line}–${note.endLine}`}
          {note.sentAt && !note.resolved && " · ajana gönderildi — düzeltmeyi kontrol edip çözüldü olarak işaretleyin"}
          {note.resolved && " · çözüldü"}
        </div>
      </div>
      <button className="link" onClick={onResolve}>{note.resolved ? "Yeniden aç" : "Çözüldü"}</button>
      {!note.resolved && <button className="link" onClick={onEdit}>Düzenle</button>}
      <button className="ibtn" title="Sil" onClick={onDelete}><Icon name="trash" size={12} /></button>
    </div>
  );
}
