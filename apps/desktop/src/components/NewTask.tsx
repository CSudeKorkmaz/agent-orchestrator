import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useStore } from "../state/store";
import { startTask } from "../state/tasks";
import { Composer } from "./ChatView";
import { Icon } from "./icons";

const SUGGESTIONS = [
  "Testleri çalıştır, başarısız olanları düzelt",
  "Koddaki TODO'ları bul ve tamamla",
  "README'yi projenin güncel haline göre güncelle",
  "Bu depoyu incele ve mimarisini özetle",
];

export default function NewTask({ workspaceId }: { workspaceId: string }) {
  const s = useStore();
  const ws = s.workspaceById(workspaceId);
  const project = ws ? s.projectById(ws.project_id) : undefined;
  const models = s.modelsFor(project);
  const [model, setModel] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [race, setRace] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);

  useEffect(() => { if (!model && models[0]) setModel(models[0].id); }, [models, model]);
  useEffect(() => { if (race && picked.length === 0) setPicked(models.slice(0, 3).map((m) => m.id)); }, [race, picked.length, models]);

  if (!ws || !project) return <div className="empty">Workspace bulunamadı.</div>;

  const start = async (prompt: string) => {
    if (race) {
      if (picked.length < 2) { setErr("Yarıştırmak için en az iki model seçin."); return; }
      setBusy(true);
      setErr(null);
      try {
        const tab = await startTask(s, { projectId: project.id, name: `yaris-${s.races.length + 1}`, base: ws.base_branch, prompt, models: picked });
        s.close(`new:${ws.id}`);
        s.open(tab);
      } catch (e) {
        setErr(String(e));
      } finally {
        setBusy(false);
      }
      return;
    }
    setErr(null);
    try {
      const r = await api.createRun(ws.id, prompt, model);
      await s.refresh();
      s.close(`new:${ws.id}`);
      s.open({ kind: "run", runId: r.id });
    } catch (e) {
      setErr(String(e));
    }
  };

  return (
    <div className="newtask">
      <div className="nt-inner">
        <div className="nt-ctx">
          <span className="chip"><Icon name="folder" size={12} /> {project.name}</span>
          <span className="chip"><Icon name="branch" size={12} /> {ws.branch}</span>
          {!project.allow_external_llm && <span className="chip"><Icon name="lock" size={12} /> Yalnızca kurum içi modeller</span>}
        </div>
        <h1>Ajana ne yaptırmak istiyorsunuz?</h1>
        <p className="muted">
          Ajan, <strong>{ws.name}</strong> workspace'inde (sunucuda izole bir kopya) çalışır. Uygulamayı kapatsanız bile devam eder;
          riskli adımlarda sizden onay ister.
        </p>
        <Composer
          autoFocus
          model={race ? undefined : model}
          models={race ? undefined : models}
          onModel={setModel}
          approvalMode={project.approval_mode}
          workspaceId={ws.id}
          disabled={busy}
          placeholder={race ? "Yarıştırılacak görevi anlatın… Her model kendi workspace'inde aynı görevi yapar." : "Görevi anlatın… (@ ile dosya ekleyin, Enter ile başlatın)"}
          onSend={start}
          extra={models.length > 1 && (
            <button className={`chip chip-btn ${race ? "on" : ""}`} title="Aynı görevi birden fazla modele paralel ver, sonuçları karşılaştır" onClick={() => setRace(!race)}>
              <Icon name="race" size={12} /> Yarıştır
            </button>
          )}
        />
        {race && (
          <div className="race-pick">
            <div className="muted tiny">Her seçili model için <strong>{ws.base_branch}</strong> branch'inden yeni bir workspace açılır; hepsi aynı anda çalışır.</div>
            <div className="race-models">
              {models.map((m) => (
                <label key={m.id} className={`race-model ${picked.includes(m.id) ? "on" : ""}`}>
                  <input type="checkbox" checked={picked.includes(m.id)}
                    onChange={(e) => setPicked((p) => (e.target.checked ? [...p, m.id] : p.filter((x) => x !== m.id)))} />
                  <Icon name={m.external ? "globe" : "lock"} size={12} /> {m.display_name}
                </label>
              ))}
            </div>
            {busy && <div className="muted tiny"><span className="spin sm" /> Workspace'ler hazırlanıyor…</div>}
          </div>
        )}
        {models.length === 0 && <div className="err">Bu proje için kullanılabilir model yok. Yöneticiye başvurun.</div>}
        {err && <div className="err">{err}</div>}
        <div className="suggest">
          {SUGGESTIONS.map((t) => (
            <button key={t} className="sugg" onClick={() => start(t)} disabled={!model || busy}>
              <Icon name="sparkle" size={13} /> {t}
            </button>
          ))}
        </div>
        <button className="link" onClick={() => s.setDialog({ kind: "newTask", projectId: project.id })}>
          <Icon name="list" size={12} /> Bir issue'dan başlat (GitHub, GitLab, Jira, Linear)
        </button>
        <p className="muted tiny">
          İpucu: Hangi modelin daha iyi iş çıkaracağından emin değilseniz <strong>Yarıştır</strong>'ı açın; sonuçları yan yana karşılaştırıp kazananı seçersiniz.
        </p>
      </div>
    </div>
  );
}
