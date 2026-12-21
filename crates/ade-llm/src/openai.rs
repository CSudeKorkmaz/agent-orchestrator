//! OpenAI-compatible Chat Completions (OpenAI, and in-house vLLM servers
//! started with `--enable-auto-tool-choice --tool-call-parser <parser>`).

use crate::{Block, LlmProvider, LlmRequest, LlmResponse, Message, Role, StopReason, Usage};
use anyhow::{bail, Context};
use async_trait::async_trait;
use serde_json::{json, Value};

pub struct OpenAiCompatProvider {
    pub base_url: String,
    pub api_key: Option<String>,
    pub http: reqwest::Client,
}

impl OpenAiCompatProvider {
    pub fn build_body(req: &LlmRequest) -> Value {
        let mut msgs = vec![json!({"role": "system", "content": req.system})];
        for m in &req.messages {
            match m.role {
                Role::User => {
                    // Tool results become separate `tool` messages; text stays a user message.
                    let mut text = String::new();
                    for b in &m.content {
                        match b {
                            Block::ToolResult { tool_use_id, content, is_error } => {
                                let c = if *is_error { format!("ERROR: {content}") } else { content.clone() };
                                msgs.push(json!({"role": "tool", "tool_call_id": tool_use_id, "content": c}));
                            }
                            Block::Text { text: t } => {
                                if !text.is_empty() {
                                    text.push('\n');
                                }
                                text.push_str(t);
                            }
                            _ => {}
                        }
                    }
                    if !text.is_empty() {
                        msgs.push(json!({"role": "user", "content": text}));
                    }
                }
                Role::Assistant => {
                    let calls: Vec<Value> = m
                        .tool_uses()
                        .into_iter()
                        .map(|(id, name, input)| json!({
                            "id": id, "type": "function",
                            "function": {"name": name, "arguments": input.to_string()}
                        }))
                        .collect();
                    let mut am = json!({"role": "assistant", "content": m.text()});
                    if !calls.is_empty() {
                        am["tool_calls"] = Value::Array(calls);
                    }
                    msgs.push(am);
                }
            }
        }
        let tools: Vec<Value> = req
            .tools
            .iter()
            .map(|t| json!({"type": "function", "function": {
                "name": t.name, "description": t.description, "parameters": t.input_schema
            }}))
            .collect();
        let mut body = json!({"model": req.model, "messages": msgs, "max_tokens": req.max_tokens});
        if !tools.is_empty() {
            body["tools"] = Value::Array(tools);
            body["tool_choice"] = json!("auto");
        }
        body
    }
}

#[async_trait]
impl LlmProvider for OpenAiCompatProvider {
    fn name(&self) -> &str {
        "openai_compat"
    }

    async fn complete(&self, req: LlmRequest) -> anyhow::Result<LlmResponse> {
        let body = Self::build_body(&req);
        let mut rb = self
            .http
            .post(format!("{}/chat/completions", self.base_url.trim_end_matches('/')))
            .json(&body);
        if let Some(k) = &self.api_key {
            rb = rb.bearer_auth(k);
        }
        let resp = rb.send().await.context("openai-compatible request failed")?;
        let status = resp.status();
        let v: Value = resp.json().await.context("openai-compatible response was not JSON")?;
        if !status.is_success() {
            let msg = v.pointer("/error/message").and_then(Value::as_str).unwrap_or("unknown error");
            bail!("openai-compatible API {status}: {msg}");
        }
        let choice = &v["choices"][0];
        let msg = &choice["message"];
        let mut content = Vec::new();
        if let Some(t) = msg["content"].as_str().filter(|t| !t.is_empty()) {
            content.push(Block::Text { text: t.to_string() });
        }
        for c in msg["tool_calls"].as_array().cloned().unwrap_or_default() {
            let args = c.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("{}");
            content.push(Block::ToolUse {
                id: c["id"].as_str().unwrap_or_default().to_string(),
                name: c.pointer("/function/name").and_then(Value::as_str).unwrap_or_default().to_string(),
                // A model that emits invalid JSON gets an error tool_result from the engine.
                input: serde_json::from_str(args).unwrap_or_else(|_| json!({"__invalid_json": args})),
            });
        }
        let has_tools = content.iter().any(|b| matches!(b, Block::ToolUse { .. }));
        let stop = match choice["finish_reason"].as_str() {
            _ if has_tools => StopReason::ToolUse,
            Some("stop") => StopReason::EndTurn,
            Some("length") => StopReason::MaxTokens,
            Some("content_filter") => StopReason::Refusal,
            Some(o) => StopReason::Other(o.to_string()),
            None => StopReason::EndTurn,
        };
        Ok(LlmResponse {
            message: Message { role: Role::Assistant, content },
            stop,
            usage: Usage {
                input_tokens: v.pointer("/usage/prompt_tokens").and_then(Value::as_u64).unwrap_or(0),
                output_tokens: v.pointer("/usage/completion_tokens").and_then(Value::as_u64).unwrap_or(0),
            },
        })
    }
}
