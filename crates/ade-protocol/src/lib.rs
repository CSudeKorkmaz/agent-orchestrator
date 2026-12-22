//! Wire types shared by the control plane and the desktop client.
//!
//! This crate is the single source of truth for the REST + WebSocket protocol.
//! `apps/desktop/src/api/protocol.ts` mirrors it; keep the two in sync.

use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

// ───────────────────────────── auth ─────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct User {
    pub id: Uuid,
    pub name: String,
    pub is_admin: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenRequest {
    pub api_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TokenResponse {
    pub session_token: String,
    pub expires_at: DateTime<Utc>,
    pub user: User,
}

/// Single-use, short-lived credential for opening a WebSocket from the WebView,
/// so the session token itself never reaches JavaScript.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WsTicket {
    pub ticket: String,
    pub expires_at: DateTime<Utc>,
}

// ─────────────────────────── projects ───────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    /// Every write and every command needs a human.
    Always,
    /// Commands and MCP calls need a human; file edits are checkpointed and auto-approved.
    #[default]
    Risky,
    /// Nothing needs a human (trusted automation only).
    Never,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Project {
    pub id: Uuid,
    pub name: String,
    pub repo_url: String,
    pub default_branch: String,
    pub test_command: Option<String>,
    /// When false, the AI gateway refuses models marked `external`.
    pub allow_external_llm: bool,
    pub approval_mode: ApprovalMode,
    /// Allows "merge into the default branch" from ADE (off: changes go through PRs only).
    #[serde(default)]
    pub allow_direct_merge: bool,
    /// Where issues come from: "" = the repo's host (GitHub/GitLab), "jira:KEY", "linear:TEAM", "none".
    #[serde(default)]
    pub issue_tracker: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelInfo {
    pub id: String,
    pub display_name: String,
    pub provider: String,
    pub external: bool,
}

// ────────────────────────── workspaces ──────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Workspace {
    pub id: Uuid,
    pub project_id: Uuid,
    pub name: String,
    pub branch: String,
    pub base_branch: String,
    pub created_by: Uuid,
    pub created_at: DateTime<Utc>,
    /// Archived: the worktree folder is removed, branch and history are kept.
    #[serde(default)]
    pub archived: bool,
    /// Folder of the workspace on the machine that runs it.
    #[serde(default)]
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateWorkspace {
    pub name: Option<String>,
    pub base_branch: Option<String>,
    /// Prefix for the new branch, e.g. "feature" → "feature/<name>".
    #[serde(default)]
    pub branch_prefix: Option<String>,
}

/// User overrides for launching an agent CLI.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct AgentOverride {
    /// Executable name or absolute path; empty = detect.
    #[serde(default)]
    pub command: String,
    /// Extra arguments, added before ADE's own.
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffFile {
    pub path: String,
    /// A (added), M (modified), D (deleted), R (renamed)…
    pub status: String,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffResponse {
    pub stat: String,
    pub diff: String,
    #[serde(default)]
    pub files: Vec<DiffFile>,
    /// What the diff compares against: "HEAD" (uncommitted) or the branch's fork point.
    #[serde(default)]
    pub base: String,
    /// New-side line numbers written by the agent and not changed by a human since.
    #[serde(default)]
    pub ai_lines: std::collections::BTreeMap<String, Vec<u32>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PushResponse {
    pub branch: String,
    /// Link that opens a new PR/MR on GitHub/GitLab/Bitbucket, when the remote is one of them.
    pub compare_url: Option<String>,
    pub output: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiTextRequest {
    pub model: String,
    /// "commit" or "pr".
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AiTextResponse {
    pub title: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelUsage {
    pub model: String,
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageRow {
    pub user_name: String,
    pub model: String,
    pub external: bool,
    pub calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitRequest {
    pub message: String,
    /// Commit only what is staged; otherwise every change.
    #[serde(default)]
    pub staged_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitResponse {
    pub commit: String,
}

// ───────────────────────────── runs ─────────────────────────────

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Planning,
    Executing,
    AwaitingApproval,
    Checkpointing,
    /// A terminal agent is waiting for the user's next instruction.
    Idle,
    Completed,
    Failed,
    Cancelled,
}

impl RunStatus {
    pub fn is_terminal(self) -> bool {
        matches!(self, RunStatus::Completed | RunStatus::Failed | RunStatus::Cancelled)
    }
    pub fn as_str(self) -> &'static str {
        match self {
            RunStatus::Queued => "queued",
            RunStatus::Planning => "planning",
            RunStatus::Executing => "executing",
            RunStatus::AwaitingApproval => "awaiting_approval",
            RunStatus::Checkpointing => "checkpointing",
            RunStatus::Idle => "idle",
            RunStatus::Completed => "completed",
            RunStatus::Failed => "failed",
            RunStatus::Cancelled => "cancelled",
        }
    }
    pub fn parse(s: &str) -> Option<Self> {
        serde_json::from_value(Value::String(s.to_string())).ok()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Run {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub model: String,
    pub prompt: String,
    pub status: RunStatus,
    pub step: u32,
    pub error: Option<String>,
    pub created_by: Uuid,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    /// CLI agents: "chat" or "terminal"; empty for the built-in engine.
    #[serde(default)]
    pub mode: String,
}

/// A run with the context the UI needs to show it outside its workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunListItem {
    #[serde(flatten)]
    pub run: Run,
    pub workspace_name: String,
    pub project_id: Uuid,
    pub project_name: String,
    pub created_by_name: String,
    pub pending_approvals: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stats {
    pub active_runs: u32,
    pub awaiting_approval: u32,
    pub tokens_in_today: u64,
    pub tokens_out_today: u64,
    #[serde(default)]
    pub by_model_today: Vec<ModelUsage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateRun {
    pub prompt: String,
    /// A gateway model id, or "cli:<agent>" for a CLI agent (local mode).
    pub model: String,
    /// CLI agents: skip the agent's permission prompts.
    #[serde(default)]
    pub yolo: bool,
}

// ─────────────────────────── CLI agents ───────────────────────────

/// A CLI coding agent ADE knows how to drive (Bring Your Own Agent).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentInfo {
    /// "claude", "codex", "cursor", "opencode", …
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    /// Can run headless with structured output (chat view); otherwise terminal only.
    pub chat: bool,
    /// Has a "skip permission prompts" mode.
    pub yolo: bool,
    pub install_hint: String,
    /// Can continue its last conversation in a folder.
    #[serde(default)]
    pub resume: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartAgentTerminal {
    pub agent: String,
    #[serde(default)]
    pub yolo: bool,
    /// Restart even if the agent is already running.
    #[serde(default)]
    pub fresh: bool,
    /// Continue the agent's last conversation in this workspace.
    #[serde(default)]
    pub resume: bool,
    /// First instruction, passed to the agent on start.
    #[serde(default)]
    pub prompt: Option<String>,
}

/// The interactive (TUI) agent of a workspace, as the status engine sees it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentTerminal {
    pub workspace_id: Uuid,
    pub run_id: Uuid,
    pub agent: String,
    pub yolo: bool,
    pub status: RunStatus,
    pub alive: bool,
}

/// A bot: a named agent with an identity, working in its own workspace —
/// a worktree of a linked project, or its own folder when standalone.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Bot {
    pub id: Uuid,
    pub name: String,
    pub identity: String,
    pub agent: String,
    /// "local" (this computer) for now.
    pub host: String,
    /// The project the bot works on; None when standalone.
    pub project_id: Option<Uuid>,
    pub workspace_id: Uuid,
    pub created_at: DateTime<Utc>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct UpdateBot {
    pub name: Option<String>,
    pub identity: Option<String>,
    pub agent: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NewBot {
    pub name: String,
    #[serde(default)]
    pub identity: String,
    pub agent: String,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub project_id: Option<Uuid>,
}

/// One entry of a folder listing on the host (local mode folder picker).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirEntry {
    pub name: String,
    pub path: String,
    pub is_git: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DirListing {
    pub path: String,
    pub parent: Option<String>,
    pub home: String,
    pub is_git: bool,
    pub entries: Vec<DirEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloneProject {
    pub url: String,
    /// Folder to clone into (the clone gets its own subfolder).
    pub parent: String,
    #[serde(default)]
    pub folder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateLocalProject {
    pub name: String,
    pub parent: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApprovalDecision {
    pub approved: bool,
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Checkpoint {
    pub id: Uuid,
    pub run_id: Uuid,
    pub step: u32,
    pub commit: String,
    pub created_at: DateTime<Utc>,
}

/// One entry of a run's append-only event log. `seq` is strictly increasing per run,
/// so a client that reconnects with `after_seq` never misses or duplicates events.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunEvent {
    pub seq: i64,
    pub run_id: Uuid,
    pub ts: DateTime<Utc>,
    #[serde(flatten)]
    pub kind: EventKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EventKind {
    UserMessage { text: String },
    StatusChanged { status: RunStatus },
    AssistantText { text: String },
    ToolCall { call_id: String, name: String, input: Value },
    ToolResult { call_id: String, output: String, is_error: bool },
    ApprovalRequested { approval_id: Uuid, call_id: String, name: String, input: Value, reason: String },
    ApprovalResolved { approval_id: Uuid, approved: bool, by: Option<Uuid>, note: Option<String> },
    Checkpoint { checkpoint_id: Uuid, step: u32, commit: String },
    Usage { model: String, input_tokens: u64, output_tokens: u64 },
    Error { message: String },
}

// ───────────────────────────── admin ────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AdminUser {
    #[serde(flatten)]
    pub user: User,
    pub created_at: DateTime<Utc>,
    pub active_keys: u32,
    pub last_login: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateUser {
    pub name: String,
    #[serde(default)]
    pub is_admin: bool,
}

/// Returned once; the server only keeps the hash.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssuedKey {
    pub user: User,
    pub api_key: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateProject {
    #[serde(default)]
    pub name: Option<String>,
    pub test_command: Option<String>,
    pub allow_external_llm: Option<bool>,
    pub approval_mode: Option<ApprovalMode>,
    pub default_branch: Option<String>,
    pub allow_direct_merge: Option<bool>,
    pub issue_tracker: Option<String>,
}

// ───────────────────────────── issues / merge / preview ────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Issue {
    /// Display key: "#123", "PROJ-45", "ENG-7".
    pub key: String,
    pub title: String,
    pub body: String,
    pub url: String,
    pub source: String,
    #[serde(default)]
    pub labels: Vec<String>,
    #[serde(default)]
    pub assignee: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IssueList {
    pub source: String,
    pub issues: Vec<Issue>,
    /// Set when the tracker is not configured or unreachable; the UI shows it instead of a list.
    #[serde(default)]
    pub note: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergeResponse {
    pub base: String,
    pub commit: String,
    /// "fast-forward" or "merge-commit".
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewRequest {
    pub port: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreviewResponse {
    /// Path on the ADE server that sets the preview cookie and redirects to the app (one-time, 60 s).
    pub open_path: String,
}

/// An element picked in the preview's design mode.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesignPick {
    #[serde(default)]
    pub id: u64,
    pub page_url: String,
    pub selector: String,
    pub html: String,
    pub styles: std::collections::BTreeMap<String, String>,
    pub rect: [f64; 4],
    #[serde(default)]
    pub text: String,
    /// PNG data URL of the element, when the page could render one.
    #[serde(default)]
    pub image: Option<String>,
}

// ───────────────────────────── audit ────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub id: i64,
    pub ts: DateTime<Utc>,
    pub user_id: Option<Uuid>,
    pub project_id: Option<Uuid>,
    pub run_id: Option<Uuid>,
    pub action: String,
    pub detail: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApiError {
    pub error: String,
}
