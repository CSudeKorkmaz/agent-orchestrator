import { useEffect, useState } from "react";
import { api, auth } from "./api/client";
import Onboarding from "./components/Onboarding";
import { getSettings } from "./state/settings";
import type { User } from "./api/protocol";
import Login from "./components/Login";
import Shell from "./components/Shell";
import { StoreProvider } from "./state/store";

export default function App() {
  const [session, setSession] = useState<{ server: string; user: User; local: boolean } | null>(null);
  const [onboarded, setOnboarded] = useState(getSettings().onboarded);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    auth
      .restore()
      .then(async (r) => {
        if (!r) return;
        const info = await api.info().catch(() => ({ local: false }));
        setSession({ server: r[0], user: r[1], local: info.local });
      })
      .catch((e) => setBootError(String(e)))
      .finally(() => setBooting(false));
  }, []);

  if (booting) return <div className="boot"><span className="logo big">◆</span></div>;
  if (!session) return <Login initialError={bootError} onLogin={(server, user) => setSession({ server, user, local: false })} />;
  if (session.local && !onboarded) return <Onboarding onDone={() => setOnboarded(true)} />;

  return (
    <StoreProvider key={session.user.id} user={session.user} server={session.server} local={session.local}>
      <Shell onLogout={async () => { await auth.logout(); setSession(null); }} />
    </StoreProvider>
  );
}
