//! API-key sign-in. The key plays the role an OIDC refresh token will play
//! later: stored in the OS keychain, exchanged for a short-lived session token.

use ade_protocol::{TokenRequest, TokenResponse, User};
use anyhow::{bail, Context};
use std::path::PathBuf;
use tauri::Manager;

const KEYRING_SERVICE: &str = "com.company.ade";

pub struct Session {
    pub server: String,
    pub token: String,
    pub user: User,
}

pub fn normalize_server(url: &str) -> anyhow::Result<String> {
    let u = url.trim().trim_end_matches('/').to_string();
    let is_local = ["http://localhost", "http://127.0.0.1", "http://[::1]"].iter().any(|p| u.starts_with(p));
    if !(u.starts_with("https://") || is_local) {
        bail!("The server address must start with https:// (http://localhost is accepted for local development)");
    }
    Ok(u)
}

pub async fn exchange(http: &reqwest::Client, server: &str, api_key: &str) -> anyhow::Result<Session> {
    let resp = http
        .post(format!("{server}/v1/auth/token"))
        .json(&TokenRequest { api_key: api_key.to_string() })
        .send()
        .await
        .context("Could not reach the server")?;
    if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
        bail!("The API key is invalid or has been revoked");
    }
    if !resp.status().is_success() {
        bail!("Server error: {}", resp.status());
    }
    let t: TokenResponse = resp.json().await?;
    Ok(Session { server: server.to_string(), token: t.session_token, user: t.user })
}

fn entry(server: &str) -> anyhow::Result<keyring::Entry> {
    Ok(keyring::Entry::new(KEYRING_SERVICE, server)?)
}

pub fn store_key(server: &str, key: &str) -> anyhow::Result<()> {
    entry(server)?.set_password(key).context("Could not store the key in the operating system keychain")
}

pub fn load_key(server: &str) -> anyhow::Result<Option<String>> {
    match entry(server)?.get_password() {
        Ok(k) => Ok(Some(k)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn delete_key(server: &str) -> anyhow::Result<()> {
    match entry(server)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

/// Only the (non-secret) server URL is stored on disk, to know which keychain entry to read.
fn server_file(app: &tauri::AppHandle) -> Option<PathBuf> {
    app.path().app_config_dir().ok().map(|d| d.join("server_url"))
}

pub fn remember_server(app: &tauri::AppHandle, server: &str) -> anyhow::Result<()> {
    if let Some(f) = server_file(app) {
        std::fs::create_dir_all(f.parent().unwrap())?;
        std::fs::write(f, server)?;
    }
    Ok(())
}

/// After signing out of a team server the app returns to the local engine.
pub fn forget_server(app: &tauri::AppHandle) {
    if let Some(f) = server_file(app) {
        let _ = std::fs::remove_file(f);
    }
}

pub fn last_server(app: &tauri::AppHandle) -> Option<String> {
    std::fs::read_to_string(server_file(app)?).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

#[cfg(test)]
mod tests {
    /// Touches the real OS keychain; run with `cargo test -p ade-desktop -- --ignored`.
    #[test]
    #[ignore]
    fn keyring_round_trip() {
        let server = "http://127.0.0.1:0/ade-keyring-selftest";
        super::store_key(server, "ade_k_selftest").unwrap();
        assert_eq!(super::load_key(server).unwrap().as_deref(), Some("ade_k_selftest"));
        super::delete_key(server).unwrap();
        assert_eq!(super::load_key(server).unwrap(), None);
    }

    #[test]
    fn server_url_must_be_https_or_local() {
        assert!(super::normalize_server("https://ade.corp/").is_ok());
        assert!(super::normalize_server("http://localhost:8787").is_ok());
        assert!(super::normalize_server("http://ade.corp").is_err());
    }
}
