//! Deterministic scripted "model" for end-to-end tests without API keys.
//!
//! Script (driven by how many tool results are already in the conversation):
//! 1. list_dir            (auto-approved)
//! 2. search_code "TODO"  (auto-approved)
//! 3. write_file ADE_NOTES.md (checkpointed)
//! 4. run_command         (needs human approval in `risky` mode)
//! 5. final answer

use crate::{Block, LlmProvider, LlmRequest, LlmResponse, Message, Role, StopReason, Usage};
use async_trait::async_trait;
use serde_json::json;

pub struct MockProvider;

#[async_trait]
impl LlmProvider for MockProvider {
    fn name(&self) -> &str {
        "mock"
    }

    async fn complete(&self, req: LlmRequest) -> anyhow::Result<LlmResponse> {
        tokio_sleep().await;
        let prompt = req.messages.first().map(|m| m.text()).unwrap_or_default();
        let done = req
            .messages
            .iter()
            .flat_map(|m| m.content.iter())
            .filter(|b| matches!(b, Block::ToolResult { .. }))
            .count();
        let step = |text: &str, name: &str, input: serde_json::Value| {
            vec![
                Block::Text { text: text.to_string() },
                Block::ToolUse { id: format!("mock_{done}"), name: name.to_string(), input },
            ]
        };
        let (content, stop) = match done {
            0 => (step("Önce depoya bakıyorum.", "list_dir", json!({"path": "."})), StopReason::ToolUse),
            1 => (step("TODO'ları arıyorum.", "search_code", json!({"pattern": "TODO"})), StopReason::ToolUse),
            2 => (
                step(
                    "Notlarımı bir dosyaya yazıyorum.",
                    "write_file",
                    json!({"path": "ADE_NOTES.md", "content": format!("# ADE notları\n\nGörev: {prompt}\n")}),
                ),
                StopReason::ToolUse,
            ),
            3 => (
                step(
                    "Değişikliği doğrulamak için bir komut çalıştıracağım.",
                    "run_command",
                    json!({"command": "echo 'ajan buradaydı' >> ADE_NOTES.md && wc -l ADE_NOTES.md"}),
                ),
                StopReason::ToolUse,
            ),
            _ => (
                vec![Block::Text { text: "Bitti: depoyu inceledim, ADE_NOTES.md dosyasını oluşturdum.".into() }],
                StopReason::EndTurn,
            ),
        };
        Ok(LlmResponse {
            message: Message { role: Role::Assistant, content },
            stop,
            usage: Usage { input_tokens: 100, output_tokens: 20 },
        })
    }
}

async fn tokio_sleep() {
    // Small delay so the UI visibly progresses step by step.
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
}
