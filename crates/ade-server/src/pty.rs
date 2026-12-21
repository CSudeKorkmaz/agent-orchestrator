//! Remote terminals that outlive the client connection.
//!
//! One shell per workspace lives on the server. Clients attach over a
//! WebSocket, receive the recent scrollback first, then live output; closing
//! the app or losing the VPN only detaches. Several clients may attach to the
//! same shell (like tmux). Binary frames carry terminal bytes; text frames
//! carry control JSON: `{"type":"resize","cols":120,"rows":40}` or
//! `{"type":"restart"}`.

use axum::extract::ws::{Message, WebSocket};
use futures::{SinkExt, StreamExt};
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use std::collections::{HashMap, VecDeque};
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;
use tokio::sync::broadcast;
use uuid::Uuid;

/// Scrollback kept per terminal for reattaching clients.
const SCROLLBACK: usize = 256 * 1024;

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Control {
    Resize { cols: u16, rows: u16 },
    Restart,
}

/// What a terminal runs: the workspace shell or a CLI agent.
#[derive(Clone, Debug)]
pub struct Launch {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    /// HOME for the process (server mode: a per-workspace home; local mode: the user's).
    pub home: PathBuf,
    /// Local mode: inherit the user's environment (agents need their own logins and PATH).
    pub inherit_env: bool,
    pub extra_env: Vec<(String, String)>,
}

/// Output activity, read by the status engine.
pub struct Activity {
    pub last_output: Instant,
    pub bytes: u64,
    /// Plain-text tail of the output (escape codes removed).
    pub tail: String,
    pub alive: bool,
    pub exit_code: Option<u32>,
    pub last_input: Instant,
}

pub struct Session {
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Mutex<Box<dyn Child + Send + Sync>>,
    /// Scrollback and the live channel share one lock so an attaching client
    /// gets every byte exactly once.
    out: Mutex<(VecDeque<u8>, broadcast::Sender<Arc<Vec<u8>>>)>,
    alive: Arc<AtomicBool>,
    pub launch: Launch,
    activity: Mutex<(Instant, u64, String)>,
    last_input: Mutex<Instant>,
}

impl Session {
    fn spawn(l: &Launch) -> anyhow::Result<Arc<Self>> {
        let pair = native_pty_system().openpty(PtySize { rows: 30, cols: 100, pixel_width: 0, pixel_height: 0 })?;
        let mut cmd = CommandBuilder::new(&l.program);
        cmd.args(&l.args);
        cmd.cwd(&l.cwd);
        if !l.inherit_env {
            cmd.env_clear();
            cmd.env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/local/bin:/usr/bin:/bin".into()));
            cmd.env("LANG", "C.UTF-8");
            cmd.env("PYTHONDONTWRITEBYTECODE", "1");
            cmd.env("PS1", "\\[\\e[32m\\]ade\\[\\e[0m\\]:\\w$ ");
        }
        cmd.env("HOME", &l.home);
        // Some CLIs (OpenCode) take their project folder from $PWD, not the real cwd.
        cmd.env("PWD", &l.cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        for (k, v) in &l.extra_env {
            cmd.env(k, v);
        }
        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        let mut reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let (tx, _) = broadcast::channel(256);
        let s = Arc::new(Session {
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Mutex::new(child),
            out: Mutex::new((VecDeque::with_capacity(SCROLLBACK), tx)),
            alive: Arc::new(AtomicBool::new(true)),
            launch: l.clone(),
            activity: Mutex::new((Instant::now(), 0, String::new())),
            last_input: Mutex::new(Instant::now()),
        });
        let weak = Arc::downgrade(&s);
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                let n = match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let Some(s) = weak.upgrade() else { break };
                {
                    let mut a = s.activity.lock().unwrap();
                    a.0 = Instant::now();
                    a.1 += n as u64;
                    a.2.push_str(&strip_ansi(&String::from_utf8_lossy(&buf[..n])));
                    if a.2.len() > 4096 {
                        let cut = a.2.len() - 2048;
                        let cut = (cut..a.2.len()).find(|i| a.2.is_char_boundary(*i)).unwrap_or(0);
                        a.2.drain(..cut);
                    }
                }
                let mut g = s.out.lock().unwrap();
                g.0.extend(&buf[..n]);
                let over = g.0.len().saturating_sub(SCROLLBACK);
                g.0.drain(..over);
                let _ = g.1.send(Arc::new(buf[..n].to_vec()));
            }
            if let Some(s) = weak.upgrade() {
                s.alive.store(false, Ordering::SeqCst);
                let g = s.out.lock().unwrap();
                let _ = g.1.send(Arc::new(b"\r\n[islem sona erdi - yeniden baslatmak icin bir tusa basin]\r\n".to_vec()));
            }
        });
        Ok(s)
    }

    fn kill(&self) {
        let mut c = self.child.lock().unwrap();
        let _ = c.kill();
        let _ = c.wait();
        self.alive.store(false, Ordering::SeqCst);
    }

    pub fn activity(&self) -> Activity {
        let a = self.activity.lock().unwrap();
        let alive = self.alive.load(Ordering::SeqCst);
        let exit_code = if alive { None } else { self.child.lock().unwrap().try_wait().ok().flatten().map(|s| s.exit_code()) };
        Activity { last_output: a.0, bytes: a.1, tail: a.2.clone(), alive, exit_code, last_input: *self.last_input.lock().unwrap() }
    }

    pub fn write(&self, b: &[u8]) -> std::io::Result<()> {
        *self.last_input.lock().unwrap() = Instant::now();
        let mut w = self.writer.lock().unwrap();
        w.write_all(b)?;
        w.flush()
    }
}

/// Terminal kinds per workspace: "shell" (the user's shell) and "agent" (a CLI agent).
pub type Key = (Uuid, String);

pub struct PtyManager {
    local: bool,
    sessions: Mutex<HashMap<Key, Arc<Session>>>,
}

impl PtyManager {
    pub fn new(local: bool) -> Self {
        Self { local, sessions: Mutex::default() }
    }

    pub fn shell_launch(&self, cwd: &PathBuf, home: &PathBuf) -> Launch {
        if self.local {
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "bash".into());
            let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| home.clone());
            Launch { program: shell, args: vec![], cwd: cwd.clone(), home, inherit_env: true, extra_env: vec![] }
        } else {
            Launch { program: "bash".into(), args: vec![], cwd: cwd.clone(), home: home.clone(), inherit_env: false, extra_env: vec![] }
        }
    }

    pub fn get(&self, key: &Key) -> Option<Arc<Session>> {
        self.sessions.lock().unwrap().get(key).cloned()
    }

    /// Starts (or replaces, when `fresh`) the terminal `key` with `launch`.
    pub fn ensure(&self, key: Key, launch: &Launch, fresh: bool) -> anyhow::Result<Arc<Session>> {
        let mut m = self.sessions.lock().unwrap();
        if let Some(s) = m.get(&key) {
            if s.alive.load(Ordering::SeqCst) && !fresh {
                return Ok(s.clone());
            }
            s.kill();
        }
        let s = Session::spawn(launch)?;
        m.insert(key, s.clone());
        Ok(s)
    }

    fn respawn(&self, key: &Key, fallback: &Launch) -> anyhow::Result<Arc<Session>> {
        let launch = self.get(key).map(|s| s.launch.clone()).unwrap_or_else(|| fallback.clone());
        self.ensure(key.clone(), &launch, true)
    }

    /// Ends every terminal of the workspace (workspace deleted or archived).
    pub fn close(&self, ws: Uuid) {
        let mut m = self.sessions.lock().unwrap();
        let keys: Vec<Key> = m.keys().filter(|k| k.0 == ws).cloned().collect();
        for k in keys {
            if let Some(s) = m.remove(&k) {
                s.kill();
            }
        }
    }

    pub fn close_one(&self, key: &Key) {
        if let Some(s) = self.sessions.lock().unwrap().remove(key) {
            s.kill();
        }
    }

    /// Attaches to terminal `key`, starting it with `launch` when it is not running.
    pub async fn attach(self: Arc<Self>, socket: WebSocket, key: Key, launch: Launch) {
        if let Err(e) = self.attach_inner(socket, key, launch).await {
            tracing::warn!("pty attach ended with error: {e:#}");
        }
    }

    async fn attach_inner(&self, socket: WebSocket, key: Key, launch: Launch) -> anyhow::Result<()> {
        let (mut tx, mut rx) = socket.split();
        let mut session = match self.get(&key) {
            Some(s) => s,
            None => self.ensure(key.clone(), &launch, false)?,
        };
        'attach: loop {
            let (backlog, mut live) = {
                let g = session.out.lock().unwrap();
                (g.0.iter().copied().collect::<Vec<u8>>(), g.1.subscribe())
            };
            if !backlog.is_empty() && tx.send(Message::Binary(backlog.into())).await.is_err() {
                return Ok(());
            }
            loop {
                tokio::select! {
                    chunk = live.recv() => match chunk {
                        Ok(c) => if tx.send(Message::Binary(c.to_vec().into())).await.is_err() { return Ok(()); },
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => return Ok(()),
                    },
                    msg = rx.next() => match msg {
                        Some(Ok(Message::Binary(b))) => {
                            if !session.alive.load(Ordering::SeqCst) {
                                session = self.respawn(&key, &launch)?;
                                let _ = tx.send(Message::Binary(b"\x1bc".to_vec().into())).await;
                                continue 'attach;
                            }
                            session.write(&b)?;
                        }
                        Some(Ok(Message::Text(t))) => match serde_json::from_str::<Control>(&t) {
                            Ok(Control::Resize { cols, rows }) => {
                                let _ = session.master.lock().unwrap().resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
                                // A redraw after resize is not the agent working.
                                *session.last_input.lock().unwrap() = std::time::Instant::now();
                            }
                            Ok(Control::Restart) => {
                                session = self.respawn(&key, &launch)?;
                                let _ = tx.send(Message::Binary(b"\x1bc".to_vec().into())).await;
                                continue 'attach;
                            }
                            Err(_) => session.write(t.as_bytes())?,
                        },
                        // Detach only: the shell keeps running for the next attach.
                        Some(Ok(Message::Close(_))) | None | Some(Err(_)) => return Ok(()),
                        _ => {}
                    },
                }
            }
        }
    }
}

/// Removes ANSI escape sequences (CSI, OSC, charset selects) for status matching.
pub fn strip_ansi(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\x1b' {
            if c == '\r' || (c.is_control() && c != '\n' && c != '\t') {
                continue;
            }
            out.push(c);
            continue;
        }
        match it.next() {
            Some('[') => {
                while let Some(&n) = it.peek() {
                    it.next();
                    if ('@'..='~').contains(&n) {
                        break;
                    }
                }
            }
            Some(']') => {
                while let Some(n) = it.next() {
                    if n == '\x07' {
                        break;
                    }
                    if n == '\x1b' {
                        it.next();
                        break;
                    }
                }
            }
            Some('(') | Some(')') => {
                it.next();
            }
            _ => {}
        }
        out.push(' ');
    }
    out
}

#[cfg(test)]
mod tests {
    #[test]
    fn strips_ansi() {
        assert_eq!(super::strip_ansi("\x1b[32mok\x1b[0m\r\n").replace(' ', ""), "ok\n");
        assert!(super::strip_ansi("\x1b]0;title\x07Do you want").contains("Do you want"));
    }
}
