//! Read-only issue lists from the project's tracker, fetched by the server so
//! tracker tokens never reach the client.
//!
//! Tokens come from environment variables on the server:
//! * GitHub / GitHub Enterprise: `ADE_GITHUB_TOKEN` (optional for public repositories)
//! * GitLab (gitlab.com or self-hosted): `ADE_GITLAB_TOKEN`
//! * Jira: `ADE_JIRA_URL`, `ADE_JIRA_TOKEN`, and `ADE_JIRA_EMAIL` for Jira Cloud
//!   (without an email the token is sent as a Data Center personal access token)
//! * Linear: `ADE_LINEAR_API_KEY`

use ade_protocol::{Issue, IssueList, Project};
use anyhow::{bail, Context};
use serde_json::{json, Value};
use std::time::Duration;

#[derive(Debug, PartialEq)]
pub enum Tracker {
    GitHub { api: String, web: String, repo: String },
    GitLab { api: String, web: String, path: String },
    Jira { key: String },
    Linear { team: String },
    None,
}

/// Validates the admin-entered tracker setting.
pub fn normalize_tracker(t: &str) -> Result<String, String> {
    let t = t.trim();
    let ok_key = |k: &str| !k.is_empty() && k.len() <= 20 && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
    match t.split_once(':') {
        None if t.is_empty() || t == "none" => Ok(t.into()),
        Some(("jira", k)) if ok_key(k) => Ok(format!("jira:{}", k.to_uppercase())),
        Some(("linear", k)) if ok_key(k) => Ok(format!("linear:{}", k.to_uppercase())),
        _ => Err("issue tracker must be empty (repository host), 'none', 'jira:KEY' or 'linear:TEAM'".into()),
    }
}

/// (host, "owner/repo") from an https, ssh:// or scp-style git URL.
fn host_path(repo: &str) -> Option<(String, String)> {
    let r = repo.trim().trim_end_matches('/').trim_end_matches(".git");
    let (host, path) = if let Some(rest) = r.strip_prefix("git@") {
        rest.split_once(':')?
    } else {
        let rest = r.split_once("://")?.1;
        let rest = rest.rsplit_once('@').map(|x| x.1).unwrap_or(rest);
        let (h, p) = rest.split_once('/')?;
        (h.split(':').next()?, p)
    };
    Some((host.to_string(), path.to_string()))
}

pub fn tracker(p: &Project) -> Tracker {
    match p.issue_tracker.split_once(':') {
        Some(("jira", k)) => return Tracker::Jira { key: k.into() },
        Some(("linear", k)) => return Tracker::Linear { team: k.into() },
        _ if p.issue_tracker == "none" => return Tracker::None,
        _ => {}
    }
    let Some((host, path)) = host_path(&p.repo_url) else { return Tracker::None };
    let web = format!("https://{host}");
    if host.contains("gitlab") {
        Tracker::GitLab { api: format!("{web}/api/v4"), web, path }
    } else if host == "github.com" {
        Tracker::GitHub { api: "https://api.github.com".into(), web, repo: path }
    } else if host.contains("github") {
        Tracker::GitHub { api: format!("{web}/api/v3"), web, repo: path }
    } else {
        Tracker::None
    }
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

fn s(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn http() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("ade-server")
        .build()
        .expect("http client")
}

async fn json_of(r: reqwest::RequestBuilder, what: &str) -> anyhow::Result<Value> {
    let resp = r.send().await.with_context(|| format!("could not reach the {what} server"))?;
    let st = resp.status();
    if st == reqwest::StatusCode::UNAUTHORIZED || st == reqwest::StatusCode::FORBIDDEN {
        bail!("{what} rejected the request ({st}); check the access token on the server");
    }
    if st == reqwest::StatusCode::NOT_FOUND {
        bail!("{what}: not found ({st}); a private repository needs an access token set on the server");
    }
    if !st.is_success() {
        bail!("{what} returned an error: {st}");
    }
    Ok(resp.json().await?)
}

pub fn map_github(v: &Value) -> Vec<Issue> {
    let items = v.get("items").unwrap_or(v);
    items
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| i.get("pull_request").is_none())
        .map(|i| Issue {
            key: format!("#{}", i["number"]),
            title: s(&i["title"]),
            body: s(&i["body"]),
            url: s(&i["html_url"]),
            source: "github".into(),
            labels: i["labels"].as_array().into_iter().flatten().map(|l| s(&l["name"])).collect(),
            assignee: i["assignee"]["login"].as_str().map(Into::into),
        })
        .collect()
}

pub fn map_gitlab(v: &Value) -> Vec<Issue> {
    v.as_array()
        .into_iter()
        .flatten()
        .map(|i| Issue {
            key: format!("#{}", i["iid"]),
            title: s(&i["title"]),
            body: s(&i["description"]),
            url: s(&i["web_url"]),
            source: "gitlab".into(),
            labels: i["labels"].as_array().into_iter().flatten().map(s).collect(),
            assignee: i["assignee"]["username"].as_str().map(Into::into),
        })
        .collect()
}

pub fn map_jira(v: &Value, base: &str) -> Vec<Issue> {
    v["issues"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| {
            let f = &i["fields"];
            Issue {
                key: s(&i["key"]),
                title: s(&f["summary"]),
                body: s(&f["description"]),
                url: format!("{}/browse/{}", base.trim_end_matches('/'), s(&i["key"])),
                source: "jira".into(),
                labels: f["labels"].as_array().into_iter().flatten().map(s).collect(),
                assignee: f["assignee"]["displayName"].as_str().map(Into::into),
            }
        })
        .collect()
}

pub fn map_linear(v: &Value) -> Vec<Issue> {
    v["data"]["issues"]["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|i| Issue {
            key: s(&i["identifier"]),
            title: s(&i["title"]),
            body: s(&i["description"]),
            url: s(&i["url"]),
            source: "linear".into(),
            labels: i["labels"]["nodes"].as_array().into_iter().flatten().map(|l| s(&l["name"])).collect(),
            assignee: i["assignee"]["name"].as_str().map(Into::into),
        })
        .collect()
}

fn pct(x: &str) -> String {
    x.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// Open issues, most recently updated first; `q` filters by text.
pub async fn list(p: &Project, q: &str) -> IssueList {
    let t = tracker(p);
    let source = match &t {
        Tracker::GitHub { .. } => "github",
        Tracker::GitLab { .. } => "gitlab",
        Tracker::Jira { .. } => "jira",
        Tracker::Linear { .. } => "linear",
        Tracker::None => "none",
    };
    let r = fetch(&t, q.trim()).await;
    match r {
        Ok(issues) => IssueList { source: source.into(), issues, note: None },
        Err(e) => IssueList { source: source.into(), issues: vec![], note: Some(format!("{e:#}")) },
    }
}

async fn fetch(t: &Tracker, q: &str) -> anyhow::Result<Vec<Issue>> {
    let c = http();
    match t {
        Tracker::None => bail!(
            "This project has no issue source: the repository is not on GitHub/GitLab. An administrator can connect Jira or Linear in the project settings."
        ),
        Tracker::GitHub { api, repo, .. } => {
            let req = if q.is_empty() {
                c.get(format!("{api}/repos/{repo}/issues?state=open&per_page=50&sort=updated"))
            } else {
                c.get(format!("{api}/search/issues"))
                    .query(&[("q", format!("repo:{repo} is:issue is:open {q}")), ("per_page", "50".into())])
            };
            let req = req.header("accept", "application/vnd.github+json");
            let req = match env("ADE_GITHUB_TOKEN") { Some(k) => req.bearer_auth(k), None => req };
            Ok(map_github(&json_of(req, "GitHub").await?))
        }
        Tracker::GitLab { api, path, .. } => {
            let mut req = c
                .get(format!("{api}/projects/{}/issues", pct(path)))
                .query(&[("state", "opened"), ("per_page", "50"), ("order_by", "updated_at")]);
            if !q.is_empty() {
                req = req.query(&[("search", q)]);
            }
            if let Some(k) = env("ADE_GITLAB_TOKEN") {
                req = req.header("PRIVATE-TOKEN", k);
            }
            Ok(map_gitlab(&json_of(req, "GitLab").await?))
        }
        Tracker::Jira { key } => {
            let base = env("ADE_JIRA_URL").context("Jira is not connected: ADE_JIRA_URL is not set on the server")?;
            let token = env("ADE_JIRA_TOKEN").context("Jira is not connected: ADE_JIRA_TOKEN is not set on the server")?;
            let mut jql = format!("project = \"{key}\" AND statusCategory != Done");
            if !q.is_empty() {
                jql.push_str(&format!(" AND text ~ \"{}\"", q.replace(['"', '\\'], " ")));
            }
            jql.push_str(" ORDER BY updated DESC");
            let req = c
                .get(format!("{}/rest/api/2/search", base.trim_end_matches('/')))
                .query(&[("jql", jql.as_str()), ("maxResults", "50"), ("fields", "summary,description,labels,assignee")]);
            let req = match env("ADE_JIRA_EMAIL") {
                Some(email) => req.basic_auth(email, Some(token)),
                None => req.bearer_auth(token),
            };
            Ok(map_jira(&json_of(req, "Jira").await?, &base))
        }
        Tracker::Linear { team } => {
            let key = env("ADE_LINEAR_API_KEY").context("Linear is not connected: ADE_LINEAR_API_KEY is not set on the server")?;
            let mut filter = json!({"team": {"key": {"eq": team}}, "state": {"type": {"nin": ["completed", "canceled"]}}});
            if !q.is_empty() {
                filter["title"] = json!({"containsIgnoreCase": q});
            }
            let body = json!({
                "query": "query($f: IssueFilter) { issues(filter: $f, first: 50, orderBy: updatedAt) { nodes { identifier title description url labels { nodes { name } } assignee { name } } } }",
                "variables": {"f": filter},
            });
            let req = c.post("https://api.linear.app/graphql").header("authorization", key).json(&body);
            let v = json_of(req, "Linear").await?;
            if let Some(e) = v["errors"][0]["message"].as_str() {
                bail!("Linear: {e}");
            }
            Ok(map_linear(&v))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project(repo: &str, tracker: &str) -> Project {
        Project {
            id: Default::default(),
            name: "p".into(),
            repo_url: repo.into(),
            default_branch: "main".into(),
            test_command: None,
            allow_external_llm: false,
            approval_mode: Default::default(),
            allow_direct_merge: false,
            issue_tracker: tracker.into(),
        }
    }

    #[test]
    fn picks_tracker() {
        assert!(matches!(tracker(&project("git@github.com:acme/api.git", "")), Tracker::GitHub { ref api, ref repo, .. } if api == "https://api.github.com" && repo == "acme/api"));
        assert!(matches!(tracker(&project("https://github.corp.local/a/b", "")), Tracker::GitHub { ref api, .. } if api == "https://github.corp.local/api/v3"));
        assert!(matches!(tracker(&project("https://u:p@gitlab.corp:8443/g/sub/r.git", "")), Tracker::GitLab { ref api, ref path, .. } if api == "https://gitlab.corp/api/v4" && path == "g/sub/r"));
        assert_eq!(tracker(&project("git@github.com:a/b", "jira:ABC")), Tracker::Jira { key: "ABC".into() });
        assert_eq!(tracker(&project("/srv/repo", "")), Tracker::None);
        assert_eq!(normalize_tracker("jira:abc").unwrap(), "jira:ABC");
        assert!(normalize_tracker("jira:a b").is_err());
        assert!(normalize_tracker("http://x").is_err());
    }

    #[test]
    fn maps_payloads() {
        let gh = json!([{"number": 7, "title": "Login broken", "body": "step", "html_url": "u", "labels": [{"name": "bug"}], "assignee": {"login": "alice"}},
                        {"number": 8, "title": "PR", "pull_request": {}}]);
        let v = map_github(&gh);
        assert_eq!(v.len(), 1);
        assert_eq!((v[0].key.as_str(), v[0].labels[0].as_str(), v[0].assignee.as_deref()), ("#7", "bug", Some("alice")));
        let jira = json!({"issues": [{"key": "ABC-1", "fields": {"summary": "S", "description": null, "labels": ["x"], "assignee": null}}]});
        let v = map_jira(&jira, "https://jira.corp/");
        assert_eq!((v[0].url.as_str(), v[0].body.as_str()), ("https://jira.corp/browse/ABC-1", ""));
        let lin = json!({"data": {"issues": {"nodes": [{"identifier": "ENG-2", "title": "T", "description": "d", "url": "u", "labels": {"nodes": []}, "assignee": {"name": "Ali"}}]}}});
        assert_eq!(map_linear(&lin)[0].key, "ENG-2");
        let gl = json!([{"iid": 3, "title": "t", "description": "d", "web_url": "w", "labels": ["a"], "assignee": null}]);
        assert_eq!(map_gitlab(&gl)[0].key, "#3");
    }

    /// Live call against a public GitHub repository (network): `cargo test -- --ignored`.
    #[tokio::test]
    #[ignore]
    async fn github_live() {
        let l = list(&project("https://github.com/tauri-apps/tauri.git", ""), "").await;
        assert!(l.note.is_none(), "{:?}", l.note);
        assert!(!l.issues.is_empty());
        assert!(l.issues.iter().all(|i| i.key.starts_with('#')));
    }
}
