import { writeWsPrefs } from "./wsprefs";
import { api } from "../api/client";
import type { Issue } from "../api/protocol";
import { getSettings } from "./settings";
import type { Race, Store, Tab } from "./store";

/** Starts `model` in workspace `wid`: CLI agents in the chosen mode, gateway models as engine runs. Returns the run id. */
async function launch(wid: string, prompt: string, model: string): Promise<string> {
  const st = getSettings();
  if (model.startsWith("cli:")) {
    const agent = model.slice(4);
    writeWsPrefs(wid, { agent, mode: st.mode, yolo: st.yolo });
    if (st.mode === "terminal") return (await api.startAgentTerminal(wid, agent, st.yolo, { prompt })).run_id;
  }
  return (await api.createRun(wid, prompt, model, st.yolo)).id;
}

const TR: Record<string, string> = { ç: "c", ğ: "g", ı: "i", İ: "i", ö: "o", ş: "s", ü: "u", Ç: "c", Ğ: "g", Ö: "o", Ş: "s", Ü: "u" };

/** "Login button broken!" → "login-button-broken" (workspace / branch-friendly). */
export function slugify(t: string, max = 40) {
  return t
    .replace(/[çğıİöşüÇĞÖŞÜ]/g, (c) => TR[c] ?? c)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, max)
    .replace(/-+$/, "");
}

export function issueName(i: Issue) {
  return slugify(`${i.key.replace("#", "")}-${i.title}`);
}

export function issuePrompt(i: Issue) {
  const body = i.body.trim().length > 6000 ? `${i.body.trim().slice(0, 6000)}…` : i.body.trim();
  return [
    `Resolve this issue: ${i.key} — ${i.title}`,
    body && `\n${body}`,
    `\nLink: ${i.url}`,
    `\nFirst find and understand the relevant code, then make the change; run the test command if there is one. When done, briefly summarize what you did.`,
  ].filter(Boolean).join("\n");
}

/**
 * Creates the workspace(s) and starts the agent(s). One model: one new
 * workspace (or `workspaceId` if given). Several models: a race, one
 * workspace per model. Returns the tab to open.
 */
export async function startTask(
  s: Store,
  o: { projectId: string; workspaceId?: string; name: string; base: string; prompt: string; models: string[] },
): Promise<Tab> {
  const name = o.name.trim() || slugify(o.prompt) || "task";
  if (o.models.length === 1) {
    const wid = o.workspaceId ?? (await api.createWorkspace(o.projectId, name, o.base, getSettings().branchPrefix)).id;
    const runId = await launch(wid, o.prompt, o.models[0]);
    await Promise.all([s.reloadProjects(), s.refresh()]);
    return s.local ? { kind: "workspace", workspaceId: wid } : { kind: "run", runId };
  }
  const entries: Race["entries"] = [];
  for (const m of o.models) {
    const w = await api.createWorkspace(o.projectId, `${name}-${slugify(m, 16)}`, o.base, getSettings().branchPrefix);
    const runId = await launch(w.id, o.prompt, m);
    entries.push({ workspaceId: w.id, runId, model: m });
  }
  const id = crypto.randomUUID();
  s.setRaces((rs) => [{ id, prompt: o.prompt, projectId: o.projectId, createdAt: new Date().toISOString(), entries }, ...rs]);
  await Promise.all([s.reloadProjects(), s.refresh()]);
  return { kind: "race", raceId: id };
}
