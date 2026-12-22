// Mirror of crates/ade-protocol/src/lib.rs — keep in sync.

export type Uuid = string;

export interface User { id: Uuid; name: string; is_admin: boolean }

export type ApprovalMode = "always" | "risky" | "never";

export interface Project {
  id: Uuid;
  name: string;
  repo_url: string;
  default_branch: string;
  test_command: string | null;
  allow_external_llm: boolean;
  approval_mode: ApprovalMode;
  /** Allows "merge into the default branch" from ADE. */
  allow_direct_merge: boolean;
  /** "" = repository host (GitHub/GitLab), "jira:KEY", "linear:TEAM", "none". */
  issue_tracker: string;
}

export interface ModelInfo { id: string; display_name: string; provider: string; external: boolean }

export interface Workspace {
  id: Uuid;
  project_id: Uuid;
  name: string;
  branch: string;
  base_branch: string;
  created_by: Uuid;
  created_at: string;
  archived: boolean;
  /** Folder of the workspace on the machine that runs it. */
  path: string;
}

export interface DiffFile { path: string; status: string; additions: number; deletions: number }
export interface DiffResponse {
  stat: string; diff: string; files: DiffFile[];
  /** "HEAD" for uncommitted changes, otherwise the branch's fork point. */
  base: string;
  /** New-side line numbers written by the agent (and not edited by a human since). */
  ai_lines: Record<string, number[]>;
}
export interface PushResponse { branch: string; compare_url: string | null; output: string }
export interface AiTextResponse { title: string; body: string }
export interface ModelUsage { model: string; calls: number; input_tokens: number; output_tokens: number }
export interface UsageRow { user_name: string; model: string; external: boolean; calls: number; input_tokens: number; output_tokens: number }

export type RunStatus =
  | "queued" | "planning" | "executing" | "awaiting_approval" | "idle"
  | "checkpointing" | "completed" | "failed" | "cancelled";

export const TERMINAL: RunStatus[] = ["completed", "failed", "cancelled"];

export interface Run {
  id: Uuid;
  workspace_id: Uuid;
  model: string;
  prompt: string;
  status: RunStatus;
  step: number;
  error: string | null;
  created_by: Uuid;
  created_at: string;
  updated_at: string;
  /** CLI agents: "chat" or "terminal"; empty for the built-in engine. */
  mode: string;
}

export interface Checkpoint { id: Uuid; run_id: Uuid; step: number; commit: string; created_at: string }

export type EventKind =
  | { type: "user_message"; text: string }
  | { type: "status_changed"; status: RunStatus }
  | { type: "assistant_text"; text: string }
  | { type: "tool_call"; call_id: string; name: string; input: unknown }
  | { type: "tool_result"; call_id: string; output: string; is_error: boolean }
  | { type: "approval_requested"; approval_id: Uuid; call_id: string; name: string; input: unknown; reason: string }
  | { type: "approval_resolved"; approval_id: Uuid; approved: boolean; by: Uuid | null; note: string | null }
  | { type: "checkpoint"; checkpoint_id: Uuid; step: number; commit: string }
  | { type: "usage"; model: string; input_tokens: number; output_tokens: number }
  | { type: "error"; message: string };

export type RunEvent = { seq: number; run_id: Uuid; ts: string } & EventKind;

export interface RunListItem extends Run {
  workspace_name: string;
  project_id: Uuid;
  project_name: string;
  created_by_name: string;
  pending_approvals: number;
}

export interface Stats {
  active_runs: number; awaiting_approval: number; tokens_in_today: number; tokens_out_today: number;
  by_model_today: ModelUsage[];
}

export interface AdminUser extends User { created_at: string; active_keys: number; last_login: string | null }
export interface IssuedKey { user: User; api_key: string }
export interface UpdateProject {
  name?: string;
  test_command?: string | null;
  allow_external_llm?: boolean;
  approval_mode?: ApprovalMode;
  default_branch?: string;
  allow_direct_merge?: boolean;
  issue_tracker?: string;
}
export interface Issue { key: string; title: string; body: string; url: string; source: string; labels: string[]; assignee: string | null }
export interface IssueList { source: "github" | "gitlab" | "jira" | "linear" | "none"; issues: Issue[]; note: string | null }
export interface MergeResponse { base: string; commit: string; kind: "fast-forward" | "merge-commit" }
export interface DesignPick {
  id: number; page_url: string; selector: string; html: string; styles: Record<string, string>;
  rect: [number, number, number, number]; text: string; image: string | null;
}
export interface AuditEntry {
  id: number; ts: string; user_id: Uuid | null; project_id: Uuid | null; run_id: Uuid | null; action: string; detail: unknown;
}

// ── CLI agents (local mode) ──

export interface AgentInfo {
  id: string;
  name: string;
  installed: boolean;
  path: string | null;
  version: string | null;
  /** Can run headless with structured output (chat view); otherwise terminal only. */
  chat: boolean;
  yolo: boolean;
  install_hint: string;
  /** Can continue its last conversation in a folder. */
  resume?: boolean;
}

export interface AgentTerminal {
  workspace_id: string;
  run_id: string;
  agent: string;
  yolo: boolean;
  status: RunStatus;
  alive: boolean;
}

/** A named agent with an identity, working in its own workspace. */
export interface Bot {
  id: Uuid;
  name: string;
  identity: string;
  agent: string;
  host: string;
  /** Linked project; null when standalone. */
  project_id: Uuid | null;
  workspace_id: Uuid;
  created_at: string;
}

export interface DirEntry { name: string; path: string; is_git: boolean }
export interface DirListing { path: string; parent: string | null; home: string; is_git: boolean; entries: DirEntry[] }

export type GitMark = "M" | "A" | "D" | "R" | "U" | "C";
export interface TreeEntry { name: string; path: string; dir: boolean; status: GitMark | null; ignored: boolean }
export interface FileContent { path: string; content: string; binary: boolean; truncated: boolean; size: number; editable: boolean; version: string }
export interface ScmChange { path: string; status: GitMark; staged: boolean; unstaged: boolean }
export interface GitCommit { sha: string; short: string; subject: string; author: string; when: string; local: boolean }
export interface SearchHit { path: string; line: number; text: string }
export interface SearchResult { hits: SearchHit[]; truncated: boolean }
/** Work that deleting a workspace would destroy. */
export interface DeleteLoss { uncommitted: number; commits: number }
export interface ScmState { branch: string; base: string; ahead: number; behind: number; upstream: string | null; changes: ScmChange[]; last_commit: string | null; to_push: number; to_pull: number }
export interface Check { id: string; label: string; state: "ok" | "warn" | "fail" | "none"; detail: string }
export interface TestRun { command: string; ok: boolean; exit_code: number | null; output: string; duration_ms: number; timed_out: boolean }
export interface AgentOverride { command: string; args: string[]; env: Record<string, string> }
export interface EditorInfo { id: string; name: string; installed: boolean }
