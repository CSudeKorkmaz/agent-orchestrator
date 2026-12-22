import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { EditorInfo } from "../api/protocol";
import { useSettings } from "../state/settings";
import { Icon } from "./icons";

type Target = { workspace_id?: string; project_id?: string; file?: string };

let cache: Promise<EditorInfo[]> | null = null;

/** Editors installed on this computer (fetched once per app run). */
export function useInstalledEditors(): EditorInfo[] {
  const [v, setV] = useState<EditorInfo[]>([]);
  useEffect(() => {
    cache ??= api.editors().catch(() => []);
    cache.then((x) => setV(x.filter((e) => e.installed)));
  }, []);
  return v;
}

/** "Open in VS Code / Cursor / …" rows for a context menu; the default editor first. */
export function OpenInItems({ target, onDone, onErr }: { target: Target; onDone: () => void; onErr: (e: string) => void }) {
  const eds = useInstalledEditors();
  const def = useSettings().editor;
  const sorted = [...eds].sort((a, b) => Number(b.id === def) - Number(a.id === def));
  return (
    <>
      {sorted.map((e) => (
        <button key={e.id} className="menu-item" onClick={async () => { try { await api.openIn(e.id, target); onDone(); } catch (x) { onErr(String(x)); } }}>
          <Icon name="external" size={13} /> Open in {e.name}{e.id === def ? <span className="muted tiny"> · default</span> : null}
        </button>
      ))}
    </>
  );
}

/** Header button: opens in the default editor, or offers the installed ones. */
export function OpenInButton({ target }: { target: Target }) {
  const eds = useInstalledEditors();
  const def = useSettings().editor;
  const [menu, setMenu] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (eds.length === 0) return null;
  const d = eds.find((e) => e.id === def);
  return (
    <span className="openin">
      <button className="btn ghost sm" title={err ?? (d ? `Open in ${d.name}` : "Open in editor")}
        onClick={async () => {
          setErr(null);
          if (d) { try { await api.openIn(d.id, target); } catch (e) { setErr(String(e)); } } else setMenu(!menu);
        }}>
        <Icon name="external" size={13} /> {d ? d.name : "Open in editor"}
      </button>
      {menu && (
        <div className="ws-menu openin-menu" onMouseLeave={() => setMenu(false)}>
          <OpenInItems target={target} onDone={() => setMenu(false)} onErr={setErr} />
          <div className="muted tiny menu-note">Choose the default in Settings → General.</div>
        </div>
      )}
      {err && <span className="err tiny">{err}</span>}
    </span>
  );
}
