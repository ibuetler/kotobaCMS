import { useEffect, useState } from 'react';

type Health = { status: string; milestone: string } | null;

/**
 * Editor shell (REQUIREMENT.md §4.4): preview on the left, AI chat on the right.
 * M0 is a placeholder; login arrives in M1, the working editor in M2/M3.
 */
export function App() {
  const [health, setHealth] = useState<Health>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    fetch('/api/health')
      .then((r) => (r.ok ? (r.json() as Promise<Health>) : Promise.reject(new Error())))
      .then(setHealth)
      .catch(() => setError(true));
  }, []);

  return (
    <div className="shell">
      <header className="bar">
        <span className="brand">
          kotoba<span>CMS</span>
        </span>
        <span className="status" role="status">
          {error ? 'API unreachable' : health ? `API ${health.status} · ${health.milestone}` : '…'}
        </span>
      </header>
      <main className="split">
        <section className="preview" aria-label="Site preview">
          <p>Your site preview will appear here.</p>
        </section>
        <aside className="chat" aria-label="AI chat">
          <div className="messages">
            <p className="hint">The AI prompt panel arrives in milestone M3.</p>
          </div>
          <form className="prompt" onSubmit={(e) => e.preventDefault()}>
            <textarea placeholder="Describe a change to your site…" disabled rows={3} />
            <button type="submit" disabled>
              Send
            </button>
          </form>
        </aside>
      </main>
    </div>
  );
}
