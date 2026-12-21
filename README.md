# ADE — Agentic Development Environment

Kurum içi, çoklu-ajan geliştirme ortamı: **Tauri v2 masaüstü istemci** + **Rust kontrol düzlemi** + **özel ajan motoru**.
Mimari kararlar ve "şimdi / koşullu / sonra" tablosu: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Masaüstü uygulaması (yerel mod, varsayılan)

Uygulama açıldığında ajan motoru **uygulamanın içinde, bu bilgisayarda** başlar; giriş gerekmez. Ajanlar sizin kurulu
kodlama araçlarınızdır (Claude Code, Codex, Cursor Agent, OpenCode, Gemini CLI; terminal modunda ayrıca Qwen, Copilot,
Aider, Goose, Amp) ve kendi aboneliklerinizle çalışır.

```bash
corepack pnpm install
corepack pnpm dev                 # Tauri uygulamasını açar; motor kendiliğinden başlar
```

- **İlk açılış**: çalışma şekli (Sohbet / Terminal), bilgisayarda bulunan ajanlardan varsayılanı, YOLO (izin sormadan) ve tema
  (koyu / açık / yüksek kontrast). Hepsi sonra Ayarlar'dan (Ctrl+,) ya da her workspace'in üst çubuğundan değişir.
- **Sol şerit**: ⋯ menüsü (Dosya / Düzen / Görünüm / Pencere), Workspaces, Etkinlik, Görevler, Otomasyonlar.
- **Workspaces**: Botlar (yakında), projeler ve workspace'ler. İlk açılışta `~/ade/projects/Home` deposu ve onun klasöründe
  çalışan **My workspace** oluşturulur. "Depo ekle" ile bilgisayardaki herhangi bir git klasörü eklenir; her yeni görev o
  deponun ayrı bir branch'inde git worktree olarak `~/ade/worktrees/<proje>/<branch>` altında açılır (ana klasöre dokunulmaz).
- **Workspace ekranı**: solda klasördeki kabuk, ortada seçili ajan (sohbet ya da ajanın kendi terminal arayüzü), sağda
  inceleme paneli: turlar (her turdan önce/sonra otomatik geri alma noktası, tur farkı, "Buraya geri al"), değişiklikler, önizleme.
- **Durum motoru**: terminal modundaki ajanın çıktısını izler: Çalışıyor / Onay bekliyor / Sizi bekliyor / Bitti. Çalışma bitince
  dosyalar değiştiyse geri alma noktası alır. Etkinlik ekranı "sizi bekleyenler"i en üstte gösterir.
- Terminaller panel, sekme ya da arayüz yenilense de kopmaz; uygulama kapanınca (motor uygulamanın içinde olduğu için) durur.
- Tarayıcıda geliştirmek için: `ade-server local --data-dir .ade-local` (adres ekrana, oturum anahtarı `.ade-local/local-token`
  dosyasına yazılır). `ADE_HOME` ile `~/ade` yerine başka klasör kullanılabilir.

## Ekip sunucusu (isteğe bağlı)

Gereken: Rust (stable), Node 20+, git, Linux'ta `webkit2gtk-4.1` ve çalışan bir Secret Service (GNOME Keyring/KWallet).
`npm` yoksa `corepack pnpm …` kullanın.

```bash
./scripts/dev-setup.sh            # demo repo + admin kullanıcı + "demo" projesi; API anahtarı .ade-data/dev-api-key.txt
target/debug/ade-server serve     # http://127.0.0.1:8787
corepack pnpm install
corepack pnpm dev                 # Tauri uygulamasını açar
```

Uygulamada sunucu adresi `http://127.0.0.1:8787`, API anahtarı `.ade-data/dev-api-key.txt` içindeki değer.
Gerçek bir model için `ADE_ANTHROPIC_API_KEY` ortam değişkenini sunucuda ayarlayın (ya da `ade-server.toml`'da bir vLLM uç noktası tanımlayın) ve projeyi `--allow-external-llm` ile kaydedin.

## Arayüzde neler var

- **Farkları incele** (tam ekran): tüm branch ya da yalnızca commit edilmemiş değişiklikler, satır numaraları, F7 / Shift+F7 ile değişiklikler arası gezinme. Ajanın yazdığı ve sonradan elle değiştirilmemiş satırlar mor çizgiyle işaretlenir.
- **Satıra not → ajana gönder**: satırın yanındaki + ile (Shift+tık ile aralık) not bırakın; "Ajana gönder" tüm notları dosya:satır bilgisiyle tek talimat yapar. Notlar bu cihazda saklanır.
- **Git akışı** (sağ panel): yapay zekâyla commit mesajı → Commit → Push (ana branch'e asla, force asla) → PR/MR bağlantısı (GitHub, GitLab, Bitbucket) ve yapay zekâyla PR metni.
- **Kalıcı terminal**: kabuk sunucuda yaşar; panel, uygulama veya VPN kapansa da çalışmaya devam eder, yeniden bağlanınca son çıktı geri gelir.
- **@ ile dosya ekleme** mesaj kutusunda.
- **Yarıştır**: aynı görevi birden fazla modele ayrı workspace'lerde verip süre, adım, token, test ve değişiklikleri yan yana karşılaştırın; kazananı seçip diğerlerini silin.
- **Yeni görev** (Ctrl+N veya sol üstteki düğme): proje, branch, talimat ve model tek pencerede. Workspace adı talimattan üretilir; birden çok model seçilirse (Ctrl+tık) görev yarışa dönüşür.
- **Issue'dan başlat**: GitHub ve GitLab issue'ları depo adresinden otomatik bulunur; Jira (`jira:ANAHTAR`) ve Linear (`linear:TAKIM`) proje ayarlarından bağlanır. Erişim anahtarları sunucudadır (`ADE_GITHUB_TOKEN`, `ADE_GITLAB_TOKEN`, `ADE_JIRA_URL` + `ADE_JIRA_TOKEN` [+ `ADE_JIRA_EMAIL`], `ADE_LINEAR_API_KEY`).
- **Sohbet + terminal**: sohbet başlığındaki "Terminal" ile workspace kabuğu sohbetin yanında açılır.
- **Önizleme ve tasarım modu**: sağ paneldeki Önizleme sekmesi, workspace'te çalışan geliştirme sunucularını listeler ve uygulamayı ayrı bir pencerede ADE üzerinden açar (Vite HMR dahil). Sayfadaki "◆ Tasarım modu" ile bir öğeye tıklayınca HTML'i ve hesaplanan stilleri mesaj kutusuna eklenir. Ekran görüntüsü eklenmez: kurum içi model metin tabanlı.
- **Ana branch'e birleştir**: projede açıksa (Yönetim → proje ayarları) commit'ler PR açmadan ana branch'e eklenir; mümkünse fast-forward, değilse merge commit; çakışmada hiçbir şey değişmez.
- **Arşivle**: workspace klasörü silinir, branch ve geçmiş kalır; "Arşiv" bölümünden geri yüklenebilir. Commit edilmemiş değişiklik varsa arşivlenmez.
- **Görev panosu** (Liste / Pano), durum çubuğunda model başına bugünkü kullanım, Yönetim → Kullanım'da kullanıcı/model bazında token raporu.

## Yönetici komutları

```bash
ade-server user-add --name ayse [--admin]       # API anahtarını bir kez yazdırır
ade-server key-add --name ayse                  # ek anahtar
ade-server key-revoke --name ayse               # tüm anahtarlarını iptal et
ade-server project-add --name api --repo git@git.corp:team/api.git --branch main \
    --test-command "cargo test" [--allow-external-llm] [--approval-mode always|risky|never]
ade-server models                               # etkin modeller
```

## Testler

```bash
cargo test                                      # motor, politika, checkpoint, sağlayıcı birim testleri
cargo build -p ade-server && python3 scripts/e2e.py   # uçtan uca: auth, paralel worktree, onay, restart kurtarma, checkpoint, audit
cargo test -p ade-desktop -- --include-ignored  # OS kasası (keyring) gidiş-dönüş testi dahil
corepack pnpm typecheck
```

## Dizin yapısı

```
crates/ade-protocol   REST + WS tipleri (apps/desktop/src/api/protocol.ts ile eşlenik)
crates/ade-llm        Anthropic / OpenAI-uyumlu (vLLM) / Mock sağlayıcılar
crates/ade-agent      ajan motoru: durum makinesi, araçlar, HITL politika, git checkpoint, MCP istemcisi
crates/ade-server     kontrol düzlemi: axum, SQLite, auth, worktree, AI gateway, PTY, audit, CLI
apps/desktop          Tauri v2 (src-tauri: keyring + API proxy) + React/TS arayüz
proto/runner.proto    Faz 2 orchestrator ↔ runner gRPC taslağı
```

## Bilinen sınırlamalar (MVP)

- Komutlar sunucu makinesinde, worktree dizininde çalışır (`LocalRuntime`): **güvenlik sınırı değildir**. Gerçek izolasyon Faz 2'de konteynerle gelir.
- SSO yok; API anahtarı ile giriş. OIDC + PKCE akışı dokümanda hazır.
- Yetkilendirme kaba: giriş yapan her kullanıcı tüm projeleri görür; proje rolleri Faz 3.
- LLM yanıtları stream edilmiyor (adım adım olay akışı var, token akışı yok).
- Tarayıcıda `pnpm --dir apps/desktop dev` ile açılan arayüz yalnızca UI geliştirme içindir (oturum token'ını sessionStorage'da tutar).

## Kümeye kurulum

k3s + H200 kümesine kurulum, kurum içi model (vLLM) ve bağlanma adımları: [docs/DEPLOY-K3S.md](docs/DEPLOY-K3S.md).
