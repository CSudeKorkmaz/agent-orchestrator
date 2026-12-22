# Installing ADE on the k3s cluster

This document describes the ADE installation on the `gpu-node-1` / `gpu-node-2` k3s cluster.
Everything is in the `ade` namespace; the resources of other teams on the cluster are not touched.

## Components

| Resource | What it does |
|---|---|
| `deploy/ade-server` | ADE control plane (API, agent engine, worktrees, audit log). Single replica, pinned to `gpu-node-1`. |
| `pvc/ade-data` (50 Gi) | SQLite database, git caches, worktrees. |
| `svc/ade-server` NodePort **30787** | The address the desktop app connects to. |
| `deploy/ade-llm` | **Qwen3-32B-FP8** on vLLM: tool calling enabled, 40K context. |
| vGPU slice | Volcano/HAMi: **100 GB** of the H200's memory and **60%** of its compute, in the `inference-queue` queue. |
| `pvc/ade-models` (80 Gi) | Model weights. Downloaded from Hugging Face on first start, not downloaded again afterwards. |
| `netpol/ade-llm-only-from-ade-server` | Only ade-server can reach the model; code does not leave the namespace. |

The model is defined with `external = false` in the gateway, so projects marked "no external models" can use it too.

## Install / update

Run the commands from the repo root on the developer machine.

`user@your-server`, `gpu-node-1` and `gpu-node-2` are placeholders: replace them with your own SSH target and node names. Keep the real values out of the repository (for example in the git-ignored `.ade-data/` folder).

1. Send the sources to the server:

   ```bash
   rsync -az --delete --exclude-from=.dockerignore ./ user@your-server:~/ade-build/
   ```

2. Build the image on the server, push it to the registry and install it:

   ```bash
   ssh user@your-server '
     cd ~/ade-build && TAG=$(date +%Y%m%d-%H%M)
     docker build -f deploy/Dockerfile -t 127.0.0.1:5000/ade/ade-server:$TAG .
     docker push 127.0.0.1:5000/ade/ade-server:$TAG
     sed "s#__IMAGE__#127.0.0.1:5000/ade/ade-server:$TAG#; s#__NODE__#gpu-node-1#" deploy/k8s/ade.yaml | KUBECONFIG=~/.kube/config kubectl apply -f -'
   ```

Open tasks are not lost when `ade-server` is updated. As the server restarts, `recover()` resumes unfinished tasks; those waiting for approval keep waiting.

## First administrator and keys

Create the first administrator:

```bash
ssh user@your-server 'KUBECONFIG=~/.kube/config kubectl -n ade exec deploy/ade-server -- ade-server user-add --name <name> --admin'
```

Store the key from the command's output in a safe place. You can add further users from **Administration → Users** in the app.

## Connecting from the desktop

The desktop app connects to remote servers only over **HTTPS**. Until TLS is set up, use an SSH tunnel:

```bash
ssh -N -L 8788:127.0.0.1:30787 user@your-server
```

Then enter `http://127.0.0.1:8788` as the server address in the app. Port 8788 was chosen so it does not clash with 8787, used by the local development server.

## Measured performance (2026-12-21)

- About **77 tokens/s** generation in a single stream. CUDA graph is on, using 60% of the H200's compute.
- The KV cache is 56 GB (about 230 thousand tokens). With 40K context, 5–6 long requests can be served at once.
- The demo task, "add mul/div to calc.py, run the tests, complete the README", finished in about **1 minute** and the tests passed.
- With `--enforce-eager` the speed drops to about 22 tokens/s; CUDA graph works fine with HAMi, so the flag is not used.

## Projects

The project's git repository must be reachable from the server pod (in-house git server or HTTPS). Private repositories need a read-only deploy key or token. This will be added as a Secret in a later step.

## Enabling Claude (optional)

```bash
kubectl -n ade create secret generic ade-llm-keys --from-literal=ADE_ANTHROPIC_API_KEY=...
kubectl -n ade rollout restart deploy/ade-server
```

The external model can only be used in projects with `allow_external_llm` enabled.

## Issue trackers (optional)

Public GitHub/GitLab repositories work without a key; keys for private repositories, Jira and Linear go into the same Secret:

```bash
kubectl -n ade create secret generic ade-llm-keys --dry-run=client -o yaml \
  --from-literal=ADE_GITHUB_TOKEN=... --from-literal=ADE_GITLAB_TOKEN=... \
  --from-literal=ADE_JIRA_URL=https://jira.company.local --from-literal=ADE_JIRA_TOKEN=... \
  --from-literal=ADE_LINEAR_API_KEY=... | kubectl apply -f -
kubectl -n ade rollout restart deploy/ade-server
```

(Include the keys already in the Secret in the same command; `apply` replaces the Secret as a whole.) Jira Cloud also needs `ADE_JIRA_EMAIL`.

## Known limits / next steps

- **Agent isolation:** agent commands currently run inside the ade-server container. The container is not root, but workspaces share it. The next step is `KubeRuntime`: a separate pod, resource limits and network restrictions for each workspace.
- **TLS:** ingress-nginx is currently cluster-internal only. Once an Ingress with an in-house certificate is added, the SSH tunnel is no longer needed.
- **Context:** the model context is 40K (can be raised to 128K with YaRN). If the context fills up in a very long task, the task ends with an error; summarizing the history (compaction) does not exist yet.
- **Preview:** the previewed app's own `/v1/` and `/__ade/` paths clash with ADE's and do not work in the preview. Design mode selections are kept in server memory and are lost on restart.
- **Disk:** `ade-data` and `ade-models` are local-path volumes, so they are tied to `gpu-node-1`.
