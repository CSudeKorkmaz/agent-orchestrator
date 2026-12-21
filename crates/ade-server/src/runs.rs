//! Owns running agents. Runs are tokio tasks independent of any client
//! connection; their state and events live in the DB, live events are also
//! broadcast to WebSocket subscribers.

use crate::db::Db;
use crate::gateway::Gateway;
use crate::worktree::WorktreeManager;
use ade_agent::mcp::{McpClient, McpServerConfig};
use ade_agent::runtime::LocalRuntime;
use ade_agent::tools::ToolBox;
use ade_agent::{ApprovalOutcome, Engine, EngineConfig, PendingCall, RunState, RunStore};
use ade_protocol::{EventKind, RunEvent, RunStatus};
use anyhow::anyhow;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, Notify};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

pub struct RunManager {
    pub db: Db,
    pub gateway: Arc<Gateway>,
    pub worktrees: Arc<WorktreeManager>,
    pub mcp_servers: Vec<McpServerConfig>,
    pub max_steps: u32,
    pub max_tokens: u32,
    active: Mutex<HashMap<Uuid, (Uuid, CancellationToken)>>, // run → (workspace, token)
    channels: Mutex<HashMap<Uuid, broadcast::Sender<RunEvent>>>,
    approvals: Mutex<HashMap<Uuid, Arc<Notify>>>,
}

impl RunManager {
    pub fn new(
        db: Db,
        gateway: Arc<Gateway>,
        worktrees: Arc<WorktreeManager>,
        mcp_servers: Vec<McpServerConfig>,
        max_steps: u32,
        max_tokens: u32,
    ) -> Arc<Self> {
        Arc::new(Self {
            db,
            gateway,
            worktrees,
            mcp_servers,
            max_steps,
            max_tokens,
            active: Mutex::default(),
            channels: Mutex::default(),
            approvals: Mutex::default(),
        })
    }

    pub fn subscribe(&self, run: Uuid) -> broadcast::Receiver<RunEvent> {
        self.channels.lock().unwrap().entry(run).or_insert_with(|| broadcast::channel(1024).0).subscribe()
    }

    fn publish(&self, ev: &RunEvent) {
        if let Some(tx) = self.channels.lock().unwrap().get(&ev.run_id) {
            let _ = tx.send(ev.clone());
        }
    }

    pub fn emit(&self, run: Uuid, kind: EventKind) -> anyhow::Result<i64> {
        let ev = self.db.append_event(run, &kind)?;
        self.publish(&ev);
        Ok(ev.seq)
    }

    /// Registers a run that is driven outside the engine (CLI agents). False if already active.
    pub fn mark_active(&self, run: Uuid, ws: Uuid, token: CancellationToken) -> bool {
        let mut a = self.active.lock().unwrap();
        if a.contains_key(&run) {
            return false;
        }
        a.insert(run, (ws, token));
        true
    }

    pub fn unmark_active(&self, run: Uuid) {
        self.active.lock().unwrap().remove(&run);
    }

    /// Saves a status change and tells subscribers.
    pub fn set_status(&self, run: Uuid, status: RunStatus, error: Option<String>) -> anyhow::Result<()> {
        let Some(mut st) = self.db.run_state(run)? else { return Ok(()) };
        if st.status == status && error.is_none() {
            return Ok(());
        }
        st.status = status;
        if error.is_some() {
            st.error = error;
        }
        self.db.save_run(&st)?;
        self.emit(run, EventKind::StatusChanged { status })?;
        Ok(())
    }

    pub fn workspace_busy(&self, ws: Uuid) -> bool {
        self.active.lock().unwrap().values().any(|(w, _)| *w == ws)
    }

    pub fn cancel(&self, run: Uuid) -> bool {
        match self.active.lock().unwrap().get(&run) {
            Some((_, t)) => {
                t.cancel();
                true
            }
            None => false,
        }
    }

    pub fn notify_approval(&self, approval: Uuid) {
        if let Some(n) = self.approvals.lock().unwrap().get(&approval) {
            n.notify_waiters();
        }
    }

    fn approval_notify(&self, approval: Uuid) -> Arc<Notify> {
        self.approvals.lock().unwrap().entry(approval).or_default().clone()
    }

    /// Spawn the engine for a run (new, follow-up or recovered).
    pub fn start(self: &Arc<Self>, st: RunState) -> anyhow::Result<()> {
        let ws = self.db.workspace(st.workspace_id)?.ok_or_else(|| anyhow!("workspace not found"))?;
        let project = self.db.project(st.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        let token = CancellationToken::new();
        {
            let mut a = self.active.lock().unwrap();
            if a.contains_key(&st.id) {
                return Ok(());
            }
            a.insert(st.id, (st.workspace_id, token.clone()));
        }
        let me = self.clone();
        tokio::spawn(async move {
            let run_id = st.id;
            let result = async {
                let runtime = LocalRuntime::new(PathBuf::from(&ws.path), me.worktrees.home_path(ws.ws.id))?;
                let mut mcp = Vec::new();
                for cfg in &me.mcp_servers {
                    match McpClient::connect(cfg, runtime.root()).await {
                        Ok(c) => mcp.push(Arc::new(c)),
                        Err(e) => {
                            let _ = me.emit(run_id, EventKind::Error { message: format!("MCP {}: {e:#}", cfg.name) });
                        }
                    }
                }
                let engine = Engine {
                    model: me.gateway.clone(),
                    store: Arc::new(DbRunStore { mgr: me.clone() }),
                    tools: ToolBox { runtime, mcp, test_command: project.test_command.clone() },
                    cfg: EngineConfig {
                        max_steps: me.max_steps,
                        max_tokens: me.max_tokens,
                        approval_mode: project.approval_mode,
                        project_name: project.name.clone(),
                    },
                };
                let end = engine.drive(st, token).await;
                anyhow::Ok(end)
            }
            .await;
            if let Err(e) = result {
                // Setup failed before the engine could record anything.
                if let Ok(Some(mut st)) = me.db.run_state(run_id) {
                    st.status = RunStatus::Failed;
                    st.error = Some(format!("{e:#}"));
                    let _ = me.db.save_run(&st);
                    let _ = me.emit(run_id, EventKind::Error { message: format!("{e:#}") });
                    let _ = me.emit(run_id, EventKind::StatusChanged { status: RunStatus::Failed });
                }
            }
            me.active.lock().unwrap().remove(&run_id);
        });
        Ok(())
    }

    /// Resume every run that was not finished when the server stopped.
    pub fn recover(self: &Arc<Self>) {
        let ids = self.db.unfinished_runs().unwrap_or_default();
        for id in ids {
            match self.db.run_state(id) {
                Ok(Some(st)) if st.model.starts_with("cli:") => {
                    // A CLI agent process does not survive the app; its session can be continued.
                    let (status, err) = if st.mode == "terminal" {
                        (RunStatus::Completed, None)
                    } else {
                        (RunStatus::Cancelled, Some("ADE kapandığı için ajan durdu; mesaj göndererek devam edebilirsiniz".to_string()))
                    };
                    let _ = self.set_status(id, status, err);
                }
                Ok(Some(st)) => {
                    tracing::info!(run = %id, status = ?st.status, "recovering run");
                    if let Err(e) = self.start(st) {
                        tracing::error!(run = %id, "recovery failed: {e:#}");
                    }
                }
                _ => tracing::error!(run = %id, "cannot load run state"),
            }
        }
    }
}

struct DbRunStore {
    mgr: Arc<RunManager>,
}

#[async_trait]
impl RunStore for DbRunStore {
    async fn save(&self, st: &RunState) -> anyhow::Result<()> {
        self.mgr.db.save_run(st)
    }

    async fn emit(&self, run_id: Uuid, kind: EventKind) -> anyhow::Result<i64> {
        self.mgr.emit(run_id, kind)
    }

    async fn create_approval(&self, st: &RunState, call: &PendingCall, reason: &str) -> anyhow::Result<Uuid> {
        let id = self.mgr.db.create_approval(st.id, &call.id, &call.name, &call.input, reason)?;
        self.mgr.db.audit(Some(st.user_id), Some(st.project_id), Some(st.id), "approval_requested",
            &json!({"approval_id": id, "tool": call.name, "input": call.input, "reason": reason}));
        Ok(id)
    }

    async fn wait_approval(&self, id: Uuid, cancel: &CancellationToken) -> anyhow::Result<Option<ApprovalOutcome>> {
        let notify = self.mgr.approval_notify(id);
        loop {
            let notified = notify.notified();
            let row = self.mgr.db.approval(id)?.ok_or_else(|| anyhow!("approval {id} vanished"))?;
            match row.status.as_str() {
                "approved" | "rejected" => {
                    self.mgr.approvals.lock().unwrap().remove(&id);
                    return Ok(Some(ApprovalOutcome { approved: row.status == "approved", note: row.note }));
                }
                _ => {}
            }
            tokio::select! {
                _ = notified => {}
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
                _ = cancel.cancelled() => return Ok(None),
            }
        }
    }

    async fn record_checkpoint(&self, st: &RunState, commit: &str) -> anyhow::Result<Uuid> {
        self.mgr.db.add_checkpoint(st.id, st.step, commit)
    }

    async fn audit(&self, st: &RunState, action: &str, detail: Value) {
        self.mgr.db.audit(Some(st.user_id), Some(st.project_id), Some(st.id), action, &detail);
    }
}
