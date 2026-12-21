# ADE — Mimari Karar Dokümanı (v0.1)

> Durum: **Kabul edildi (MVP için)** · Tarih: 2026-12-21
> Bu doküman, ilk gereksinim metnini mevcut kısıtlarımızla (SSO yok, geliştirme makinesinde Docker/K8s yok) karşılaştırır ve **şimdi** neyi kuracağımızı, neyi **hangi koşulla** sonraya bıraktığımızı kararlaştırır.

---

## 0. Gerçekçilik Tablosu — Ne Yapılır, Ne Koşula Bağlı

| Gereksinim | Şimdi (MVP) | Koşul / Engel | Hedef (Faz 2–3) |
|---|---|---|---|
| Tauri v2 masaüstü istemci (Win/Linux/macOS) | ✅ Yapılıyor. Linux'ta derleyip test ediyoruz. | Windows/macOS paketleri için o OS'ta (veya CI runner'da) derleme gerekir; macOS için Apple Developer imzası, Windows için code-signing sertifikası. | GitHub Actions/GitLab CI matris build + imzalama + updater. |
| SSO/OIDC + PKCE girişi | ❌ Şimdi yok — **API key ile giriş** yapıyoruz. | Kurum IdP'si (Keycloak/Entra/Okta) ve bir `client_id` + redirect URI kaydı gerekir. | `AuthProvider` arayüzü hazır; OIDC eklenince API key aynı keyring yuvasında refresh token'ın yerini alır. Akış §2'de. |
| Token'ı OS kasasında (keyring) saklama | ✅ Yapılıyor (`keyring` crate: Secret Service / macOS Keychain / Windows Credential Manager). | Linux'ta çalışan bir Secret Service (gnome-keyring/KWallet) gerekir — sizde var. | Aynı. |
| Uzak çalıştırma (konteyner, K8s) | ⚠️ Kısmi. **`LocalRuntime`**: worktree'ler ve komutlar sunucu makinesinde ayrı dizinlerde, temizlenmiş ortam değişkenleriyle çalışır. **Bu bir güvenlik sınırı değildir.** | Docker veya bir K8s kümesi gerekir (geliştirme makinenizde yok). | `WorkspaceRuntime` trait'i aynı kalır; `DockerRuntime` → `K8sRuntime` (pod başına workspace, gVisor/Kata, NetworkPolicy). |
| Paralel ajanlar için izole git worktree | ✅ Yapılıyor: proje başına bare-repo cache + ajan/workspace başına `git worktree` + ayrı branch. | — | Konteynerde aynı mekanizma (cache PVC + worktree), hassas projelerde `clone --reference`. |
| Uzak terminal (PTY) | ✅ Yapılıyor: sunucuda `portable-pty`, WebSocket ile `xterm.js`. | — | PTY konteyner içindeki runner'da çalışır, gateway üzerinden proxy'lenir. |
| Özel ajan motoru | ✅ Yapılıyor: durum makinesi, araçlar, checkpoint (git), HITL onayı, bağlantı kopsa da arka planda devam, sunucu yeniden başlasa da kaldığı yerden devam. | — | Motor runner konteynerine taşınır (kod aynı crate). |
| MCP sunucularına bağlanma | ✅ stdio MCP istemcisi (initialize / tools/list / tools/call). Yönetici yapılandırır. | — | Streamable HTTP transport, proje bazlı MCP izin listesi. |
| Hibrit LLM (vLLM + ticari API) | ✅ Sağlayıcılar yazıldı: Anthropic Messages API, OpenAI-uyumlu (vLLM/OpenAI), ve **Mock** (anahtarsız uçtan uca test için). | Gerçek çağrı için sunucuda API anahtarı (env) veya erişilebilir bir vLLM uç noktası gerekir. | Streaming, maliyet/kota, model yönlendirme. |
| Dış API anahtarları sadece sunucuda | ✅ Anahtarlar sunucu config/env'inde; istemci hiçbir zaman görmez. | — | Vault/KMS entegrasyonu. |
| Hassas projede dış LLM engeli | ✅ Proje bayrağı `allow_external_llm=false` → gateway dış modelleri reddeder (ve audit'e yazar). | — | Veri sınıflandırma + DLP. |
| Audit log | ✅ Append-only tablo: giriş, LLM çağrısı (token sayısı), araç çağrısı, komut, onay/ret. | — | Hash zinciri + SIEM'e aktarım (Faz 3). |
| Protobuf/gRPC | ❌ MVP'de yok. | `protoc` kurulu değil ve tek süreçli MVP'de gerek yok. | Orchestrator ↔ runner arasında gRPC (Faz 2). Sözleşme taslağı `proto/` altında. |

**Özet karar:** Tek bir Rust kontrol düzlemi (`ade-server`) + ayrı bir kütüphane olarak ajan motoru (`ade-agent`) + Tauri istemci. Ajan motoru ve runtime arayüzleri, Faz 2'de konteynere taşınacak şekilde soyut tutuldu; MVP'de bunlar aynı süreçte çalışır.

---

## 1. Uçtan Uca Mimari ve Veri Akışı

### 1.1 MVP (şu an kurulan)

```
┌──────────────────────── Geliştirici makinesi ────────────────────────┐
│ Tauri App                                                            │
│  ┌───────────── WebView (React/TS) ──────────────┐                    │
│  │ UI: projeler, workspace'ler, ajan zaman akışı │                    │
│  │ onay kartları, diff, xterm.js                 │                    │
│  └───────┬────────────────────────────┬──────────┘                    │
│          │ invoke() (IPC)             │ WebSocket (tek kullanımlık     │
│  ┌───────▼──────────── Rust core ─────┐│  ticket ile)                  │
│  │ auth (keyring), HTTP proxy,        ││                               │
│  │ token asla JS'e verilmez           ││                               │
│  └───────┬────────────────────────────┘│                               │
└──────────┼─────────────────────────────┼──────────────────────────────┘
           │ HTTPS (REST, Bearer)        │ WSS
┌──────────▼─────────────────────────────▼──────── Sunucu ───────────────┐
│ ade-server (axum)                                                       │
│  ├─ auth: API key → oturum token'ı (opak, hash'li, TTL)                 │
│  ├─ projects / workspaces (WorktreeManager: bare cache + worktree)      │
│  ├─ RunManager: ajan çalıştırmaları (tokio task, DB'de kalıcı durum)    │
│  ├─ ade-agent motoru ── araçlar ──► WorkspaceRuntime (LocalRuntime)     │
│  ├─ AI Gateway: politika + audit ──► Anthropic | OpenAI-uyumlu (vLLM)   │
│  ├─ PTY servisi (portable-pty) ◄─ WS ─► istemci                         │
│  └─ SQLite: users, api_keys, sessions, projects, workspaces, runs,      │
│             run_events, approvals, checkpoints, audit_log               │
└─────────────────────────────────────────────────────────────────────────┘
```

### 1.2 Hedef (Faz 2–3)

```
Tauri ──HTTPS/WSS──► API Gateway (Envoy/Traefik, mTLS içeride, rate limit, WAF)
                         │
         ┌───────────────┼────────────────────┬──────────────────┐
         ▼               ▼                    ▼                  ▼
   Auth (OIDC RP)   Control Plane API    Workspace Orchestrator  AI Gateway
   token doğrulama  (projects, runs)     (K8s API: pod/PVC)      (policy, quota,
                         │                    │ gRPC (mTLS)       audit, key vault)
                         │                    ▼                      ▲
                         │          ┌── Workspace Pod (gVisor) ──┐   │ HTTP/2
                         │          │ ade-runner:                │   │ (yalnızca
                         └─events──►│  • ajan motoru             ├───┘  gateway'e
                          (NATS/    │  • PTY servisi             │      egress izni)
                          Postgres) │  • worktree /workspace     │
                                    └────────────────────────────┘
```

### 1.3 Protokoller

| Bağlantı | MVP | Hedef | Gerekçe |
|---|---|---|---|
| WebView ↔ Tauri Rust | Tauri IPC (`invoke`) | aynı | Token Rust tarafında kalır. |
| İstemci ↔ sunucu (komut) | HTTPS REST + JSON | aynı (+ OpenAPI) | Basit, proxy/WAF dostu. |
| İstemci ↔ sunucu (canlı olaylar) | WSS, `after_seq` ile kaldığı yerden devam | aynı | Bağlantı koparsa olay kaybı yok (olaylar DB'de sıralı). |
| İstemci ↔ PTY | WSS, binary frame = terminal verisi, text frame = `{"type":"resize"}` | aynı (gateway proxy) | Düşük gecikme. |
| Orchestrator ↔ runner | (aynı süreç) | gRPC + mTLS (`proto/runner.proto`) | Çift yönlü stream, tip güvenliği. |
| Motor ↔ LLM | Gateway içinden HTTP/1.1–2 | Runner → AI Gateway HTTP/2 | Anahtarlar runner'a hiç girmez. |

### 1.4 Güvenlik sınırları

1. **WebView güvenilmez sayılır**: oturum token'ı JS'e verilmez; WS için 30 sn geçerli, tek kullanımlık *ticket* alınır.
2. **İstemci ↔ sunucu**: TLS zorunlu (prod). API key yalnızca keyring'de, sunucuda SHA-256 hash'i saklanır.
3. **Ajan ↔ dosya sistemi**: tüm yollar worktree köküne göre çözülür, `..`/symlink kaçışı reddedilir. MVP'de komutlar aynı makinede koştuğu için **gerçek izolasyon Faz 2'de konteynerle** gelir.
4. **LLM anahtarları**: yalnızca sunucu env'inde. Gateway, projenin `allow_external_llm` bayrağına göre dış modelleri reddeder.
5. **Audit**: her LLM çağrısı, araç çağrısı, onay/ret, PTY oturumu açılışı yazılır.

---

## 2. Kimlik Doğrulama

### 2.1 MVP: API Key → Oturum Token'ı

```
Yönetici:  ade-server user add --name ayse   →  "ade_k_…" (bir kez gösterilir)
Kullanıcı: Uygulama → "Sunucu URL + API key" → Rust: POST /v1/auth/token
           ← { session_token, expires_at, user }
           Rust: keyring["ade/<server>"] = api_key ; session_token yalnız bellekte
Açılışta:  keyring'den key oku → yeni oturum token'ı al (sessiz giriş)
Çıkış:     POST /v1/auth/logout + keyring kaydını sil
```

Bu model bilinçli olarak OIDC'ye benzer: **API key ≈ refresh token**, **oturum token'ı ≈ access token**. OIDC geldiğinde sadece "uzun ömürlü sırrı nereden aldığımız" değişir.

### 2.2 Hedef: OIDC Authorization Code + PKCE (IdP hazır olunca)

1. Rust: `code_verifier` (43–128 karakter, CSPRNG) + `code_challenge = BASE64URL(SHA256(verifier))`, `state`, `nonce` üret.
2. **Loopback** (önerilen, RFC 8252): `127.0.0.1:0` üzerinde rastgele portta dinle → `redirect_uri=http://127.0.0.1:<port>/callback`. Deep-link (`ade://callback`) alternatif; ancak Linux'ta `.desktop` kaydı ve Windows'ta registry gerektirir, başka uygulamalar şemayı ele geçirebilir. Loopback birincil, deep-link yedek.
3. `tauri-plugin-opener` ile sistem tarayıcısında `authorize?response_type=code&client_id=…&code_challenge=…&code_challenge_method=S256&state=…&nonce=…` açılır.
4. Callback'te `state` doğrulanır, `code` + `code_verifier` ile token endpoint'ine POST edilir (public client, secret yok).
5. `id_token` imzası/nonce doğrulanır; `refresh_token` keyring'e, `access_token` bellekte.
6. Sunucu, access token'ı IdP JWKS ile doğrular (MVP'deki oturum tablosu yerine).

Örnek iskelet (Faz 3'te eklenecek `apps/desktop/src-tauri/src/oidc.rs`):

```rust
use sha2::{Digest, Sha256};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub struct Pkce { pub verifier: String, pub challenge: String }
pub fn pkce() -> Pkce {
    let verifier = URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    Pkce { verifier, challenge }
}

pub async fn login(app: &tauri::AppHandle, cfg: &OidcConfig) -> anyhow::Result<Tokens> {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let redirect = format!("http://127.0.0.1:{}/callback", listener.local_addr()?.port());
    let (p, state) = (pkce(), uuid::Uuid::new_v4().to_string());
    let url = format!("{}?response_type=code&client_id={}&redirect_uri={}&scope=openid%20offline_access\
        &code_challenge={}&code_challenge_method=S256&state={}",
        cfg.authorize_endpoint, cfg.client_id, urlencoding::encode(&redirect), p.challenge, state);
    tauri_plugin_opener::open_url(url, None::<&str>)?;
    let (code, got_state) = accept_one_callback(listener).await?;   // tek istek, 5 dk timeout
    anyhow::ensure!(got_state == state, "state mismatch");
    let tokens = exchange_code(cfg, &code, &p.verifier, &redirect).await?;
    keyring::Entry::new("ade", &cfg.issuer)?.set_password(&tokens.refresh_token)?;
    Ok(tokens)
}
```

---

## 3. Paralel Git Worktree ve İzolasyon

### 3.1 Dizin düzeni (sunucu)

```
<data_dir>/
  repos/<project_id>.git          # bare cache (tek kopya nesne deposu)
  worktrees/<workspace_id>/       # her workspace/ajan için ayrı çalışma ağacı
```

### 3.2 Workspace oluşturma (proje başına `Mutex` altında)

```bash
# ilk kez
git clone --bare <repo_url> repos/<pid>.git
git -C repos/<pid>.git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
# her yeni workspace
git -C repos/<pid>.git fetch --prune origin
git -C repos/<pid>.git worktree add -b ade/<wsid8> ../../worktrees/<wsid> origin/<base_branch>
```

- Her ajan **ayrı branch** (`ade/<id>`) ve ayrı dizinde çalışır → aynı dosyayı ezemezler.
- Nesne deposu paylaşılır → 10 ajan = 10× disk değil.
- `git worktree add/remove` ortak metadata'ya yazdığı için **proje başına kilit**; dosya düzenleme ve commit'ler worktree'ye özel olduğundan kilitsiz.
- Silme: `git worktree remove --force` + `git branch -D ade/<id>` + `git worktree prune`.

### 3.3 Checkpoint (kullanıcının index/branch'ine dokunmadan)

```bash
GIT_INDEX_FILE=<tmp> git add -A                      # geçici index
tree=$(GIT_INDEX_FILE=<tmp> git write-tree)
commit=$(git commit-tree $tree -p HEAD -m "ade checkpoint run=<r> step=<n>")
git update-ref refs/ade/checkpoints/<run>/<n> $commit
# geri yükleme
git read-tree -u --reset <commit> && git clean -fd   # (HEAD değişmez)
```

### 3.4 Konteyner modeli (Faz 2)

- Düğüm başına **proje cache PVC**'si (`/cache/<pid>.git`), workspace pod'una mount edilir; worktree pod'un `emptyDir`'ine (`/workspace`) eklenir. `.git` dosyası `/cache/...` yolunu gösterdiği için yollar pod içinde ve dışında aynı tutulur.
- Risk: RW cache'e erişen bir pod, aynı projenin diğer worktree'lerinin ref'lerini değiştirebilir. Bu yüzden cache **proje başına** (kiracılar arası paylaşım yok); **hassas projelerde** `git clone --reference /cache/<pid>.git --dissociate` (cache RO mount) kullanılır.
- Pod: `runAsNonRoot`, `readOnlyRootFilesystem`, `seccomp: RuntimeDefault`, gVisor `runtimeClassName`, CPU/RAM limitleri, NetworkPolicy: yalnızca AI Gateway + paket mirror'ları.

### 3.5 PTY akışı

```
xterm.js ──WSS /v1/workspaces/{id}/pty?ticket=…──► ade-server
   binary frame (stdin)  ───────────────────────►  portable-pty master.write
   text {"type":"resize","cols","rows"} ────────►  master.resize
   binary frame (stdout) ◄───────────────────────  okuma thread'i (spawn_blocking)
```
PTY `bash -l` olarak worktree dizininde, temizlenmiş env ile başlar; oturum açılışı/kapanışı audit'e yazılır.

---

## 4. Ajan Motoru

### 4.1 Durum makinesi

```
           ┌──────────┐ start
           │  Queued  │─────────┐
           └──────────┘         ▼
                         ┌─────────────┐  LLM yanıtı: araç yok   ┌───────────┐
          ┌─────────────►│  Planning   │────────────────────────►│ Completed │
          │              └──────┬──────┘                         └───────────┘
          │                     │ araç çağrıları
          │                     ▼
          │              ┌─────────────┐ politika: onay gerekli  ┌──────────────────┐
          │              │ ToolPending │────────────────────────►│ AwaitingApproval │
          │              └──────┬──────┘◄────── onay/ret ────────└──────────────────┘
          │                     │ izinli
          │                     ▼
          │              ┌─────────────┐
          │              │  Executing  │ → Observe (tool_result mesajı)
          │              └──────┬──────┘
          │                     ▼
          │              ┌──────────────┐  dosya değiştiyse git snapshot
          └──────────────│ Checkpointing│
                         └──────────────┘
  Her durumdan: Failed (hata/limit), Cancelled (kullanıcı)
```

- **Kalıcılık:** her geçişten sonra `runs.state`, `runs.messages` (tam konuşma), `runs.step` DB'ye yazılır; her olay `run_events(seq)`'a eklenir.
- **Bağlantı koparsa:** çalıştırma bir tokio görevidir, WebSocket'e bağlı değildir. İstemci `after_seq=N` ile tekrar bağlanıp kaçırdığı olayları alır.
- **Sunucu yeniden başlarsa:** açılışta terminal olmayan durumdaki run'lar yüklenir; `AwaitingApproval` olanlar onay bekler, diğerleri son kaydedilen konuşmadan `Planning`'e döner (yarım kalan araç çağrıları için "interrupted" tool_result yazılır).
- **Limitler:** `max_steps`, araç başına timeout, çıktı kırpma (64 KB).

### 4.2 Araç şeması (LLM'e gönderilen)

| Araç | Girdi | Varsayılan politika |
|---|---|---|
| `read_file` | `path, offset?, limit?` | otomatik |
| `list_dir` | `path?` | otomatik |
| `search_code` | `pattern, path?` (git grep -E) | otomatik |
| `write_file` | `path, content` | otomatik (checkpoint'li) — `approval_mode=always` ise onaylı |
| `edit_file` | `path, old_text, new_text` | `write_file` ile aynı |
| `run_command` | `command, timeout_secs?` | **onay gerekli** (izin listesindeki salt-okur komutlar hariç) |
| `run_tests` | — (projenin `test_command`'ı) | otomatik (yönetici tanımladı) |
| `mcp__<srv>__<tool>` | MCP şeması | **onay gerekli** |

Örnek tanım:

```json
{ "name": "run_command",
  "description": "Run a shell command in the workspace root. Requires user approval unless read-only.",
  "input_schema": { "type": "object", "additionalProperties": false,
    "properties": { "command": {"type":"string"}, "timeout_secs": {"type":"integer","minimum":1,"maximum":1800} },
    "required": ["command"] } }
```

Proje `approval_mode`: `always` (her yazma/komut onaylı) · `risky` (varsayılan) · `never` (yalnız güvenilir otomasyon).

### 4.3 Arayüzler (Faz 2'de konteynere taşımayı kolaylaştıran)

```rust
#[async_trait] pub trait LlmClient   { async fn complete(&self, req: LlmRequest) -> Result<LlmResponse>; }
#[async_trait] pub trait RunStore    { async fn save(&self, run: &RunState); async fn event(&self, run: Uuid, e: RunEvent) -> i64; }
#[async_trait] pub trait ApprovalGate{ async fn wait(&self, run: Uuid, approval: Uuid) -> Decision; }
pub trait WorkspaceRuntime { fn root(&self) -> &Path; async fn exec(&self, cmd: &str, timeout: Duration) -> ExecResult; }
```
MVP'de bunların hepsi `ade-server` içinde uygulanır; Faz 2'de `ade-runner` aynı motoru gRPC tabanlı `RunStore`/`ApprovalGate` ve HTTP tabanlı `LlmClient` ile çalıştırır.

### 4.4 LLM sağlayıcıları

- **Anthropic** (`/v1/messages`, `anthropic-version: 2026-10-21`, varsayılan model `claude-opus-5-5`, `output_config.effort`, `stop_reason` = `refusal` ele alınır). Asistan içerik blokları (thinking dahil) **değiştirilmeden** geri gönderilir.
- **OpenAI-uyumlu** (`/v1/chat/completions` + `tools`) → OpenAI ve kurum içi **vLLM** (`--enable-auto-tool-choice`).
- **Mock** → anahtarsız; deterministik senaryo (dizini listele → README oku → dosya yaz → onaylı komut → bitir). Uçtan uca testlerde kullanılır.

---

## 5. Monorepo ve Yol Haritası

```
ade-app/
├─ Cargo.toml                 # Rust workspace
├─ package.json, pnpm-workspace.yaml
├─ docs/ARCHITECTURE.md
├─ proto/runner.proto         # Faz 2 orchestrator↔runner sözleşme taslağı
├─ crates/
│  ├─ ade-protocol/           # REST DTO'ları + WS olayları (tek doğruluk kaynağı)
│  ├─ ade-llm/                # LLM tipleri + Anthropic / OpenAI-uyumlu / Mock
│  ├─ ade-agent/              # motor: durum makinesi, araçlar, checkpoint, MCP, politika
│  └─ ade-server/             # kontrol düzlemi: axum, SQLite, auth, worktree, PTY, gateway, audit, CLI
├─ apps/desktop/              # Tauri v2
│  ├─ src-tauri/              # Rust: auth+keyring, API proxy, WS ticket
│  └─ src/                    # React + TS (+ src/api/protocol.ts ≡ ade-protocol)
└─ deploy/                    # (Faz 2) Dockerfile, Helm chart, NetworkPolicy
```

### Faz 1 — MVP (şimdi, ~4–6 hafta)
- [x] API key auth + keyring, tek kullanımlık WS ticket
- [x] Proje kaydı (yönetici CLI), bare cache + worktree, diff
- [x] Ajan motoru: durum makinesi, 7 yerleşik araç, HITL onayı, git checkpoint/geri alma, MCP stdio
- [x] Arka planda devam + yeniden bağlanma + sunucu yeniden başlatma kurtarma
- [x] AI Gateway: Anthropic / OpenAI-uyumlu / Mock, `allow_external_llm`, audit
- [x] PTY over WebSocket + xterm.js
- [ ] Streaming LLM yanıtları, token kotası
- **Çıkış kriteri:** 2 geliştirici, aynı projede 3'er paralel ajanla, sunucu yeniden başlatılsa da iş kaybetmeden çalışabiliyor.

### Faz 2 — Ölçekleme (Docker/K8s erişimi gelince)
- `ade-runner` binary'si + `DockerRuntime` → `K8sRuntime` (pod/PVC yaşam döngüsü, boşta kapatma)
- gRPC (`proto/runner.proto`) + mTLS, NATS veya Postgres LISTEN/NOTIFY ile olay dağıtımı
- SQLite → PostgreSQL, çok replika kontrol düzlemi
- Git push / PR açma (servis hesabı veya kullanıcının delegasyonu)
- Windows/macOS CI build'leri, imzalama, otomatik güncelleme

### Faz 3 — Kurumsal Güvenlik (IdP hazır olunca)
- OIDC + PKCE (loopback), JWKS doğrulama, SCIM ile kullanıcı senkronu, RBAC (proje rolleri)
- gVisor/Kata, egress allow-list, secret'ların Vault'tan just-in-time enjeksiyonu
- Audit hash zinciri + SIEM aktarımı, veri sınıflandırma/DLP, proje bazlı model politikası
- Pen-test, tehdit modeli (STRIDE) ve uyum dokümantasyonu
