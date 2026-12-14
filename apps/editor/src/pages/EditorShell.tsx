/**
 * Editor (REQUIREMENT.md §4.4): preview on the left, AI chat on the right.
 * Placeholder until M2/M3.
 */
export function EditorShell() {
  return (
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
          <button type="submit" className="btn primary" disabled>
            Send
          </button>
        </form>
      </aside>
    </main>
  );
}
