//! ADE agent engine.
//!
//! The engine is a persisted state machine (Plan → Tool call → Approval →
//! Observe → Checkpoint). Everything it depends on is behind a trait so the
//! same code runs in-process today (MVP) and inside a workspace container
//! (phase 2, `ade-runner`) later:
//!
//! * [`ModelClient`] — the AI gateway (policy + audit + provider routing)
//! * [`RunStore`]    — persistence, event log, approvals, checkpoints
//! * [`runtime::LocalRuntime`] — where commands execute

pub mod checkpoint;
pub mod engine;
pub mod mcp;
pub mod policy;
pub mod runtime;
pub mod tools;

use ade_llm::{Block, LlmRequest, LlmResponse, Message};
use ade_protocol::{EventKind, RunStatus};
use async_trait::async_trait;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub use engine::{Engine, EngineConfig};

/// Who/what a model call is made for; the gateway uses it for policy and audit.
#[derive(Debug, Clone)]
pub struct RunContext {
    pub run_id: Uuid,
    pub project_id: Uuid,
    pub user_id: Uuid,
    pub model: String,
}

#[async_trait]
pub trait ModelClient: Send + Sync {
    /// `req.model` is the ADE model id; the gateway resolves it to a provider.
    async fn complete(&self, ctx: &RunContext, req: LlmRequest) -> anyhow::Result<LlmResponse>;
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PendingCall {
    pub id: String,
    pub name: String,
    pub input: Value,
}

/// Complete, resumable state of a run. Saved after every transition.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunState {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub project_id: Uuid,
    pub user_id: Uuid,
    pub model: String,
    pub prompt: String,
    pub status: RunStatus,
    pub step: u32,
    pub messages: Vec<Message>,
    /// Tool calls from the latest assistant message that are not resolved yet.
    pub pending: Vec<PendingCall>,
    /// Tool results collected for the current batch (sent together, as APIs require).
    pub results: Vec<Block>,
    /// Approval the first pending call is waiting on.
    pub awaiting: Option<Uuid>,
    /// Call currently executing; if set at recovery time the server died mid-call.
    pub in_flight: Option<String>,
    /// The current batch changed files → checkpoint after it.
    pub mutated: bool,
    pub error: Option<String>,
    /// CLI agents (`model` = "cli:<agent>"): the agent's own session id, for follow-ups.
    #[serde(default)]
    pub agent_session: Option<String>,
    /// CLI agents: run without asking for permission.
    #[serde(default)]
    pub yolo: bool,
    /// CLI agents: "chat" (headless, structured events) or "terminal" (interactive TUI in a PTY).
    #[serde(default)]
    pub mode: String,
    /// CLI agents: the instruction for the current turn.
    #[serde(default)]
    pub turn_prompt: Option<String>,
}

impl RunState {
    pub fn new(id: Uuid, workspace_id: Uuid, project_id: Uuid, user_id: Uuid, model: String, prompt: String) -> Self {
        Self {
            id,
            workspace_id,
            project_id,
            user_id,
            model,
            messages: vec![Message::user_text(prompt.clone())],
            prompt,
            status: RunStatus::Queued,
            step: 0,
            pending: vec![],
            results: vec![],
            awaiting: None,
            in_flight: None,
            mutated: false,
            error: None,
            agent_session: None,
            yolo: false,
            mode: String::new(),
            turn_prompt: None,
        }
    }
    pub fn ctx(&self) -> RunContext {
        RunContext { run_id: self.id, project_id: self.project_id, user_id: self.user_id, model: self.model.clone() }
    }
}

#[derive(Debug, Clone)]
pub struct ApprovalOutcome {
    pub approved: bool,
    pub note: Option<String>,
}

#[async_trait]
pub trait RunStore: Send + Sync {
    async fn save(&self, st: &RunState) -> anyhow::Result<()>;
    async fn emit(&self, run_id: Uuid, kind: EventKind) -> anyhow::Result<i64>;
    async fn create_approval(&self, st: &RunState, call: &PendingCall, reason: &str) -> anyhow::Result<Uuid>;
    /// Resolves when a human decides, or returns `None` if `cancel` fires first.
    async fn wait_approval(&self, approval_id: Uuid, cancel: &CancellationToken) -> anyhow::Result<Option<ApprovalOutcome>>;
    async fn record_checkpoint(&self, st: &RunState, commit: &str) -> anyhow::Result<Uuid>;
    async fn audit(&self, st: &RunState, action: &str, detail: Value);
}
