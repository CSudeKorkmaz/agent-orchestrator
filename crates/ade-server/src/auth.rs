//! API-key → session-token authentication (MVP stand-in for OIDC).
//!
//! * API keys (`ade_k_…`) are long-lived, shown once, stored as SHA-256.
//! * Session tokens (`ade_s_…`) are short-lived, opaque, stored as SHA-256.
//! * WebSocket tickets are single-use, 30 s, in memory.

use crate::api::{AppError, AppState};
use ade_protocol::User;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use chrono::{DateTime, Duration, Utc};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::Mutex;
use uuid::Uuid;

pub fn random_secret(prefix: &str) -> String {
    // Two v4 UUIDs = 244 bits from the OS CSPRNG.
    format!("{prefix}{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub fn hash(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

#[derive(Default)]
pub struct Tickets(Mutex<HashMap<String, (Uuid, DateTime<Utc>)>>);

impl Tickets {
    pub fn issue(&self, user: Uuid) -> (String, DateTime<Utc>) {
        let t = random_secret("ade_t_");
        let exp = Utc::now() + Duration::seconds(30);
        let mut m = self.0.lock().unwrap();
        m.retain(|_, (_, e)| *e > Utc::now());
        m.insert(t.clone(), (user, exp));
        (t, exp)
    }

    pub fn redeem(&self, t: &str) -> Option<Uuid> {
        let (u, exp) = self.0.lock().unwrap().remove(t)?;
        (exp > Utc::now()).then_some(u)
    }
}

/// Extractor: a valid `Authorization: Bearer <session token>`.
pub struct AuthUser {
    pub user: User,
    pub token_hash: String,
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = AppError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, Self::Rejection> {
        let token = parts
            .headers
            .get(axum::http::header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
            .ok_or_else(|| AppError::unauthorized("missing bearer token"))?;
        let h = hash(token);
        let user = state.db.user_by_session(&h)?.ok_or_else(|| AppError::unauthorized("invalid or expired session"))?;
        Ok(AuthUser { user, token_hash: h })
    }
}
