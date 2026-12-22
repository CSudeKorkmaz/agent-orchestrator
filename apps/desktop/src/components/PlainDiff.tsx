import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { DiffResponse } from "../api/protocol";
import { updateSettings, useSettings } from "../state/settings";
import { useStore } from "../state/store";
import { parseDiff } from "./DiffView";
import type { Row } from "./DiffView";
import { Icon } from "./icons";
import { workspaceStatus } from "./Sidebar";

/** Old and new side of each line, next to each other. Hunk headers have both sides equal. */
export type Pair = [Row | null, Row | null];
export function pairRows(rows: Row[]): Pair[] {
  const out: Pair[] = [];
  for (let i = 0; i < rows.length;) {
    if (rows[i].t !== "del" && rows[i].t !== "add") { out.push([rows[i], rows[i]]); i++; continue; }
    const del: Row[] = [], add: Row[] = [];
    while (rows[i]?.t === "del") del.push(rows[i++]);
    while (rows[i]?.t === "add") add.push(rows[i++]);
    for (let j = 0; j < Math.max(del.length, add.length); j++) out.push([del[j] ?? null, add[j] ?? null]);
  }
  return out;
}

export function SplitToggle() {
  const split = useSettings().diffSplit;
  return (
    <div className="seg mini" title="Diff view">
      <button className={!split ? "on" : ""} onClick={() => updateSettings({ diffSplit: false })}>Unified</button>
      <button className={split ? "on" : ""} onClick={() => updateSettings({ diffSplit: true })}>Split</button>
    </div>
  );
}

const cls = (r: Row | null) => (r ? (r.t === "ctx" ? "" : r.t) : "void");

function Table({ rows, split }: { rows: Row[]; split: boolean }) {
  if (split) {
    return (
      <table className="dv-table split"><colgroup><col width={44} /><col /><col width={44} /><col /></colgroup><tbody>
        {pairRows(rows).map(([l, r], i) => l?.t === "hunk"
          ? <tr key={i} className="dv-hunk"><td colSpan={4}>@@ {l.text}</td></tr>
          : (
            <tr key={i} className="dv-row">
              <td className={`ln ${cls(l)}`}>{l?.old ?? ""}</td><td className={`code ${cls(l)}`}>{l?.text ?? ""}</td>
              <td className={`ln ${cls(r)}`}>{r?.new ?? ""}</td><td className={`code ${cls(r)}`}>{r?.text ?? ""}</td>
            </tr>
          ))}
      </tbody></table>
    );
  }
  return (
    <table className="dv-table"><tbody>
      {rows.map((r, i) => r.t === "hunk"
        ? <tr key={i} className="dv-hunk"><td colSpan={3}>@@ {r.text}</td></tr>
        : (
          <tr key={i} className={`dv-row ${r.t}`}>
            <td className="ln">{r.old ?? ""}</td><td className="ln">{r.new ?? ""}</td>
            <td className="code"><span className="sig">{r.t === "add" ? "+" : r.t === "del" ? "−" : " "}</span>{r.text || " "}</td>
          </tr>
        ))}
    </tbody></table>
  );
}

export type DiffSource = { kind: "file"; path: string; staged: boolean } | { kind: "commit"; sha: string };

/** Read-only diff of one changed file or of one commit, as a workspace tab. */
export default function PlainDiff({ workspaceId, src, onOpenFile }: { workspaceId: string; src: DiffSource; onOpenFile?: (p: string) => void }) {
  const s = useStore();
  const split = useSettings().diffSplit;
  const [d, setD] = useState<DiffResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [n, setN] = useState(0);
  const pulse = workspaceStatus(s.runs.filter((r) => r.workspace_id === workspaceId));
  const key = JSON.stringify(src);
  useEffect(() => {
    const x = JSON.parse(key) as DiffSource;
    let on = true;
    (x.kind === "commit" ? api.commitDiff(workspaceId, x.sha) : api.fileDiff(workspaceId, x.path, x.staged))
      .then((r) => { if (on) { setD(r); setErr(null); } })
      .catch((e) => { if (on) setErr(String(e)); });
    return () => { on = false; };
  }, [workspaceId, key, pulse, n]);
  useEffect(() => {
    const f = () => setN((x) => x + 1);
    window.addEventListener("focus", f);
    window.addEventListener("ade-scm", f);
    return () => { window.removeEventListener("focus", f); window.removeEventListener("ade-scm", f); };
  }, []);
  const files = useMemo(() => (d ? parseDiff(d.diff) : []), [d]);
  return (
    <>
      <div className="pane-head">
        <Icon name={src.kind === "commit" ? "commit" : "diff"} size={12} />
        <span className="mono ellipsis">{src.kind === "commit" ? src.sha.slice(0, 8) : src.path}</span>
        <span className="muted tiny nowrap">{src.kind === "commit" ? `${files.length} file${files.length === 1 ? "" : "s"}` : src.staged ? "staged" : "working tree"}</span>
        <span className="grow" />
        <SplitToggle />
        {src.kind === "file" && onOpenFile && <button className="link tiny" onClick={() => onOpenFile(src.path)}>Open file</button>}
      </div>
      <div className="dv-body">
        {err && <div className="err">{err}</div>}
        {d && files.length === 0 && <div className="empty sm">No diff to show.</div>}
        {files.map((f) => (
          <section key={f.path} className="dv-filesec">
            {src.kind === "commit" && <header className="dv-fhead"><span className="mono">{f.path}</span></header>}
            {f.binary ? <div className="muted pad tiny">Binary file — content not shown.</div> : <Table rows={f.rows} split={split} />}
          </section>
        ))}
      </div>
    </>
  );
}
