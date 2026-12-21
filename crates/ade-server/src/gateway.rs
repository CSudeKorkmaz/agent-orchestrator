//! Hybrid AI gateway: model registry, data-residency policy, audit.
//! Provider API keys live only here (read from env at startup).

use crate::config::{ModelConfig, ProviderKind};
use crate::db::Db;
use ade_agent::{ModelClient, RunContext};
use ade_llm::{anthropic::AnthropicProvider, mock::MockProvider, openai::OpenAiCompatProvider};
use ade_llm::{LlmProvider, LlmRequest, LlmResponse};
use ade_protocol::ModelInfo;
use anyhow::{anyhow, bail};
use async_trait::async_trait;
use serde_json::json;
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Instant;

struct Entry {
    info: ModelInfo,
    provider_model: String,
    provider: Arc<dyn LlmProvider>,
}

pub struct Gateway {
    db: Db,
    models: BTreeMap<String, Entry>,
}

impl Gateway {
    pub fn new(db: Db, cfgs: &[ModelConfig]) -> Self {
        let http = ade_llm::http_client();
        let mut models = BTreeMap::new();
        for c in cfgs {
            let key = c.api_key_env.as_ref().and_then(|e| std::env::var(e).ok()).filter(|k| !k.is_empty());
            let provider: Arc<dyn LlmProvider> = match c.provider {
                ProviderKind::Mock => Arc::new(MockProvider),
                ProviderKind::Anthropic => match key {
                    Some(api_key) => Arc::new(AnthropicProvider {
                        base_url: c.base_url.clone().unwrap_or_else(|| "https://api.anthropic.com".into()),
                        api_key,
                        effort: c.effort.clone(),
                        fallbacks: c.fallbacks,
                        http: http.clone(),
                    }),
                    None => {
                        tracing::warn!(model = %c.id, env = ?c.api_key_env, "model disabled: API key env var not set");
                        continue;
                    }
                },
                ProviderKind::OpenaiCompat => {
                    let Some(base_url) = c.base_url.clone() else {
                        tracing::warn!(model = %c.id, "model disabled: base_url missing");
                        continue;
                    };
                    if c.api_key_env.is_some() && key.is_none() {
                        tracing::warn!(model = %c.id, "model disabled: API key env var not set");
                        continue;
                    }
                    Arc::new(OpenAiCompatProvider { base_url, api_key: key, http: http.clone() })
                }
            };
            let info = ModelInfo {
                id: c.id.clone(),
                display_name: c.display_name.clone().unwrap_or_else(|| c.id.clone()),
                provider: provider.name().to_string(),
                external: c.external,
            };
            models.insert(c.id.clone(), Entry { info, provider_model: c.model.clone(), provider });
        }
        Self { db, models }
    }

    pub fn list(&self) -> Vec<ModelInfo> {
        self.models.values().map(|e| e.info.clone()).collect()
    }

    /// Policy check usable before a run starts (fail fast in the API).
    pub fn check(&self, model: &str, allow_external: bool) -> anyhow::Result<()> {
        let e = self.models.get(model).ok_or_else(|| anyhow!("unknown model '{model}'"))?;
        if e.info.external && !allow_external {
            bail!("model '{model}' is external and this project does not allow external LLMs");
        }
        Ok(())
    }
}

#[async_trait]
impl ModelClient for Gateway {
    async fn complete(&self, ctx: &RunContext, mut req: LlmRequest) -> anyhow::Result<LlmResponse> {
        // Calls outside a run (e.g. drafting a commit message) carry a nil run id.
        let run = (!ctx.run_id.is_nil()).then_some(ctx.run_id);
        let project = self.db.project(ctx.project_id)?.ok_or_else(|| anyhow!("project not found"))?;
        if let Err(e) = self.check(&ctx.model, project.allow_external_llm) {
            self.db.audit(Some(ctx.user_id), Some(ctx.project_id), run, "llm_blocked",
                &json!({"model": ctx.model, "reason": e.to_string()}));
            return Err(e);
        }
        let e = &self.models[&ctx.model];
        req.model = e.provider_model.clone();
        let t0 = Instant::now();
        let r = e.provider.complete(req).await;
        let ms = t0.elapsed().as_millis() as u64;
        match &r {
            Ok(resp) => self.db.audit(Some(ctx.user_id), Some(ctx.project_id), run, "llm_call", &json!({
                "model": ctx.model, "provider": e.info.provider, "provider_model": e.provider_model,
                "external": e.info.external, "input_tokens": resp.usage.input_tokens,
                "output_tokens": resp.usage.output_tokens, "stop": format!("{:?}", resp.stop), "latency_ms": ms
            })),
            Err(err) => self.db.audit(Some(ctx.user_id), Some(ctx.project_id), run, "llm_error",
                &json!({"model": ctx.model, "error": err.to_string(), "latency_ms": ms})),
        }
        r
    }
}
