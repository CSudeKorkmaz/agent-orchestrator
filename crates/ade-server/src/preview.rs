//! Preview of a web app running inside a workspace (dev server on a loopback
//! port of the ADE server), plus design mode.
//!
//! Flow: the client asks for a preview of port P → gets a one-time path
//! `/__ade/open?t=…` → opening it sets an HttpOnly cookie and redirects to `/`.
//! Every request that is not an ADE route and carries that cookie is proxied to
//! `127.0.0.1:P`, WebSockets included (dev-server hot reload). HTML responses
//! get a small script that adds the design-mode button; a picked element is
//! posted back to `/__ade/pick` and shown in the workspace's composer.
//!
//! Because the dev app is served at the root of the ADE origin, its own routes
//! under `/v1/` and `/healthz` are shadowed by ADE's.

use crate::api::{AppError, AppState};
use crate::auth::{hash, random_secret};
use ade_protocol::DesignPick;
use axum::body::Body;
use axum::extract::ws::{Message as AMsg, WebSocketUpgrade};
use axum::extract::{FromRequestParts, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Duration, Utc};
use futures::{SinkExt, StreamExt};
use std::collections::HashMap;
use std::sync::Mutex;
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};
use uuid::Uuid;

const COOKIE: &str = "ade_pv";
const DESIGN_JS: &str = include_str!("../assets/design.js");
const MAX_PICKS: usize = 30;

#[derive(Clone)]
struct Target {
    user: Uuid,
    ws: Uuid,
    port: u16,
    exp: DateTime<Utc>,
}

#[derive(Default)]
pub struct Previews {
    pending: Mutex<HashMap<String, Target>>,
    sessions: Mutex<HashMap<String, Target>>,
    picks: Mutex<HashMap<Uuid, (u64, Vec<DesignPick>)>>,
}

impl Previews {
    /// One-time path that starts a preview session (valid 60 s).
    pub fn issue(&self, user: Uuid, ws: Uuid, port: u16) -> String {
        let t = random_secret("ade_p_");
        let mut m = self.pending.lock().unwrap();
        m.retain(|_, v| v.exp > Utc::now());
        m.insert(t.clone(), Target { user, ws, port, exp: Utc::now() + Duration::seconds(60) });
        format!("/__ade/open?t={t}")
    }

    fn session(&self, headers: &HeaderMap) -> Option<Target> {
        let cookies = headers.get_all(header::COOKIE);
        let tok = cookies
            .iter()
            .filter_map(|v| v.to_str().ok())
            .flat_map(|v| v.split(';'))
            .find_map(|c| c.trim().strip_prefix(&format!("{COOKIE}=")))?;
        let t = self.sessions.lock().unwrap().get(&hash(tok)).cloned()?;
        (t.exp > Utc::now()).then_some(t)
    }

    pub fn picks_after(&self, ws: Uuid, after: u64) -> Vec<DesignPick> {
        self.picks.lock().unwrap().get(&ws).map(|(_, v)| v.iter().filter(|p| p.id > after).cloned().collect()).unwrap_or_default()
    }

    pub fn close_workspace(&self, ws: Uuid) {
        self.sessions.lock().unwrap().retain(|_, t| t.ws != ws);
        self.picks.lock().unwrap().remove(&ws);
    }
}

/// Loopback TCP ports in LISTEN state opened by processes working inside
/// `root` (the workspace folder), from /proc (Linux). Excludes ADE's own port.
pub fn listening_ports(own: u16, root: &std::path::Path) -> Vec<u16> {
    let root = std::fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    // socket inode → port
    let mut by_inode: HashMap<String, u16> = HashMap::new();
    for f in ["/proc/net/tcp", "/proc/net/tcp6"] {
        let Ok(s) = std::fs::read_to_string(f) else { continue };
        for line in s.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 10 || cols[3] != "0A" {
                continue;
            }
            let Some((addr, port)) = cols[1].rsplit_once(':') else { continue };
            let Ok(port) = u16::from_str_radix(port, 16) else { continue };
            // 0.0.0.0, ::, 127.0.0.1 or ::1 — reachable on loopback.
            let any = addr.chars().all(|c| c == '0');
            let lo4 = addr == "0100007F";
            let lo6 = addr == "00000000000000000000000001000000";
            if (any || lo4 || lo6) && port >= 1024 && port != own {
                by_inode.insert(cols[9].to_string(), port);
            }
        }
    }
    let mut v = vec![];
    let Ok(procs) = std::fs::read_dir("/proc") else { return v };
    for p in procs.flatten() {
        let pid = p.path();
        if !p.file_name().to_string_lossy().chars().all(|c| c.is_ascii_digit()) {
            continue;
        }
        let Ok(cwd) = std::fs::read_link(pid.join("cwd")) else { continue };
        if !cwd.starts_with(&root) {
            continue;
        }
        let Ok(fds) = std::fs::read_dir(pid.join("fd")) else { continue };
        for fd in fds.flatten() {
            let Ok(t) = std::fs::read_link(fd.path()) else { continue };
            let t = t.to_string_lossy();
            if let Some(port) = t.strip_prefix("socket:[").and_then(|x| x.strip_suffix(']')).and_then(|i| by_inode.get(i)) {
                if !v.contains(port) {
                    v.push(*port);
                }
            }
        }
    }
    v.sort();
    v
}

pub fn valid_port(port: u16, own: u16) -> bool {
    port >= 1024 && port != own
}

// ───────────────────────────── handlers ─────────────────────────────

pub async fn open(State(s): State<AppState>, req: Request) -> Response {
    let t = req.uri().query().unwrap_or("").split('&').find_map(|kv| kv.strip_prefix("t=")).unwrap_or("").to_string();
    let Some(target) = s.previews.pending.lock().unwrap().remove(&t).filter(|t| t.exp > Utc::now()) else {
        return (StatusCode::UNAUTHORIZED, "Önizleme bağlantısının süresi doldu; ADE'den yeniden açın.").into_response();
    };
    let tok = random_secret("ade_pv_");
    let hours = s.session_ttl_hours.max(1);
    s.previews.sessions.lock().unwrap().insert(hash(&tok), Target { exp: Utc::now() + Duration::hours(hours), ..target.clone() });
    s.db.audit(Some(target.user), None, None, "preview_opened", &serde_json::json!({"workspace_id": target.ws, "port": target.port}));
    let cookie = format!("{COOKIE}={tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age={}", hours * 3600);
    Response::builder()
        .status(StatusCode::SEE_OTHER)
        .header(header::LOCATION, "/")
        .header(header::SET_COOKIE, cookie)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Body::empty())
        .unwrap()
}

pub async fn design_js() -> Response {
    ([(header::CONTENT_TYPE, "text/javascript; charset=utf-8"), (header::CACHE_CONTROL, "no-cache")], DESIGN_JS).into_response()
}

fn clip(s: &mut String, n: usize) {
    if s.len() > n {
        let mut i = n;
        while !s.is_char_boundary(i) {
            i -= 1;
        }
        s.truncate(i);
        s.push('…');
    }
}

pub async fn pick(State(s): State<AppState>, headers: HeaderMap, Json(mut p): Json<DesignPick>) -> Result<StatusCode, AppError> {
    let t = s.previews.session(&headers).ok_or_else(|| AppError::unauthorized("no preview session"))?;
    clip(&mut p.html, 8000);
    clip(&mut p.text, 500);
    clip(&mut p.selector, 500);
    clip(&mut p.page_url, 500);
    p.styles.retain(|k, v| k.len() < 40 && v.len() < 300);
    p.styles = p.styles.into_iter().take(40).collect();
    if p.image.as_ref().is_some_and(|i| i.len() > 1_500_000 || !i.starts_with("data:image/")) {
        p.image = None;
    }
    let mut m = s.previews.picks.lock().unwrap();
    let (seq, v) = m.entry(t.ws).or_default();
    *seq += 1;
    p.id = *seq;
    v.push(p);
    if v.len() > MAX_PICKS {
        v.remove(0);
    }
    Ok(StatusCode::NO_CONTENT)
}

/// Fallback for every non-ADE path: proxy to the preview target, or 404.
pub async fn proxy(State(s): State<AppState>, req: Request) -> Response {
    let Some(t) = s.previews.session(req.headers()) else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let is_ws = req.headers().get(header::UPGRADE).and_then(|v| v.to_str().ok()).is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    if is_ws {
        return proxy_ws(&s, t.port, req).await;
    }
    match proxy_http(t.port, req).await {
        Ok(r) => r,
        Err(e) => (
            StatusCode::BAD_GATEWAY,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            format!(
                "<!doctype html><meta charset=utf-8><body style='font:14px system-ui;padding:40px;background:#111;color:#ddd'>\
                 <h2>Önizleme: {} portunda yanıt yok</h2><p>Workspace'te geliştirme sunucusunu bu portta başlatın \
                 (ör. <code>npm run dev -- --port {}</code>) ve sayfayı yenileyin.</p><p style='color:#888'>{}</p>",
                t.port,
                t.port,
                html_escape(&e.to_string())
            ),
        )
            .into_response(),
    }
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
}

/// Cookie header without ADE's own cookie.
fn strip_cookie(v: &str) -> Option<String> {
    let rest: Vec<&str> = v.split(';').map(str::trim).filter(|c| !c.starts_with(&format!("{COOKIE}="))).collect();
    (!rest.is_empty()).then(|| rest.join("; "))
}

fn inject(html: &str) -> String {
    let tag = "<script src=\"/__ade/design.js\" defer></script>";
    let lower = html.to_ascii_lowercase();
    if let Some(i) = lower.find("</head>") {
        format!("{}{tag}{}", &html[..i], &html[i..])
    } else if let Some(i) = lower.rfind("</body>") {
        format!("{}{tag}{}", &html[..i], &html[i..])
    } else {
        format!("{html}{tag}")
    }
}

async fn proxy_http(port: u16, req: Request) -> anyhow::Result<Response> {
    let client = reqwest::Client::builder().redirect(reqwest::redirect::Policy::none()).build()?;
    let pq = req.uri().path_and_query().map(|x| x.as_str()).unwrap_or("/").to_string();
    let method = reqwest::Method::from_bytes(req.method().as_str().as_bytes())?;
    let mut rb = client.request(method, format!("http://127.0.0.1:{port}{pq}"));
    for (k, v) in req.headers() {
        let name = k.as_str();
        if matches!(name, "host" | "connection" | "accept-encoding" | "content-length" | "transfer-encoding" | "upgrade") {
            continue;
        }
        if name == "cookie" {
            if let Some(c) = v.to_str().ok().and_then(strip_cookie) {
                rb = rb.header("cookie", c);
            }
            continue;
        }
        rb = rb.header(name, v.as_bytes());
    }
    rb = rb.header("host", format!("127.0.0.1:{port}")).header("accept-encoding", "identity");
    let body = axum::body::to_bytes(req.into_body(), 32 * 1024 * 1024).await?;
    if !body.is_empty() {
        rb = rb.body(body);
    }
    let up = rb.send().await?;
    let status = StatusCode::from_u16(up.status().as_u16())?;
    let mut out = Response::builder().status(status);
    let html = up.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|v| v.starts_with("text/html"));
    for (k, v) in up.headers() {
        let name = k.as_str();
        if matches!(name, "connection" | "transfer-encoding" | "content-length" | "content-security-policy" | "content-security-policy-report-only") {
            continue;
        }
        if name == "location" {
            // Absolute redirects to the dev server become relative to the preview.
            let loc = v.to_str().unwrap_or("/");
            let loc = loc.strip_prefix(&format!("http://127.0.0.1:{port}")).or_else(|| loc.strip_prefix(&format!("http://localhost:{port}"))).unwrap_or(loc);
            out = out.header("location", if loc.is_empty() { "/" } else { loc });
            continue;
        }
        out = out.header(name, v.as_bytes());
    }
    if html {
        // Decoded with the declared charset (UTF-8 if none) and sent back as UTF-8.
        let text = up.text().await?;
        if let Some(h) = out.headers_mut() {
            h.insert(header::CONTENT_TYPE, HeaderValue::from_static("text/html; charset=utf-8"));
        }
        return Ok(out.body(Body::from(inject(&text)))?);
    }
    Ok(out.body(Body::from_stream(up.bytes_stream()))?)
}

async fn proxy_ws(s: &AppState, port: u16, req: Request) -> Response {
    let (mut parts, _body) = req.into_parts();
    let protocols: Vec<String> = parts
        .headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.split(',').map(|p| p.trim().to_string()).filter(|p| !p.is_empty()).collect())
        .unwrap_or_default();
    let pq = parts.uri.path_and_query().map(|x| x.as_str()).unwrap_or("/").to_string();
    let upgrade = match WebSocketUpgrade::from_request_parts(&mut parts, s).await {
        Ok(u) => u,
        Err(e) => return e.into_response(),
    };
    let mut up_req = match format!("ws://127.0.0.1:{port}{pq}").into_client_request() {
        Ok(r) => r,
        Err(_) => return StatusCode::BAD_REQUEST.into_response(),
    };
    if !protocols.is_empty() {
        if let Ok(v) = HeaderValue::from_str(&protocols.join(", ")) {
            up_req.headers_mut().insert(header::SEC_WEBSOCKET_PROTOCOL, v);
        }
    }
    let upstream = match tokio_tungstenite::connect_async(up_req).await {
        Ok((u, _)) => u,
        Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
    };
    upgrade.protocols(protocols).on_upgrade(move |client| async move {
        let (mut cs, mut cr) = client.split();
        let (mut us, mut ur) = upstream.split();
        let a = async {
            while let Some(Ok(m)) = cr.next().await {
                let m = match m {
                    AMsg::Text(t) => tungstenite::Message::text(t.as_str()),
                    AMsg::Binary(b) => tungstenite::Message::binary(b.to_vec()),
                    AMsg::Close(_) => break,
                    _ => continue,
                };
                if us.send(m).await.is_err() {
                    break;
                }
            }
            let _ = us.close().await;
        };
        let b = async {
            while let Some(Ok(m)) = ur.next().await {
                let m = match m {
                    tungstenite::Message::Text(t) => AMsg::Text(t.as_str().into()),
                    tungstenite::Message::Binary(b) => AMsg::Binary(b.to_vec().into()),
                    tungstenite::Message::Close(_) => break,
                    _ => continue,
                };
                if cs.send(m).await.is_err() {
                    break;
                }
            }
            let _ = cs.close().await;
        };
        tokio::select! { _ = a => {}, _ = b => {} }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helpers() {
        assert_eq!(inject("<html><head><title>x</title></head><body></body></html>").matches("design.js").count(), 1);
        assert!(inject("<HTML><HEAD></HEAD>").contains("design.js\" defer></script></HEAD>"));
        assert!(inject("plain").ends_with("</script>"));
        assert_eq!(strip_cookie("a=1; ade_pv=secret; b=2").as_deref(), Some("a=1; b=2"));
        assert_eq!(strip_cookie("ade_pv=secret"), None);
        assert!(!valid_port(80, 8787) && !valid_port(8787, 8787) && valid_port(5173, 8787));
        let mut s = "çççç".to_string();
        clip(&mut s, 3);
        assert_eq!(s, "ç…");
    }
}
