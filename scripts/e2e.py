#!/usr/bin/env python3
"""End-to-end smoke test of ade-server with the mock model (no API keys needed).

Covers: API-key login, project → two parallel workspaces (worktrees), agent run,
human approval, server restart while the run waits for approval (recovery),
checkpoints + restore, diff, audit log.

Usage: python3 scripts/e2e.py   (from the repo root, after `cargo build -p ade-server`)
"""
import json, os, shutil, subprocess, sys, tempfile, time, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BIN = os.path.join(ROOT, "target", "debug", "ade-server")
PORT = 18787
BASE = f"http://127.0.0.1:{PORT}"

work = tempfile.mkdtemp(prefix="ade-e2e-")
cfg = os.path.join(work, "ade-server.toml")
with open(cfg, "w") as f:
    f.write(f'bind = "127.0.0.1:{PORT}"\ndata_dir = "{work}/data"\n')

def sh(*a, cwd=None):
    return subprocess.run(a, cwd=cwd, check=True, capture_output=True, text=True).stdout

def cli(*a):
    return sh(BIN, "-c", cfg, *a)

def req(method, path, body=None, token=None, ok=True):
    data = json.dumps(body).encode() if body is not None else None
    r = urllib.request.Request(BASE + path, data=data, method=method)
    r.add_header("Content-Type", "application/json")
    if token:
        r.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(r) as resp:
            txt = resp.read().decode()
            return resp.status, (json.loads(txt) if txt else None)
    except urllib.error.HTTPError as e:
        if ok:
            raise SystemExit(f"{method} {path} -> {e.code} {e.read().decode()}")
        return e.code, json.loads(e.read().decode() or "null")

server = None
def start():
    global server
    server = subprocess.Popen([BIN, "-c", cfg, "serve"], stdout=subprocess.DEVNULL, stderr=open(os.path.join(work, "server.log"), "a"))
    for _ in range(100):
        try:
            urllib.request.urlopen(BASE + "/healthz"); return
        except Exception:
            time.sleep(0.1)
    raise SystemExit("server did not start")

def stop():
    server.terminate(); server.wait()

def wait_status(tok, run, want, timeout=30):
    t = time.time()
    while time.time() - t < timeout:
        _, r = req("GET", f"/v1/runs/{run}", token=tok)
        if r["status"] in want:
            return r
        time.sleep(0.2)
    raise SystemExit(f"run stuck in {r['status']}, wanted {want}")

def check(cond, msg):
    print(("  ✔ " if cond else "  ✘ ") + msg)
    if not cond:
        print(open(os.path.join(work, "server.log")).read()[-3000:])
        sys.exit(1)

try:
    # A sample upstream repository.
    repo = os.path.join(work, "upstream")
    os.makedirs(repo)
    sh("git", "init", "-q", "-b", "main", cwd=repo)
    open(os.path.join(repo, "README.md"), "w").write("# demo\nTODO: write docs\n")
    sh("git", "add", ".", cwd=repo)
    sh("git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", cwd=repo)
    # Serve it bare, like a real git host (pushes to main must be accepted).
    sh("git", "clone", "-q", "--bare", repo, repo + ".git")
    shutil.rmtree(repo)
    repo = repo + ".git"

    key = cli("user-add", "--name", "ayse", "--admin").split("shown once): ")[1].strip()
    cli("project-add", "--name", "demo", "--repo", repo, "--branch", "main", "--test-command", "test -f README.md")
    start()
    print("auth")
    code, _ = req("POST", "/v1/auth/token", {"api_key": "ade_k_wrong"}, ok=False)
    check(code == 401, "wrong API key rejected")
    _, t = req("POST", "/v1/auth/token", {"api_key": key})
    tok = t["session_token"]
    _, me = req("GET", "/v1/me", token=tok)
    check(me["name"] == "ayse", "login with API key → session token")
    code, _ = req("GET", "/v1/projects", ok=False)
    check(code == 401, "unauthenticated request rejected")

    print("workspaces")
    _, projects = req("GET", "/v1/projects", token=tok)
    pid = projects[0]["id"]
    _, models = req("GET", "/v1/models", token=tok)
    check(any(m["id"] == "mock" for m in models), "mock model listed")
    _, w1 = req("POST", f"/v1/projects/{pid}/workspaces", {"name": "ajan-1"}, token=tok)
    _, w2 = req("POST", f"/v1/projects/{pid}/workspaces", {"name": "ajan-2"}, token=tok)
    check(w1["branch"] != w2["branch"], f"two worktrees on separate branches ({w1['branch']}, {w2['branch']})")
    wt = sh("git", "-C", f"{work}/data/repos/{pid}.git", "worktree", "list")
    check(w1["id"] in wt and w2["id"] in wt, "both registered as git worktrees of one bare cache")

    print("parallel runs + approval")
    _, r1 = req("POST", f"/v1/workspaces/{w1['id']}/runs", {"prompt": "README'yi incele", "model": "mock"}, token=tok)
    _, r2 = req("POST", f"/v1/workspaces/{w2['id']}/runs", {"prompt": "ikinci ajan", "model": "mock"}, token=tok)
    code, _ = req("POST", f"/v1/workspaces/{w1['id']}/runs", {"prompt": "x", "model": "mock"}, token=tok, ok=False)
    check(code == 409, "second run in the same workspace refused (409)")
    wait_status(tok, r1["id"], ["awaiting_approval"])
    wait_status(tok, r2["id"], ["awaiting_approval"])
    check(True, "both agents reached the approval gate in parallel")

    print("server restart while waiting for approval")
    stop(); start()
    _, t = req("POST", "/v1/auth/token", {"api_key": key}); tok = t["session_token"]
    _, evs = req("GET", f"/v1/runs/{r1['id']}/events", token=tok)
    appr = [e for e in evs if e["type"] == "approval_requested"]
    check(len(appr) == 1, "approval request survived restart")
    req("POST", f"/v1/approvals/{appr[0]['approval_id']}", {"approved": True}, token=tok)
    code, _ = req("POST", f"/v1/approvals/{appr[0]['approval_id']}", {"approved": False}, token=tok, ok=False)
    check(code == 409, "approval can only be decided once")
    run1 = wait_status(tok, r1["id"], ["completed", "failed"])
    check(run1["status"] == "completed", "recovered run completed after approval")

    _, evs2 = req("GET", f"/v1/runs/{r2['id']}/events", token=tok)
    a2 = [e for e in evs2 if e["type"] == "approval_requested"][0]
    req("POST", f"/v1/approvals/{a2['approval_id']}", {"approved": False, "note": "gerek yok"}, token=tok)
    run2 = wait_status(tok, r2["id"], ["completed", "failed"])
    _, evs2 = req("GET", f"/v1/runs/{r2['id']}/events", token=tok)
    check(any(e["type"] == "tool_result" and "rejected" in e["output"] for e in evs2), "rejection fed back to the agent")

    print("isolation, diff, checkpoints")
    n1 = open(f"{work}/data/worktrees/{w1['id']}/ADE_NOTES.md").read()
    n2 = open(f"{work}/data/worktrees/{w2['id']}/ADE_NOTES.md").read()
    check("README'yi incele" in n1 and "ikinci ajan" in n2 and "ajan buradaydı" in n1 and "ajan buradaydı" not in n2,
          "each agent changed only its own worktree")
    check("ADE_NOTES.md" not in sh("git", "-C", repo, "ls-tree", "-r", "--name-only", "main"), "upstream repo untouched")
    _, d = req("GET", f"/v1/workspaces/{w1['id']}/diff", token=tok)
    check("ADE_NOTES.md" in d["stat"], "diff shows the new file")
    _, cps = req("GET", f"/v1/runs/{r1['id']}/checkpoints", token=tok)
    check(len(cps) >= 2, f"{len(cps)} checkpoints recorded")
    req("POST", f"/v1/checkpoints/{cps[0]['id']}/restore", token=tok)
    n1b = open(f"{work}/data/worktrees/{w1['id']}/ADE_NOTES.md").read()
    check("ajan buradaydı" not in n1b, "restore rolled the worktree back to the first checkpoint")

    print("follow-up + audit")
    req("POST", f"/v1/runs/{r2['id']}/messages", {"text": "devam et"}, token=tok)
    wait_status(tok, r2["id"], ["awaiting_approval", "completed", "failed"])
    req("POST", f"/v1/runs/{r2['id']}/cancel", token=tok, ok=False)
    wait_status(tok, r2["id"], ["cancelled", "completed", "failed"])
    _, audit = req("GET", "/v1/audit?limit=500", token=tok)
    actions = {a["action"] for a in audit}
    for a in ["login", "login_failed", "llm_call", "tool_call", "approval_granted", "approval_rejected", "checkpoint_restored"]:
        check(a in actions, f"audit contains {a}")
    print("management API")
    _, items = req("GET", "/v1/runs", token=tok)
    check(len(items) >= 2 and all("project_name" in i and "workspace_name" in i for i in items), "global task list with names")
    _, st = req("GET", "/v1/stats", token=tok)
    check(st["tokens_in_today"] > 0, f"stats: {st}")
    _, issued = req("POST", "/v1/admin/users", {"name": "mehmet", "is_admin": False}, token=tok)
    check(issued["api_key"].startswith("ade_k_"), "admin creates user, key returned once")
    _, t2 = req("POST", "/v1/auth/token", {"api_key": issued["api_key"]})
    code, _ = req("GET", "/v1/admin/users", token=t2["session_token"], ok=False)
    check(code == 403, "non-admin cannot open management API")
    code, _ = req("PATCH", f"/v1/projects/{pid}", {"approval_mode": "never"}, token=t2["session_token"], ok=False)
    check(code == 403, "non-admin cannot change project settings")
    req("POST", f"/v1/admin/users/{issued['user']['id']}/revoke", token=tok)
    code, _ = req("GET", "/v1/me", token=t2["session_token"], ok=False)
    check(code == 401, "revoking access ends the user's sessions")
    code, _ = req("POST", "/v1/auth/token", {"api_key": issued["api_key"]}, ok=False)
    check(code == 401, "revoked key can no longer sign in")
    _, p2 = req("PATCH", f"/v1/projects/{pid}", {"approval_mode": "always", "test_command": ""}, token=tok)
    check(p2["approval_mode"] == "always" and p2["test_command"] is None, "admin updates project settings")
    _, d = req("GET", f"/v1/workspaces/{w2['id']}/diff", token=tok)
    check(any(f["path"] == "ADE_NOTES.md" and f["status"] == "A" for f in d["files"]), "diff lists changed files")
    _, c = req("POST", f"/v1/workspaces/{w2['id']}/commit", {"message": "ajan notları"}, token=tok)
    log = sh("git", "-C", f"{work}/data/worktrees/{w2['id']}", "log", "--oneline", "-1")
    check(c["commit"][:7] in log and "ajan notları" in log, "commit created on the workspace branch")
    _, d = req("GET", f"/v1/workspaces/{w2['id']}/diff", token=tok)
    check(d["files"] == [] and d["base"] == "HEAD", "worktree clean after commit")
    _, d = req("GET", f"/v1/workspaces/{w2['id']}/diff?scope=branch", token=tok)
    check(d["base"] != "HEAD" and any(f["path"] == "ADE_NOTES.md" for f in d["files"]), "branch diff keeps committed work")
    check(1 in d["ai_lines"].get("ADE_NOTES.md", []), f"agent-written lines attributed: {d['ai_lines']}")
    _, files = req("GET", f"/v1/workspaces/{w2['id']}/files", token=tok)
    check("README.md" in files and "ADE_NOTES.md" in files, "file list for @-mentions")
    _, t = req("POST", f"/v1/workspaces/{w2['id']}/ai-text", {"model": "mock", "kind": "pr"}, token=tok)
    check(t["title"] != "", f"AI drafted PR text: {t['title']!r}")
    _, pr = req("POST", f"/v1/workspaces/{w2['id']}/push", token=tok)
    branches = sh("git", "-C", repo, "branch", "--list", w2["branch"])
    check(w2["branch"] in branches and pr["compare_url"] is None, "branch pushed to the project remote (no web host -> no PR link)")
    _, st = req("GET", "/v1/stats", token=tok)
    check(any(m["model"] == "mock" and m["calls"] > 0 for m in st["by_model_today"]), "per-model usage today")
    _, usage = req("GET", "/v1/admin/usage?days=1", token=tok)
    check(any(u["model"] == "mock" and u["user_name"] == "ayse" for u in usage), f"usage per user/model: {usage[:2]}")

    print("issues / merge / archive / preview")
    _, il = req("GET", f"/v1/projects/{pid}/issues", token=tok)
    check(il["source"] == "none" and il["issues"] == [] and il["note"], "local repo: no tracker, explained")
    code, _ = req("PATCH", f"/v1/projects/{pid}", {"issue_tracker": "http://evil"}, token=tok, ok=False)
    check(code == 400, "invalid tracker setting rejected")
    _, p3 = req("PATCH", f"/v1/projects/{pid}", {"issue_tracker": "jira:abc"}, token=tok)
    _, il = req("GET", f"/v1/projects/{pid}/issues", token=tok)
    check(p3["issue_tracker"] == "jira:ABC" and il["source"] == "jira" and "ADE_JIRA_URL" in il["note"], "jira tracker without server config explains what is missing")
    code, _ = req("POST", f"/v1/workspaces/{w2['id']}/merge", token=tok, ok=False)
    check(code == 403, "direct merge refused while the project setting is off")
    req("PATCH", f"/v1/projects/{pid}", {"allow_direct_merge": True}, token=tok)
    _, m = req("POST", f"/v1/workspaces/{w2['id']}/merge", token=tok)
    head = sh("git", "-C", repo, "rev-parse", "main").strip()
    check(m["commit"] == head and m["kind"] == "fast-forward" and "ADE_NOTES.md" in sh("git", "-C", repo, "ls-tree", "-r", "--name-only", "main"), f"merged into main ({m['kind']})")
    code, _ = req("POST", f"/v1/workspaces/{w2['id']}/merge", token=tok, ok=False)
    check(code == 409, "second merge: nothing to merge")
    wt = f"{work}/data/worktrees/{w2['id']}"
    open(os.path.join(wt, "dirty.txt"), "w").write("x")
    code, _ = req("POST", f"/v1/workspaces/{w2['id']}/archive", token=tok, ok=False)
    check(code == 409, "archive refused with uncommitted changes")
    os.remove(os.path.join(wt, "dirty.txt"))
    _, aw = req("POST", f"/v1/workspaces/{w2['id']}/archive", token=tok)
    check(aw["archived"] and not os.path.exists(wt), "archived: worktree folder removed")
    code, _ = req("POST", f"/v1/workspaces/{w2['id']}/runs", {"prompt": "x", "model": "mock"}, token=tok, ok=False)
    check(code == 409, "no new runs in an archived workspace")
    _, uw = req("POST", f"/v1/workspaces/{w2['id']}/unarchive", token=tok)
    check(not uw["archived"] and os.path.exists(os.path.join(wt, "ADE_NOTES.md")), "restored from the kept branch")

    # Preview proxy + design mode against a tiny dev server in the workspace.
    import socket, http.cookiejar
    s_ = socket.socket(); s_.bind(("127.0.0.1", 0)); pport = s_.getsockname()[1]; s_.close()
    open(os.path.join(wt, "index.html"), "w").write("<html><head><title>app</title></head><body><button id=b>Kaydet</button></body></html>")
    dev = subprocess.Popen([sys.executable, "-m", "http.server", str(pport), "--bind", "127.0.0.1"], cwd=wt, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(0.6)
        _, ports = req("GET", f"/v1/workspaces/{w2['id']}/ports", token=tok)
        check(ports == [pport], f"only this workspace's dev-server port is listed: {ports}")
        code, _ = req("POST", f"/v1/workspaces/{w2['id']}/preview", {"port": PORT}, token=tok, ok=False)
        check(code == 400, "ADE's own port cannot be previewed")
        _, pv = req("POST", f"/v1/workspaces/{w2['id']}/preview", {"port": pport}, token=tok)
        jar = http.cookiejar.CookieJar()
        op = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
        code = urllib.request.urlopen(urllib.request.Request(BASE + "/index.html")).status if False else None
        try:
            urllib.request.urlopen(BASE + "/index.html"); anon = 200
        except urllib.error.HTTPError as e:
            anon = e.code
        check(anon == 404, "no preview without the cookie")
        page = op.open(BASE + pv["open_path"]).read().decode()
        check("Kaydet" in page and "/__ade/design.js" in page, "preview proxied with design-mode script injected")
        try:
            op.open(BASE + pv["open_path"]); reused = 200
        except urllib.error.HTTPError as e:
            reused = e.code
        check(reused == 401, "preview link is single-use")
        pick = {"page_url": "/index.html", "selector": "#b", "html": "<button id=b>Kaydet</button>", "styles": {"color": "red"}, "rect": [0, 0, 10, 10], "text": "Kaydet"}
        r_ = urllib.request.Request(BASE + "/__ade/pick", data=json.dumps(pick).encode(), method="POST", headers={"Content-Type": "application/json"})
        op.open(r_)
        _, picks = req("GET", f"/v1/workspaces/{w2['id']}/design-picks?after=0", token=tok)
        check(len(picks) == 1 and picks[0]["selector"] == "#b" and picks[0]["id"] == 1, "design-mode pick reaches the workspace")
        _, picks = req("GET", f"/v1/workspaces/{w2['id']}/design-picks?after=1", token=tok)
        check(picks == [], "picks are incremental")
    finally:
        dev.terminate(); dev.wait()
    print("\nALL GOOD")
finally:
    if server:
        stop()
    if "--keep" not in sys.argv:
        shutil.rmtree(work, ignore_errors=True)
    else:
        print("kept", work)
