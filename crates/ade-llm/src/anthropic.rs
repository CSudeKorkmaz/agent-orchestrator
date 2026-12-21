//! Anthropic Messages API over raw HTTP (Rust has no official Anthropic SDK).

use crate::{Block, LlmProvider, LlmRequest, LlmResponse, Message, Role, StopReason, Usage};
use anyhow::{anyhow, bail, Context};
use async_trait::async_trait;
use serde_json::{json, Value};

pub const API_VERSION: &str = "2026-10-21";
const FALLBACK_BETA: &str = "server-side-fallback-2026-07-01";

pub struct AnthropicProvider {
    pub base_url: String,
    pub api_key: String,
    /// `output_config.effort`: low | medium | high | xhigh | max.
    pub effort: Option<String>,
    /// Send `fallbacks: "default"` so a safety-classifier refusal is retried
    /// server-side on a fallback model instead of just stopping.
    pub fallbacks: bool,
    pub http: reqwest::Client,
}

impl AnthropicProvider {
    fn block_to_wire(b: &Block) -> Option<Value> {
        Some(match b {
            Block::Text { text } => json!({"type": "text", "text": text}),
            Block::ToolUse { id, name, input } => {
                json!({"type": "tool_use", "id": id, "name": name, "input": input})
            }
            Block::ToolResult { tool_use_id, content, is_error } => json!({
                "type": "tool_result", "tool_use_id": tool_use_id,
                "content": content, "is_error": is_error
            }),
            Block::Opaque { provider, value } if provider == "anthropic" => value.clone(),
            Block::Opaque { .. } => return None,
        })
    }

    fn wire_to_block(v: Value) -> Block {
        match v.get("type").and_then(Value::as_str) {
            Some("text") => Block::Text { text: v["text"].as_str().unwrap_or_default().to_string() },
            Some("tool_use") => Block::ToolUse {
                id: v["id"].as_str().unwrap_or_default().to_string(),
                name: v["name"].as_str().unwrap_or_default().to_string(),
                input: v.get("input").cloned().unwrap_or(json!({})),
            },
            // thinking / redacted_thinking / fallback / anything new: keep verbatim.
            _ => Block::Opaque { provider: "anthropic".into(), value: v },
        }
    }

    pub fn build_body(&self, req: &LlmRequest) -> Value {
        let messages: Vec<Value> = req
            .messages
            .iter()
            .map(|m| {
                json!({
                    "role": match m.role { Role::User => "user", Role::Assistant => "assistant" },
                    "content": m.content.iter().filter_map(Self::block_to_wire).collect::<Vec<_>>(),
                })
            })
            .collect();
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| json!({"name": t.name, "description": t.description, "input_schema": t.input_schema}))
            .collect();
        let mut body = json!({
            "model": req.model,
            "max_tokens": req.max_tokens,
            "system": req.system,
            "messages": messages,
        });
        if !tools.is_empty() {
            body["tools"] = Value::Array(tools);
        }
        if let Some(effort) = &self.effort {
            body["output_config"] = json!({"effort": effort});
        }
        if self.fallbacks {
            body["fallbacks"] = json!("default");
        }
        body
    }
}

#[async_trait]
impl LlmProvider for AnthropicProvider {
    fn name(&self) -> &str {
        "anthropic"
    }

    async fn complete(&self, req: LlmRequest) -> anyhow::Result<LlmResponse> {
        let body = self.build_body(&req);
        let mut rb = self
            .http
            .post(format!("{}/v1/messages", self.base_url.trim_end_matches('/')))
            .header("x-api-key", &self.api_key)
            .header("anthropic-version", API_VERSION)
            .json(&body);
        if self.fallbacks {
            rb = rb.header("anthropic-beta", FALLBACK_BETA);
        }
        let resp = rb.send().await.context("anthropic request failed")?;
        let status = resp.status();
        let v: Value = resp.json().await.context("anthropic response was not JSON")?;
        if !status.is_success() {
            let msg = v.pointer("/error/message").and_then(Value::as_str).unwrap_or("unknown error");
            bail!("anthropic API {status}: {msg}");
        }
        let stop = match v["stop_reason"].as_str() {
            Some("end_turn") | Some("stop_sequence") => StopReason::EndTurn,
            Some("tool_use") => StopReason::ToolUse,
            Some("max_tokens") => StopReason::MaxTokens,
            Some("refusal") => StopReason::Refusal,
            Some(other) => StopReason::Other(other.to_string()),
            None => return Err(anyhow!("anthropic response missing stop_reason")),
        };
        let content = v["content"].as_array().cloned().unwrap_or_default();
        Ok(LlmResponse {
            message: Message {
                role: Role::Assistant,
                content: content.into_iter().map(Self::wire_to_block).collect(),
            },
            stop,
            usage: Usage {
                input_tokens: v.pointer("/usage/input_tokens").and_then(Value::as_u64).unwrap_or(0),
                output_tokens: v.pointer("/usage/output_tokens").and_then(Value::as_u64).unwrap_or(0),
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ToolSpec;

    #[test]
    fn body_round_trips_opaque_thinking_blocks() {
        let p = AnthropicProvider {
            base_url: "x".into(),
            api_key: "k".into(),
            effort: Some("high".into()),
            fallbacks: true,
            http: reqwest::Client::new(),
        };
        let thinking = json!({"type": "thinking", "thinking": "", "signature": "abc"});
        let assistant = Message {
            role: Role::Assistant,
            content: vec![
                AnthropicProvider::wire_to_block(thinking.clone()),
                Block::ToolUse { id: "t1".into(), name: "list_dir".into(), input: json!({}) },
            ],
        };
        let req = LlmRequest {
            model: "claude-opus-5-5".into(),
            system: "s".into(),
            messages: vec![Message::user_text("hi"), assistant],
            tools: vec![ToolSpec { name: "list_dir".into(), description: "d".into(), input_schema: json!({"type":"object"}) }],
            max_tokens: 1000,
        };
        let body = p.build_body(&req);
        assert_eq!(body["messages"][1]["content"][0], thinking);
        assert_eq!(body["output_config"]["effort"], "high");
        assert_eq!(body["fallbacks"], "default");
        assert!(body.get("temperature").is_none());
    }
}
