//! The run loop: Plan → Tool call → (Approval) → Observe → Checkpoint → Plan …
//!
//! Every transition is persisted through [`RunStore::save`] *before* the next
//! side effect, so `drive` can be called again on a reloaded [`RunState`]
//! (client reconnect is irrelevant; server restart resumes where it stopped).

use crate::policy::approval_reason;
use crate::tools::ToolBox;
use crate::{checkpoint, ModelClient, PendingCall, RunState, RunStore};
use ade_llm::{Block, LlmRequest, Message, Role, StopReason};
use ade_protocol::{ApprovalMode, EventKind, RunStatus};
use serde_json::json;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub struct EngineConfig {
    pub max_steps: u32,
    pub max_tokens: u32,
    pub approval_mode: ApprovalMode,
    pub project_name: String,
}

pub struct Engine {
    pub model: Arc<dyn ModelClient>,
    pub store: Arc<dyn RunStore>,
    pub tools: ToolBox,
    pub cfg: EngineConfig,
}

impl Engine {
    fn system_prompt(&self) -> String {
        format!(
            "You are ADE, an autonomous software engineering agent working inside an isolated git worktree \
             of the project \"{}\". All paths are relative to the worktree root.\n\
             - Explore before you change things: list_dir, search_code, read_file.\n\
             - Prefer edit_file for small changes; use write_file for new files.\n\
             - Run the tests (run_tests or run_command) after changes when possible.\n\
             - Some actions require a human's approval; if one is rejected, adapt instead of retrying the same action.\n\
             - Do not try to access anything outside the worktree, and never print secrets.\n\
             - When finished, reply with a short summary of what you changed and how you verified it.",
            self.cfg.project_name
        )
    }

    async fn set_status(&self, st: &mut RunState, s: RunStatus) -> anyhow::Result<()> {
        if st.status != s {
            st.status = s;
            self.store.save(st).await?;
            self.store.emit(st.id, EventKind::StatusChanged { status: s }).await?;
        }
        Ok(())
    }

    async fn fail(&self, st: &mut RunState, msg: String) {
        tracing::warn!(run = %st.id, "run failed: {msg}");
        st.error = Some(msg.clone());
        let _ = self.store.emit(st.id, EventKind::Error { message: msg }).await;
        let _ = self.set_status(st, RunStatus::Failed).await;
    }

    /// Drive a run until it reaches a terminal state or `cancel` fires.
    pub async fn drive(&self, mut st: RunState, cancel: CancellationToken) -> RunState {
        if let Err(e) = self.drive_inner(&mut st, &cancel).await {
            if !st.status.is_terminal() {
                self.fail(&mut st, format!("{e:#}")).await;
            }
        }
        st
    }

    async fn drive_inner(&self, st: &mut RunState, cancel: &CancellationToken) -> anyhow::Result<()> {
        // Crash recovery: a call that was executing when the server died has an unknown outcome.
        if let Some(call_id) = st.in_flight.take() {
            let msg = "Interrupted: the server restarted while this tool was running; its effect is unknown. \
                       Inspect the workspace before retrying.";
            st.results.push(Block::ToolResult { tool_use_id: call_id.clone(), content: msg.into(), is_error: true });
            st.pending.retain(|p| p.id != call_id);
            st.mutated = true;
            self.store.emit(st.id, EventKind::ToolResult { call_id, output: msg.into(), is_error: true }).await?;
            self.store.save(st).await?;
        }

        loop {
            if cancel.is_cancelled() {
                self.set_status(st, RunStatus::Cancelled).await?;
                return Ok(());
            }
            if st.status.is_terminal() {
                return Ok(());
            }

            // 1. Resolve pending tool calls one at a time.
            if !st.pending.is_empty() {
                self.process_next_call(st, cancel).await?;
                continue;
            }

            // 2. Batch done → hand results back to the model, checkpoint if files changed.
            if !st.results.is_empty() {
                let results = std::mem::take(&mut st.results);
                st.messages.push(Message { role: Role::User, content: results });
                if st.mutated {
                    self.set_status(st, RunStatus::Checkpointing).await?;
                    match checkpoint::create(self.tools.runtime.root(), st.id, st.step).await {
                        Ok(commit) => {
                            let id = self.store.record_checkpoint(st, &commit).await?;
                            self.store
                                .emit(st.id, EventKind::Checkpoint { checkpoint_id: id, step: st.step, commit })
                                .await?;
                        }
                        Err(e) => {
                            self.store.emit(st.id, EventKind::Error { message: format!("checkpoint failed: {e:#}") }).await?;
                        }
                    }
                    st.mutated = false;
                }
                self.store.save(st).await?;
            }

            // 3. Plan: ask the model what to do next.
            if st.step >= self.cfg.max_steps {
                self.fail(st, format!("step limit reached ({})", self.cfg.max_steps)).await;
                return Ok(());
            }
            self.set_status(st, RunStatus::Planning).await?;
            let req = LlmRequest {
                model: st.model.clone(),
                system: self.system_prompt(),
                messages: st.messages.clone(),
                tools: self.tools.specs(),
                max_tokens: self.cfg.max_tokens,
            };
            let ctx = st.ctx();
            let resp = tokio::select! {
                r = self.model.complete(&ctx, req) => r?,
                _ = cancel.cancelled() => continue,
            };
            st.step += 1;
            self.store
                .emit(st.id, EventKind::Usage {
                    model: st.model.clone(),
                    input_tokens: resp.usage.input_tokens,
                    output_tokens: resp.usage.output_tokens,
                })
                .await?;
            let text = resp.message.text();
            if !text.trim().is_empty() {
                self.store.emit(st.id, EventKind::AssistantText { text }).await?;
            }
            let calls = resp.message.tool_uses();
            for (id, name, input) in &calls {
                self.store
                    .emit(st.id, EventKind::ToolCall { call_id: id.clone(), name: name.clone(), input: input.clone() })
                    .await?;
            }
            st.messages.push(resp.message);
            st.pending = calls.into_iter().map(|(id, name, input)| PendingCall { id, name, input }).collect();
            self.store.save(st).await?;

            if st.pending.is_empty() {
                match resp.stop {
                    StopReason::Refusal => self.fail(st, "the model declined this request".into()).await,
                    StopReason::MaxTokens => self.fail(st, "the model hit max_tokens before finishing".into()).await,
                    _ => self.set_status(st, RunStatus::Completed).await?,
                }
                return Ok(());
            }
        }
    }

    async fn process_next_call(&self, st: &mut RunState, cancel: &CancellationToken) -> anyhow::Result<()> {
        let call = st.pending[0].clone();

        // Human-in-the-loop gate.
        let approval_id = match st.awaiting {
            Some(id) => Some(id),
            None => match approval_reason(self.cfg.approval_mode, &call.name, &call.input) {
                Some(reason) => {
                    let id = self.store.create_approval(st, &call, &reason).await?;
                    st.awaiting = Some(id);
                    self.set_status(st, RunStatus::AwaitingApproval).await?;
                    self.store
                        .emit(st.id, EventKind::ApprovalRequested {
                            approval_id: id,
                            call_id: call.id.clone(),
                            name: call.name.clone(),
                            input: call.input.clone(),
                            reason,
                        })
                        .await?;
                    Some(id)
                }
                None => None,
            },
        };
        if let Some(id) = approval_id {
            if st.status != RunStatus::AwaitingApproval {
                self.set_status(st, RunStatus::AwaitingApproval).await?;
            }
            let Some(outcome) = self.store.wait_approval(id, cancel).await? else {
                return Ok(()); // cancelled; the main loop handles it
            };
            st.awaiting = None;
            if !outcome.approved {
                let msg = format!(
                    "The user rejected this action.{}",
                    outcome.note.map(|n| format!(" Reason: {n}")).unwrap_or_default()
                );
                self.finish_call(st, &call, msg, true, false).await?;
                return Ok(());
            }
        }

        // Execute → observe.
        self.set_status(st, RunStatus::Executing).await?;
        st.in_flight = Some(call.id.clone());
        self.store.save(st).await?;
        self.store
            .audit(st, "tool_call", json!({"tool": call.name, "input": redact_input(&call.input)}))
            .await;
        let out = self.tools.execute(&call.name, &call.input, cancel).await;
        st.in_flight = None;
        self.finish_call(st, &call, out.content, out.is_error, out.mutated).await
    }

    async fn finish_call(&self, st: &mut RunState, call: &PendingCall, output: String, is_error: bool, mutated: bool) -> anyhow::Result<()> {
        self.store
            .emit(st.id, EventKind::ToolResult { call_id: call.id.clone(), output: output.clone(), is_error })
            .await?;
        st.results.push(Block::ToolResult { tool_use_id: call.id.clone(), content: output, is_error });
        st.mutated |= mutated;
        st.pending.remove(0);
        self.store.save(st).await
    }
}

/// Keep audit rows small: file contents are summarized, commands kept verbatim.
fn redact_input(v: &serde_json::Value) -> serde_json::Value {
    let mut v = v.clone();
    for k in ["content", "new_text", "old_text"] {
        if let Some(s) = v.get(k).and_then(|x| x.as_str()).map(|s| s.len()) {
            v[k] = json!(format!("<{s} bytes>"));
        }
    }
    v
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime::LocalRuntime;
    use crate::{ApprovalOutcome, RunContext};
    use ade_llm::mock::MockProvider;
    use ade_llm::{LlmProvider, LlmResponse};
    use async_trait::async_trait;
    use std::sync::Mutex;
    use uuid::Uuid;

    struct Mock;
    #[async_trait]
    impl ModelClient for Mock {
        async fn complete(&self, _: &RunContext, req: LlmRequest) -> anyhow::Result<LlmResponse> {
            MockProvider.complete(req).await
        }
    }

    #[derive(Default)]
    struct MemStore {
        events: Mutex<Vec<EventKind>>,
        approve: bool,
    }
    #[async_trait]
    impl RunStore for MemStore {
        async fn save(&self, _: &RunState) -> anyhow::Result<()> {
            Ok(())
        }
        async fn emit(&self, _: Uuid, kind: EventKind) -> anyhow::Result<i64> {
            let mut e = self.events.lock().unwrap();
            e.push(kind);
            Ok(e.len() as i64)
        }
        async fn create_approval(&self, _: &RunState, _: &PendingCall, _: &str) -> anyhow::Result<Uuid> {
            Ok(Uuid::new_v4())
        }
        async fn wait_approval(&self, _: Uuid, _: &CancellationToken) -> anyhow::Result<Option<ApprovalOutcome>> {
            Ok(Some(ApprovalOutcome { approved: self.approve, note: Some("no".into()) }))
        }
        async fn record_checkpoint(&self, _: &RunState, _: &str) -> anyhow::Result<Uuid> {
            Ok(Uuid::new_v4())
        }
        async fn audit(&self, _: &RunState, _: &str, _: serde_json::Value) {}
    }

    async fn run(approve: bool) -> (RunState, Vec<EventKind>, tempfile::TempDir) {
        let d = tempfile::tempdir().unwrap();
        let r = d.path();
        for a in [&["init", "-q"][..], &["commit", "-q", "--allow-empty", "-m", "init"]] {
            checkpoint::git(r, a, None).await.unwrap();
        }
        let store = Arc::new(MemStore { approve, ..Default::default() });
        let engine = Engine {
            model: Arc::new(Mock),
            store: store.clone(),
            tools: ToolBox {
                runtime: LocalRuntime::new(r.into(), r.join(".ade-home")).unwrap(),
                mcp: vec![],
                test_command: None,
            },
            cfg: EngineConfig { max_steps: 20, max_tokens: 1000, approval_mode: ApprovalMode::Risky, project_name: "t".into() },
        };
        let u = Uuid::new_v4();
        let st = RunState::new(Uuid::new_v4(), u, u, u, "mock".into(), "test görevi".into());
        let st = engine.drive(st, CancellationToken::new()).await;
        let ev = store.events.lock().unwrap().clone();
        (st, ev, d)
    }

    #[tokio::test]
    async fn full_loop_with_approval() {
        let (st, ev, d) = run(true).await;
        assert_eq!(st.status, RunStatus::Completed, "{:?}", st.error);
        assert!(ev.iter().any(|e| matches!(e, EventKind::ApprovalRequested { name, .. } if name == "run_command")));
        assert!(ev.iter().any(|e| matches!(e, EventKind::Checkpoint { .. })));
        let notes = std::fs::read_to_string(d.path().join("ADE_NOTES.md")).unwrap();
        assert!(notes.contains("test görevi") && notes.contains("ajan buradaydı"));
    }

    #[tokio::test]
    async fn rejected_approval_is_reported_to_model() {
        let (st, ev, d) = run(false).await;
        assert_eq!(st.status, RunStatus::Completed);
        assert!(ev.iter().any(|e| matches!(e, EventKind::ToolResult { output, is_error: true, .. } if output.contains("rejected"))));
        let notes = std::fs::read_to_string(d.path().join("ADE_NOTES.md")).unwrap();
        assert!(!notes.contains("ajan buradaydı"));
    }
}
