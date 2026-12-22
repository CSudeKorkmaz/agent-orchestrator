import { useState } from "react";
import { auth } from "../api/client";
import type { User } from "../api/protocol";

export default function Login({ onLogin, initialError }: { onLogin: (server: string, u: User) => void; initialError: string | null }) {
  const [server, setServer] = useState(localStorage.getItem("ade.server") ?? "http://127.0.0.1:8787");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initialError);
  const [help, setHelp] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const u = await auth.login(server, key);
      localStorage.setItem("ade.server", server);
      setKey("");
      onLogin(server.replace(/\/+$/, ""), u);
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login-page">
      <form className="login-card" onSubmit={submit}>
        <div className="login-logo"><span className="logo big">◆</span></div>
        <h1>Sign in to ADE</h1>
        <p className="muted">Your organization's agent development environment</p>
        <label>
          Server address
          <input value={server} onChange={(e) => setServer(e.target.value)} placeholder="https://ade.company.local" required />
        </label>
        <label>
          API key
          <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="ade_k_…" required autoFocus />
        </label>
        {error && <div className="err">{error}</div>}
        <button className="btn primary full lg" disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        <button type="button" className="link center-text" onClick={() => setHelp(!help)}>Where do I get these?</button>
        {help && (
          <div className="help muted">
            Your ADE administrator gives you the server address and your personal API key. An administrator can generate a key for you from
          <strong> Administration → Users</strong> in the app.
          {" "}The key is kept in this computer's secure keychain; next time you are signed in automatically.
          </div>
        )}
      </form>
    </div>
  );
}
