# ADE'yi k3s kümesine kurmak

Bu belge ADE'nin `gpu-node-1` / `gpu-node-2` k3s kümesindeki kurulumunu anlatır.
Her şey `ade` namespace'indedir; kümedeki diğer ekiplerin kaynaklarına dokunulmaz.

## Bileşenler

| Kaynak | Ne yapar |
|---|---|
| `deploy/ade-server` | ADE kontrol düzlemi (API, ajan motoru, worktree'ler, denetim kaydı). Tek kopya, `gpu-node-1`'e sabit. |
| `pvc/ade-data` (50 Gi) | SQLite veritabanı, git önbellekleri, worktree'ler. |
| `svc/ade-server` NodePort **30787** | Masaüstü uygulamasının bağlandığı adres. |
| `deploy/ade-llm` | vLLM ile **Qwen3-32B-FP8**: araç çağırma açık, 40K bağlam. |
| vGPU dilimi | Volcano/HAMi: H200'ün **100 GB** belleği ve **%60** işlem gücü, `inference-queue` kuyruğunda. |
| `pvc/ade-models` (80 Gi) | Model ağırlıkları. İlk açılışta Hugging Face'ten indirilir, sonraki açılışlarda yeniden indirilmez. |
| `netpol/ade-llm-only-from-ade-server` | Modele yalnızca ade-server erişebilir; kod namespace dışına çıkmaz. |

Model gateway'de `external = false` olarak tanımlıdır. Bu yüzden "harici modele izin yok" işaretli projeler de bu modeli kullanabilir.

## Kurulum / güncelleme

Komutlar repo kökünde, geliştirici makinesinde çalıştırılır.

1. Kaynakları sunucuya gönderin:

   ```bash
   rsync -az --delete --exclude-from=.dockerignore ./ user@your-server:~/ade-build/
   ```

2. İmajı sunucuda derleyip registry'ye gönderin ve kurun:

   ```bash
   ssh user@your-server '
     cd ~/ade-build && TAG=$(date +%Y%m%d-%H%M)
     docker build -f deploy/Dockerfile -t 127.0.0.1:5000/ade/ade-server:$TAG .
     docker push 127.0.0.1:5000/ade/ade-server:$TAG
     sed "s#__IMAGE__#127.0.0.1:5000/ade/ade-server:$TAG#; s#__NODE__#gpu-node-1#" deploy/k8s/ade.yaml | KUBECONFIG=~/.kube/config kubectl apply -f -'
   ```

`ade-server` güncellemelerinde açık görevler kaybolmaz. Sunucu yeniden başlarken `recover()` yarım kalan görevleri sürdürür; onay bekleyenler beklemeye devam eder.

## İlk yönetici ve anahtarlar

İlk yönetici kullanıcıyı oluşturun:

```bash
ssh user@your-server 'KUBECONFIG=~/.kube/config kubectl -n ade exec deploy/ade-server -- ade-server user-add --name <ad> --admin'
```

Komutun çıktısındaki anahtarı güvenli bir yerde saklayın. Sonraki kullanıcıları uygulamadaki **Yönetim → Kullanıcılar** ekranından ekleyebilirsiniz.

## Masaüstünden bağlanma

Masaüstü uygulaması uzak sunuculara yalnızca **HTTPS** ile bağlanır. TLS kurulana kadar SSH tüneli kullanın:

```bash
ssh -N -L 8788:127.0.0.1:30787 user@your-server
```

Ardından uygulamada sunucu adresi olarak `http://127.0.0.1:8788` girin. 8788 portu, yerel geliştirme sunucusunun kullandığı 8787 ile çakışmasın diye seçildi.

## Ölçülen performans (21.12.2026)

- Tek akışta yaklaşık **77 token/sn** üretim. CUDA graph açık, H200'ün %60 işlem gücü kullanılıyor.
- KV önbelleği 56 GB (yaklaşık 230 bin token). 40K bağlamla aynı anda 5–6 uzun istek karşılanabiliyor.
- Demo görev, "calc.py'ye mul/div ekle, testleri çalıştır, README'yi tamamla", yaklaşık **1 dakikada** bitti ve testler geçti.
- `--enforce-eager` ile hız yaklaşık 22 token/sn'ye düşüyor; HAMi ile CUDA graph sorunsuz çalıştığı için bu bayrak kullanılmıyor.

## Projeler

Projenin git deposu sunucu pod'undan erişilebilir olmalıdır (kurum içi git sunucusu veya HTTPS). Özel depolar için okuma yetkili bir deploy anahtarı veya token gerekir. Bu, sonraki adımda Secret olarak eklenecek.

## Claude'u açmak (opsiyonel)

```bash
kubectl -n ade create secret generic ade-llm-keys --from-literal=ADE_ANTHROPIC_API_KEY=...
kubectl -n ade rollout restart deploy/ade-server
```

Harici model yalnızca `allow_external_llm` açık projelerde kullanılabilir.

## Issue takip araçları (opsiyonel)

GitHub/GitLab herkese açık depolar anahtarsız çalışır; özel depolar, Jira ve Linear için anahtarlar aynı Secret'a eklenir:

```bash
kubectl -n ade create secret generic ade-llm-keys --dry-run=client -o yaml \
  --from-literal=ADE_GITHUB_TOKEN=... --from-literal=ADE_GITLAB_TOKEN=... \
  --from-literal=ADE_JIRA_URL=https://jira.kurum.local --from-literal=ADE_JIRA_TOKEN=... \
  --from-literal=ADE_LINEAR_API_KEY=... | kubectl apply -f -
kubectl -n ade rollout restart deploy/ade-server
```

(Mevcut Secret'taki anahtarları da aynı komuta ekleyin; `apply` Secret'ı bütünüyle değiştirir.) Jira Cloud için `ADE_JIRA_EMAIL` de gerekir.

## Bilinen sınırlar / sıradakiler

- **Ajan izolasyonu:** Ajan komutları şimdilik ade-server konteynerinin içinde çalışıyor. Konteyner root değil, ama workspace'ler aynı konteyneri paylaşıyor. Sıradaki adım `KubeRuntime`: her workspace için ayrı pod, kaynak sınırı ve ağ kısıtı.
- **TLS:** ingress-nginx şu an yalnızca küme içinde. Kurum içi bir sertifika ile Ingress eklenince SSH tüneline gerek kalmaz.
- **Bağlam:** Model bağlamı 40K (YaRN ile 128K'ya çıkarılabilir). Çok uzun görevlerde bağlam dolarsa görev hata ile biter; geçmişi özetleme (compaction) henüz yok.
- **Önizleme:** Önizlenen uygulamanın kendi `/v1/` ve `/__ade/` yolları ADE'ninkilerle çakışır ve önizlemede çalışmaz. Tasarım modu seçimleri sunucu belleğinde tutulur, yeniden başlatmada silinir.
- **Disk:** `ade-data` ve `ade-models` local-path olduğu için `gpu-node-1`'e bağlı.
