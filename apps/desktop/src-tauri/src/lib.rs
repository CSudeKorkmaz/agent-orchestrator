//! Tauri core. ADE runs locally: at startup the app starts the ADE engine
//! (`ade_server::start_local`) on a random 127.0.0.1 port and signs in to it
//! with a session token that never leaves this process. Signing in to a team
//! server (API key) is still possible. Security model for that case:
//! * The long-lived API key lives only in the OS keychain (Secret Service /
//!   macOS Keychain / Windows Credential Manager).
//! * The short-lived session token lives only in this process's memory.
//! * The WebView never sees either: it calls `api` (proxied here) and gets
//!   single-use WebSocket URLs from `ws_url`.

mod auth;

use auth::Session;
use serde_json::Value;
use tauri::State;
use tokio::sync::Mutex;

#[derive(Default)]
pub struct AppState {
    session: Mutex<Option<Session>>,
    http: reqwest::Client,
    /// Set once the embedded local engine is up (or failed to start).
    local: tokio::sync::OnceCell<Result<Session, String>>,
}

impl Clone for Session {
    fn clone(&self) -> Self {
        Session { server: self.server.clone(), token: self.token.clone(), user: self.user.clone() }
    }
}

async fn local_session(state: &AppState) -> Result<Session, String> {
    for _ in 0..200 {
        if let Some(r) = state.local.get() {
            return r.clone();
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    Err("the local ADE engine did not start".into())
}

type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[tauri::command]
async fn auth_login(app: tauri::AppHandle, state: State<'_, AppState>, server_url: String, api_key: String) -> CmdResult<ade_protocol::User> {
    let server = auth::normalize_server(&server_url).map_err(err)?;
    let s = auth::exchange(&state.http, &server, api_key.trim()).await.map_err(err)?;
    auth::store_key(&server, api_key.trim()).map_err(err)?;
    auth::remember_server(&app, &server).map_err(err)?;
    let user = s.user.clone();
    *state.session.lock().await = Some(s);
    Ok(user)
}

/// Startup sign-in: a team server whose key is in the OS keychain, otherwise
/// the embedded local engine.
#[tauri::command]
async fn auth_restore(app: tauri::AppHandle, state: State<'_, AppState>) -> CmdResult<Option<(String, ade_protocol::User)>> {
    let Some(server) = auth::last_server(&app) else {
        let s = local_session(&state).await?;
        let r = (s.server.clone(), s.user.clone());
        *state.session.lock().await = Some(s);
        return Ok(Some(r));
    };
    let Some(key) = auth::load_key(&server).map_err(err)? else { return Ok(None) };
    match auth::exchange(&state.http, &server, &key).await {
        Ok(s) => {
            let user = s.user.clone();
            *state.session.lock().await = Some(s);
            Ok(Some((server, user)))
        }
        Err(e) => Err(format!("Sign-in with the saved key failed: {e}")),
    }
}

#[tauri::command]
async fn auth_logout(app: tauri::AppHandle, state: State<'_, AppState>) -> CmdResult<()> {
    auth::forget_server(&app);
    if let Some(s) = state.session.lock().await.take() {
        if state.local.get().is_some_and(|l| l.as_ref().is_ok_and(|l| l.server == s.server)) {
            return Ok(()); // the local engine has no sign-out
        }
        let _ = state.http.post(format!("{}/v1/auth/logout", s.server)).bearer_auth(&s.token).send().await;
        auth::delete_key(&s.server).map_err(err)?;
    }
    Ok(())
}

/// Authenticated REST proxy. Re-exchanges the stored API key once on 401
/// (expired session), mirroring an OIDC refresh.
#[tauri::command]
async fn api(state: State<'_, AppState>, method: String, path: String, body: Option<Value>) -> CmdResult<Value> {
    if !path.starts_with("/v1/") {
        return Err("invalid path".into());
    }
    for attempt in 0..2 {
        let (server, token) = {
            let g = state.session.lock().await;
            let s = g.as_ref().ok_or("not signed in")?;
            (s.server.clone(), s.token.clone())
        };
        let m = reqwest::Method::from_bytes(method.as_bytes()).map_err(err)?;
        let mut rb = state.http.request(m, format!("{server}{path}")).bearer_auth(&token);
        if let Some(b) = &body {
            rb = rb.json(b);
        }
        let resp = rb.send().await.map_err(|e| format!("Could not reach the server: {e}"))?;
        let status = resp.status();
        if status == reqwest::StatusCode::UNAUTHORIZED && attempt == 0 {
            if let Some(key) = auth::load_key(&server).map_err(err)? {
                if let Ok(s) = auth::exchange(&state.http, &server, &key).await {
                    *state.session.lock().await = Some(s);
                    continue;
                }
            }
        }
        let text = resp.text().await.map_err(err)?;
        let v: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or(Value::String(text)) };
        if !status.is_success() {
            let msg = v.get("error").and_then(Value::as_str).map(String::from).unwrap_or_else(|| v.to_string());
            return Err(format!("{} — {msg}", status.as_u16()));
        }
        return Ok(v);
    }
    Err("the session could not be renewed, sign in again".into())
}

/// A ws(s):// URL with a fresh single-use ticket for the given API path.
#[tauri::command]
async fn ws_url(state: State<'_, AppState>, path: String) -> CmdResult<String> {
    let t = api(state.clone(), "POST".into(), "/v1/ws-tickets".into(), None).await?;
    let ticket = t["ticket"].as_str().ok_or("no ticket")?.to_string();
    let server = state.session.lock().await.as_ref().ok_or("not signed in")?.server.clone();
    let ws = server.replacen("https://", "wss://", 1).replacen("http://", "ws://", 1);
    let sep = if path.contains('?') { '&' } else { '?' };
    Ok(format!("{ws}{path}{sep}ticket={ticket}"))
}

/// Opens the workspace's web app preview in its own window. The window loads
/// the ADE server's preview origin and has no capabilities (no IPC).
#[tauri::command]
async fn open_preview(app: tauri::AppHandle, state: State<'_, AppState>, workspace_id: String, port: u16) -> CmdResult<()> {
    use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
    if uuid_like(&workspace_id).is_none() {
        return Err("invalid workspace".into());
    }
    let r = api(state.clone(), "POST".into(), format!("/v1/workspaces/{workspace_id}/preview"), Some(serde_json::json!({ "port": port }))).await?;
    let path = r["open_path"].as_str().filter(|p| p.starts_with("/__ade/open?")).ok_or("unexpected server answer")?.to_string();
    let server = state.session.lock().await.as_ref().ok_or("not signed in")?.server.clone();
    let url: tauri::Url = format!("{server}{path}").parse().map_err(err)?;
    if let Some(w) = app.get_webview_window("preview") {
        w.navigate(url).map_err(err)?;
        let _ = w.set_focus();
        return Ok(());
    }
    WebviewWindowBuilder::new(&app, "preview", WebviewUrl::External(url))
        .title(format!("ADE preview · port {port}"))
        .inner_size(1280.0, 860.0)
        .build()
        .map_err(err)?;
    Ok(())
}

fn uuid_like(s: &str) -> Option<()> {
    (s.len() == 36 && s.chars().all(|c| c.is_ascii_hexdigit() || c == '-')).then_some(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(AppState::default())
        .setup(|app| {
            use tauri::Manager;
            let dir = app.path().app_data_dir()?.join("local");
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let r = ade_server::start_local(dir)
                    .await
                    .map(|l| Session { server: l.url, token: l.token, user: l.user })
                    .map_err(|e| format!("Could not start the local ADE engine: {e:#}"));
                let _ = handle.state::<AppState>().local.set(r);
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![auth_login, auth_restore, auth_logout, api, ws_url, open_preview])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
