import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { Link } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import {
  ApiError,
  api,
  type Activity,
  type ChatMessage,
  type ChatState,
  type TokenStatus,
} from '../api';
import { useSession } from '../session';
import { Notice, errorText } from '../ui';
import type { Subscribe } from './events';
import { imageFiles, MAX_ATTACHMENTS, type Attachments } from './attachments';

const RUN_POLL_MS = 10_000;

export function activityText(a: Activity): string {
  const key = `editor.tool.${a.tool}` as MessageKey;
  let text: string;
  try {
    text = t(key, { path: a.path ?? '', to: a.to ?? '' });
  } catch {
    text = a.tool;
  }
  if (text === key) text = a.tool;
  return a.ok ? text : t('editor.tool.failed', { tool: text, error: a.error ?? '' });
}

function ActivityList({ items }: { items: Activity[] }) {
  return (
    <ul className="activity">
      {items.map((a, i) => (
        <li key={i} className={a.ok ? '' : 'failed'}>
          {activityText(a)}
        </li>
      ))}
    </ul>
  );
}

/** What the request form starts with when opened from a declined AI reply. */
export interface RequestPrefill {
  title: string;
  body: string;
}

function prefillFor(m: ChatMessage, asked: ChatMessage | undefined): RequestPrefill | null {
  const s = m.meta?.featureSuggestion;
  if (!s) return null;
  const parts = [
    s.details,
    asked ? `${t('requests.prefill.asked')}\n${asked.content}` : null,
    `${t('requests.prefill.answer')}\n${m.content}`,
  ].filter(Boolean);
  return { title: s.title, body: parts.join('\n\n').slice(0, 4000) };
}

function Message({
  m,
  meId,
  siteId,
  asked,
}: {
  m: ChatMessage;
  meId: string;
  siteId: string;
  /** The member's prompt this reply answers. */
  asked?: ChatMessage;
}) {
  if (m.role === 'user') {
    const who = m.author?.id === meId ? t('editor.you') : (m.author?.username ?? '—');
    return (
      <li className="msg user">
        <span className="who">{who}</span>
        <p>{m.content}</p>
        {m.meta?.attachments?.length ? (
          <p className="changed">
            {t('editor.attached', { names: m.meta.attachments.map((a) => a.name).join(', ') })}
          </p>
        ) : null}
      </li>
    );
  }
  const meta = m.meta ?? {};
  const changed = meta.changed ?? [];
  return (
    <li className={`msg assistant ${meta.status && meta.status !== 'completed' ? 'not-done' : ''}`}>
      <span className="who">
        {t('editor.ai')}
        {meta.status === 'cancelled' && (
          <span className="badge">{t('editor.outcome.cancelled')}</span>
        )}
        {meta.status === 'failed' && (
          <span className="badge warn">{t('editor.outcome.failed')}</span>
        )}
      </span>
      <p>{m.content}</p>
      {changed.length > 0 && (
        <p className="changed">
          {t('editor.changed', { files: changed.map((f) => f.path).join(', ') })}
        </p>
      )}
      {(() => {
        const prefill = prefillFor(m, asked);
        return prefill ? (
          <div className="request-cta">
            <p>{t('editor.requestCta')}</p>
            <Link
              className="btn primary small"
              to={`/requests?site=${encodeURIComponent(siteId)}`}
              state={{ prefill }}
            >
              {t('editor.requestThis')}
            </Link>
          </div>
        ) : null;
      })()}
      {meta.activities && meta.activities.length > 0 && (
        <details>
          <summary>{t('editor.activity', { n: meta.activities.length })}</summary>
          <ActivityList items={meta.activities} />
        </details>
      )}
    </li>
  );
}

/** This month's AI tokens under the composer (TOK-6). */
function TokenMeter({ tokens }: { tokens: TokenStatus }) {
  const n = (v: number) => v.toLocaleString();
  if (tokens.free)
    return (
      <p className="token-meter">
        <span>{t('editor.tokens.label')}</span> <small>{t('editor.tokens.free')}</small>
      </p>
    );
  const share = tokens.allowance > 0 ? Math.min(1, tokens.used / tokens.allowance) : 1;
  return (
    <div className="token-meter">
      <label htmlFor="token-meter">{t('editor.tokens.label')}</label>
      <meter id="token-meter" min={0} max={1} low={0.8} high={0.99} optimum={0} value={share} />
      <small>
        {t('editor.tokens.used', { used: n(tokens.used), allowance: n(tokens.allowance) })}
        {tokens.credits > 0 && ` · ${t('editor.tokens.credits', { credits: n(tokens.credits) })}`}
      </small>
    </div>
  );
}

/** AI chat (ED-4, ED-6, ED-10): shared per site, streamed, with quick actions and stop. */
export function ChatPanel({
  siteId,
  subscribe,
  attachments,
  uploads = true,
}: {
  siteId: string;
  subscribe: Subscribe;
  attachments: Attachments;
  /** Off in template drafts: templates cannot use uploaded images. */
  uploads?: boolean;
}) {
  const { user } = useSession();
  const [state, setState] = useState<ChatState | null>(null);
  const [live, setLive] = useState<{ runId: string; text: string; activities: Activity[] } | null>(
    null,
  );
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  /** A prompt sent while its images are still being checked; it goes out once they are. */
  const [queued, setQueued] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const [dropOver, setDropOver] = useState(false);

  useEffect(() => {
    let active = true;
    const load = () =>
      api<ChatState>(`/api/sites/${encodeURIComponent(siteId)}/chat`)
        .then((s) => active && setState(s))
        .catch((err: unknown) => active && setError(errorText(err)));
    const loadTokens = () =>
      api<TokenStatus>(`/api/sites/${encodeURIComponent(siteId)}/tokens`)
        .then((tokens) => active && setState((s) => s && { ...s, tokens }))
        .catch(() => {
          // shown again with the next chat load
        });
    void load();
    const unsubscribe = subscribe((event) => {
      switch (event.type) {
        case 'ready':
          // (Re)connected: catch up on anything missed while offline.
          void load();
          if (!event.running) setLive(null);
          break;
        case 'run.started':
          setState((s) => s && { ...s, running: event.run });
          setLive({ runId: event.run.runId, text: '', activities: [] });
          break;
        case 'run.text':
          setLive((l) => (l && l.runId === event.runId ? { ...l, text: l.text + event.delta } : l));
          break;
        case 'run.activity':
          setLive((l) =>
            l && l.runId === event.runId
              ? { ...l, activities: [...l.activities, event.activity] }
              : l,
          );
          break;
        case 'chat.message':
          setState(
            (s) =>
              s && {
                ...s,
                messages: s.messages.some((m) => m.id === event.message.id)
                  ? s.messages
                  : [...s.messages, event.message],
              },
          );
          break;
        case 'run.finished':
          setState((s) => s && { ...s, running: null });
          setLive(null);
          void loadTokens();
          break;
      }
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [siteId, subscribe]);

  // Fallback when live events do not get through (proxies that buffer streams):
  // while a run is going, reload the chat now and then.
  const runningId = state?.running?.runId ?? null;
  useEffect(() => {
    if (!runningId) return;
    const timer = setInterval(() => {
      api<ChatState>(`/api/sites/${encodeURIComponent(siteId)}/chat`)
        .then((s) => setState(s))
        .catch(() => {
          // try again on the next tick
        });
    }, RUN_POLL_MS);
    return () => clearInterval(timer);
  }, [runningId, siteId]);

  // Send a queued prompt once its images are checked, or explain why not.
  const { waiting, blocked, readyIds } = attachments;
  const readyKey = readyIds.join(',');
  useEffect(() => {
    if (queued === null || waiting || state?.running || sending) return;
    const timer = setTimeout(() => {
      setQueued(null);
      if (blocked) setError(t('editor.attachBlocked'));
      else void run({ prompt: queued, ...(readyKey ? { media: readyKey.split(',') } : {}) });
    });
    return () => clearTimeout(timer);
    // run is recreated each render; the values it uses are listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queued, waiting, blocked, readyKey, state?.running, sending]);

  // Keep the newest message in view.
  const count =
    (state?.messages.length ?? 0) + (live?.text.length ?? 0) + (live?.activities.length ?? 0);
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [count]);

  if (!user) return null;
  if (!state) {
    return (
      <div className="messages">
        {error ? (
          <Notice kind="error">{error}</Notice>
        ) : (
          <p className="hint">{t('common.loading')}</p>
        )}
      </div>
    );
  }

  const running = state.running;
  const mine = running?.user?.id === user.id;
  const busy = !!running || sending;
  const tokens = state.tokens;
  const aiOpen = state.aiConfigured && !tokens.blocked && !tokens.paused;

  async function run(body: { prompt: string; media?: string[] } | { quickAction: string }) {
    setSending(true);
    setError(null);
    try {
      await api(`/api/sites/${encodeURIComponent(siteId)}/runs`, body);
      if ('prompt' in body) {
        setInput('');
        attachments.clear();
      }
      // Pick up the run without waiting for live events; while it runs, the
      // chat is polled as well (see RUN_POLL_MS).
      void api<ChatState>(`/api/sites/${encodeURIComponent(siteId)}/chat`)
        .then((s) => setState(s))
        .catch(() => {
          // live events or the next poll catch up
        });
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'tokens_exhausted' || err.code === 'ai_paused'))
        // the notice above the composer explains it
        void api<ChatState>(`/api/sites/${encodeURIComponent(siteId)}/chat`).then(
          (s) => setState(s),
          () => setError(errorText(err)),
        );
      else
        setError(
          err instanceof ApiError && err.code === 'site_busy' && typeof err.data.by === 'string'
            ? t('editor.busyOther', { user: err.data.by })
            : errorText(err),
        );
    } finally {
      setSending(false);
    }
  }

  function submit(e: FormEvent) {
    e.preventDefault();
    const prompt = input.trim();
    if (!prompt || busy || queued !== null) return;
    setError(null);
    if (attachments.waiting) setQueued(prompt);
    else if (attachments.blocked) setError(t('editor.attachBlocked'));
    else
      void run({
        prompt,
        ...(attachments.readyIds.length ? { media: attachments.readyIds } : {}),
      });
  }

  function onKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) submit(e);
  }

  function onPaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const files = imageFiles(e.clipboardData);
    if (!uploads || !files.length) return;
    e.preventDefault();
    attachments.addFiles(files);
  }

  function onDrop(e: DragEvent) {
    e.preventDefault();
    setDropOver(false);
    if (uploads) attachments.addFiles(imageFiles(e.dataTransfer));
  }

  function stop() {
    if (!running) return;
    void api(`/api/sites/${encodeURIComponent(siteId)}/runs/${running.runId}/cancel`, {}).catch(
      (err: unknown) => setError(errorText(err)),
    );
  }

  return (
    <>
      <ol className="messages chat-list" ref={list} aria-live="polite">
        {state.messages.length === 0 && !live && (
          <li className="hint">{state.aiConfigured ? t('editor.chatEmpty') : null}</li>
        )}
        {state.messages.map((m, i) => (
          <Message
            key={m.id}
            m={m}
            meId={user.id}
            siteId={siteId}
            asked={
              m.role === 'assistant'
                ? state.messages.slice(0, i).findLast((p) => p.role === 'user')
                : undefined
            }
          />
        ))}
        {live && state.running && (
          <li className="msg assistant live" aria-busy="true">
            <span className="who">
              {t('editor.ai')} <span className="spinner" aria-hidden="true" /> {t('editor.working')}
            </span>
            {live.text && <p>{live.text}</p>}
            {live.activities.length > 0 && <ActivityList items={live.activities} />}
          </li>
        )}
      </ol>
      <div
        className={`composer ${dropOver ? 'drop-over' : ''}`}
        onDragOver={(e) => {
          if (!aiOpen) return;
          e.preventDefault();
          setDropOver(true);
        }}
        onDragLeave={() => setDropOver(false)}
        onDrop={onDrop}
      >
        {!state.aiConfigured && <Notice>{t('editor.aiOff')}</Notice>}
        {running && !mine && (
          <Notice>{t('editor.busyOther', { user: running.user?.username ?? '—' })}</Notice>
        )}
        {state.aiConfigured && tokens.paused && <Notice>{t('editor.tokens.paused')}</Notice>}
        {state.aiConfigured && !tokens.paused && tokens.blocked && (
          <Notice kind="error">
            {t('editor.tokens.blocked')} {tokens.contact}
          </Notice>
        )}
        {error && <Notice kind="error">{error}</Notice>}
        {state.aiConfigured && <TokenMeter tokens={tokens} />}
        {aiOpen && (
          <div className="quick-actions" role="group" aria-label={t('editor.quickActions')}>
            {state.quickActions.map((q) => (
              <span key={q.id} className="tip-wrap">
                <button
                  type="button"
                  className="btn small"
                  disabled={busy}
                  aria-describedby={q.description ? `qa-tip-${q.id}` : undefined}
                  onClick={() => void run({ quickAction: q.id })}
                >
                  {q.title}
                </button>
                {q.description && (
                  <span role="tooltip" id={`qa-tip-${q.id}`} className="tip">
                    <strong>{q.title}</strong> {q.description}
                  </span>
                )}
              </span>
            ))}
          </div>
        )}
        {attachments.items.length > 0 && (
          <ul className="attachments" aria-label={t('editor.attach')}>
            {attachments.items.map((a) => (
              <li key={a.key} className={`chip status-${a.status}`}>
                {(a.status === 'uploading' || a.status === 'pending') && (
                  <span className="spinner" aria-hidden="true" />
                )}
                <span title={a.error ?? undefined}>{a.name}</span>
                {a.status !== 'approved' && a.status !== 'uploading' && a.status !== 'pending' && (
                  <small className="error">{a.error ?? t('editor.media.status.failed')}</small>
                )}
                <button
                  type="button"
                  className="btn link small"
                  aria-label={t('editor.attachRemove', { name: a.name })}
                  onClick={() => attachments.remove(a.key)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}
        {attachments.waiting && (
          <p className="hint">
            {t(queued !== null ? 'editor.attachQueued' : 'editor.attachWaiting')}
          </p>
        )}
        <form className="prompt" onSubmit={submit}>
          <label className="visually-hidden" htmlFor="prompt-input">
            {t('editor.promptPlaceholder')}
          </label>
          <textarea
            id="prompt-input"
            placeholder={t('editor.promptPlaceholder')}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            disabled={!aiOpen}
            maxLength={8000}
            rows={3}
            aria-describedby="prompt-hint"
          />
          <div className="row prompt-actions">
            <small id="prompt-hint" className="hint">
              {t('editor.promptHint')} {uploads && t('editor.attachHint')}
              <span className="chat-request-links">
                <Link
                  className="chat-request-link"
                  to={`/requests?site=${encodeURIComponent(siteId)}`}
                >
                  {t('editor.requestFeature')}
                </Link>
                <Link className="chat-request-link" to="/requests#mine">
                  {t('editor.myRequests')}
                </Link>
              </span>
            </small>
            {uploads && (
              <>
                <button
                  type="button"
                  className="btn small"
                  disabled={!aiOpen || attachments.items.length >= MAX_ATTACHMENTS}
                  onClick={() => fileInput.current?.click()}
                >
                  {t('editor.attach')}
                </button>
                <input
                  ref={fileInput}
                  type="file"
                  accept="image/*,.heic,.heif,.svg"
                  multiple
                  hidden
                  onChange={(e) => {
                    attachments.addFiles(Array.from(e.target.files ?? []));
                    e.target.value = '';
                  }}
                />
              </>
            )}
            {running && mine ? (
              <button type="button" className="btn danger" onClick={stop}>
                {t('editor.stop')}
              </button>
            ) : (
              <button
                type="submit"
                className="btn primary"
                disabled={!aiOpen || busy || !input.trim() || queued !== null}
                aria-busy={sending || queued !== null || undefined}
              >
                {t('editor.send')}
              </button>
            )}
          </div>
        </form>
      </div>
    </>
  );
}
