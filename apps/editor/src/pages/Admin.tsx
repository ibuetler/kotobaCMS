import { useEffect, useId, useState, type FormEvent } from 'react';
import { Link, useSearchParams } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, api } from '../api';
import { Notice, errorText, formatDate } from '../ui';
import { AdminRequests } from './AdminRequests';
import { AdminPublishing } from './AdminPublishing';
import { AdminTemplates } from './AdminTemplates';
import { AdminAudit, AdminOverview, AdminSettings, AdminTokens, AdminUsers } from './AdminConsole';

interface QueueEvent {
  id: string;
  at: string;
  kind: string;
  context: string;
  matchedTerm: string | null;
  excerpt: string | null;
  categories: string[];
  reason: string | null;
  user: { id: string; username: string | null; status: string | null; offenses: number } | null;
  site: { id: string; name: string | null; status: string | null } | null;
  media: { id: string; status: string; name?: string } | null;
  resolvedAt: string | null;
  resolution: string | null;
}

interface BannedWord {
  id: string;
  term: string;
  match: 'word' | 'substring';
  category: string | null;
  active: boolean;
  builtin: boolean;
}

/** Categories of the list shipped with kotobaCMS, in display order. */
const BUILTIN_CATEGORIES = ['child-abuse', 'extremism', 'hate', 'scam'] as const;

function BuiltinCategory({
  category,
  words,
  change,
  setCategory,
}: {
  category: (typeof BUILTIN_CATEGORIES)[number];
  words: BannedWord[];
  change: (id: string, body: Record<string, unknown>) => Promise<void>;
  setCategory: (category: string, active: boolean) => Promise<void>;
}) {
  const on = words.filter((w) => w.active).length;
  const state = on === 0 ? 'off' : on === words.length ? 'on' : 'some';
  const toggleId = useId();
  return (
    <li className={`card word-category ${state}`}>
      <div className="word-category-head">
        <div>
          <h3>{t(`admin.builtin.${category}` as MessageKey)}</h3>
          <p className="muted small">{t(`admin.builtin.${category}.hint` as MessageKey)}</p>
        </div>
        <label className="switch" htmlFor={toggleId}>
          <input
            id={toggleId}
            type="checkbox"
            role="switch"
            checked={state !== 'off'}
            ref={(el) => {
              if (el) el.indeterminate = state === 'some';
            }}
            onChange={(e) => void setCategory(category, e.target.checked)}
          />
          <span>{t(state === 'off' ? 'admin.builtin.off' : 'admin.builtin.on')}</span>
        </label>
      </div>
      <details>
        <summary>
          {t('admin.builtin.count', { on: String(on), total: String(words.length) })}
        </summary>
        <ul className="word-chips">
          {words.map((w) => (
            <li key={w.id}>
              <label className={w.active ? 'on' : ''}>
                <input
                  type="checkbox"
                  checked={w.active}
                  onChange={(e) => void change(w.id, { active: e.target.checked })}
                />
                {w.term}
              </label>
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

const kindLabel = (kind: string) => {
  const key = `admin.kind.${kind}` as MessageKey;
  const text = t(key);
  return text === key ? kind : text;
};

function QueueItem({ e, onDone }: { e: QueueEvent; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function act(path: string, body: Record<string, unknown> = {}) {
    setBusy(true);
    setError(null);
    try {
      await api(path, body);
      onDone();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  const reviewable = e.media && (e.media.status === 'held' || e.media.status === 'pending');
  return (
    <li className="queue-item card">
      <div className="version-head">
        <strong>{kindLabel(e.kind)}</strong>
        <small className="muted">{formatDate(e.at)}</small>
        {e.categories.map((c) => (
          <span key={c} className="badge warn">
            {c}
          </span>
        ))}
      </div>
      <p className="muted">{t('admin.context', { context: e.context })}</p>
      {e.matchedTerm && <p>{t('admin.term', { term: e.matchedTerm })}</p>}
      {e.excerpt && <blockquote className="excerpt">{e.excerpt}</blockquote>}
      {e.reason && <p>{e.reason}</p>}
      {e.media && (
        <div className="queue-media">
          {e.media.status !== 'deleted' && e.media.status !== 'rejected' && (
            <img src={`/api/admin/media/${e.media.id}/preview`} alt={e.media.name ?? ''} />
          )}
          <small className="muted">{t('admin.mediaStatus', { status: e.media.status })}</small>
        </div>
      )}
      {e.user && (
        <p>
          {t('admin.user', { user: e.user.username ?? '—', n: e.user.offenses })}{' '}
          {e.user.status === 'suspended' && <span className="badge warn">suspended</span>}
        </p>
      )}
      {e.site && (
        <p>
          {t('admin.site', { site: e.site.name ?? '—' })}{' '}
          {e.site.status && <span className="badge">{e.site.status}</span>}{' '}
          <Link to={`/sites/${e.site.id}`}>→</Link>
        </p>
      )}
      {e.resolvedAt ? (
        <p className="muted">{t('admin.resolution', { resolution: e.resolution ?? '' })}</p>
      ) : (
        <div className="row wrap">
          {reviewable && (
            <>
              <button
                type="button"
                className="btn small primary"
                disabled={busy}
                onClick={() => void act(`/api/admin/media/${e.media!.id}/approve`)}
              >
                {t('admin.approve')}
              </button>
              <button
                type="button"
                className="btn small danger"
                disabled={busy}
                onClick={() => {
                  const reason = window.prompt(t('admin.rejectReason'), e.reason ?? '');
                  if (reason?.trim())
                    void act(`/api/admin/media/${e.media!.id}/reject`, { reason: reason.trim() });
                }}
              >
                {t('admin.reject')}
              </button>
            </>
          )}
          {e.user && e.user.status === 'active' && (
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t('admin.confirmSuspendUser', { user: e.user!.username ?? '' })))
                  void act(`/api/admin/users/${e.user!.id}/suspend`, { eventId: e.id });
              }}
            >
              {t('admin.suspendUser')}
            </button>
          )}
          {e.site && e.site.status !== 'suspended' && (
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() => {
                if (window.confirm(t('admin.confirmSuspendSite', { site: e.site!.name ?? '' })))
                  void act(`/api/admin/sites/${e.site!.id}/suspend`, { eventId: e.id });
              }}
            >
              {t('admin.suspendSite')}
            </button>
          )}
          {!reviewable && (
            <button
              type="button"
              className="btn small"
              disabled={busy}
              onClick={() => void act(`/api/admin/moderation/${e.id}/resolve`)}
            >
              {t('admin.dismiss')}
            </button>
          )}
        </div>
      )}
      {(e.user?.status === 'suspended' || e.site?.status === 'suspended') && (
        <div className="row wrap">
          {e.user?.status === 'suspended' && (
            <button
              type="button"
              className="btn link small"
              onClick={() => void act(`/api/admin/users/${e.user!.id}/unsuspend`)}
            >
              {t('admin.unsuspendUser')}
            </button>
          )}
          {e.site?.status === 'suspended' && (
            <button
              type="button"
              className="btn link small"
              onClick={() => void act(`/api/admin/sites/${e.site!.id}/unsuspend`)}
            >
              {t('admin.unsuspendSite')}
            </button>
          )}
        </div>
      )}
      {error && <Notice kind="error">{error}</Notice>}
    </li>
  );
}

function Queue() {
  const [state, setState] = useState<'open' | 'resolved'>('open');
  const [events, setEvents] = useState<QueueEvent[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let active = true;
    api<{ events: QueueEvent[] }>(`/api/admin/moderation?state=${state}`)
      .then((r) => active && setEvents(r.events))
      .catch((err: unknown) => active && setError(errorText(err)));
    return () => {
      active = false;
    };
  }, [state, version]);

  return (
    <section>
      <div className="segmented admin-filter" role="group" aria-label={t('admin.queue')}>
        {(['open', 'resolved'] as const).map((s) => (
          <button
            key={s}
            type="button"
            className={`btn small ${state === s ? 'on' : ''}`}
            aria-pressed={state === s}
            onClick={() => setState(s)}
          >
            {t(`admin.${s}`)}
          </button>
        ))}
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {events?.length === 0 && <p className="hint">{t('admin.queueEmpty')}</p>}
      <ul className="queue">
        {events?.map((e) => (
          <QueueItem key={e.id} e={e} onDone={() => setVersion((v) => v + 1)} />
        ))}
      </ul>
    </section>
  );
}

function Words() {
  const [words, setWords] = useState<BannedWord[] | null>(null);
  const [term, setTerm] = useState('');
  const [match, setMatch] = useState<'word' | 'substring'>('word');
  const [category, setCategory] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const reload = () => setVersion((v) => v + 1);

  useEffect(() => {
    let active = true;
    api<{ words: BannedWord[] }>('/api/admin/banned-words')
      .then((r) => active && setWords(r.words))
      .catch((err: unknown) => active && setError(errorText(err)));
    return () => {
      active = false;
    };
  }, [version]);

  async function add(e: FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api('/api/admin/banned-words', {
        term: term.trim(),
        match,
        ...(category.trim() ? { category: category.trim() } : {}),
      });
      setTerm('');
      setCategory('');
      reload();
    } catch (err) {
      setError(errorText(err));
    }
  }

  const change = (id: string, body: Record<string, unknown>, method = 'PATCH') =>
    api(`/api/admin/banned-words/${id}`, method === 'DELETE' ? undefined : body, method)
      .then(reload)
      .catch((err: unknown) => setError(errorText(err)));
  const setBuiltinCategory = (category: string, active: boolean) =>
    api('/api/admin/banned-words/category', { category, active })
      .then(reload)
      .catch((err: unknown) => setError(errorText(err)));

  const builtin = words?.filter((w) => w.builtin) ?? [];
  const own = words?.filter((w) => !w.builtin) ?? null;

  return (
    <section>
      <p className="hint">{t('admin.wordsHint')}</p>
      {error && <Notice kind="error">{error}</Notice>}
      <h2 className="words-heading">{t('admin.builtin.title')}</h2>
      <p className="muted">{t('admin.builtin.intro')}</p>
      {words && builtin.length === 0 && <p className="hint">{t('admin.builtin.missing')}</p>}
      {builtin.length > 0 && (
        <ul className="word-categories">
          {BUILTIN_CATEGORIES.map((c) => {
            const list = builtin.filter((w) => w.category === c);
            return list.length ? (
              <BuiltinCategory
                key={c}
                category={c}
                words={list}
                change={change}
                setCategory={setBuiltinCategory}
              />
            ) : null;
          })}
        </ul>
      )}

      <h2 className="words-heading">{t('admin.own.title')}</h2>
      <form className="word-form row wrap" onSubmit={add}>
        <label>
          {t('admin.wordTerm')}
          <input value={term} onChange={(e) => setTerm(e.target.value)} maxLength={100} required />
        </label>
        <label>
          {t('admin.wordMatch')}
          <select value={match} onChange={(e) => setMatch(e.target.value as 'word' | 'substring')}>
            <option value="word">{t('admin.wordMatch.word')}</option>
            <option value="substring">{t('admin.wordMatch.substring')}</option>
          </select>
        </label>
        <label>
          {t('admin.wordCategory')}
          <input value={category} onChange={(e) => setCategory(e.target.value)} maxLength={40} />
        </label>
        <button type="submit" className="btn primary" disabled={!term.trim()}>
          {t('admin.wordAdd')}
        </button>
      </form>
      {own?.length === 0 && <p className="hint">{t('admin.wordsEmpty')}</p>}
      {own && own.length > 0 && (
        <table className="words">
          <thead>
            <tr>
              <th>{t('admin.wordTerm')}</th>
              <th>{t('admin.wordMatch')}</th>
              <th>{t('admin.wordCategory')}</th>
              <th>{t('admin.wordActive')}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {own.map((w) => (
              <tr key={w.id}>
                <td>{w.term}</td>
                <td>
                  <select
                    value={w.match}
                    aria-label={`${t('admin.wordMatch')}: ${w.term}`}
                    onChange={(e) => void change(w.id, { match: e.target.value })}
                  >
                    <option value="word">{t('admin.wordMatch.word')}</option>
                    <option value="substring">{t('admin.wordMatch.substring')}</option>
                  </select>
                </td>
                <td>{w.category ?? ''}</td>
                <td>
                  <input
                    type="checkbox"
                    checked={w.active}
                    aria-label={`${t('admin.wordActive')}: ${w.term}`}
                    onChange={(e) => void change(w.id, { active: e.target.checked })}
                  />
                </td>
                <td>
                  <button
                    type="button"
                    className="btn link small"
                    onClick={() => void change(w.id, {}, 'DELETE')}
                  >
                    {t('admin.wordDelete', { term: w.term })}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

const TABS = [
  'overview',
  'queue',
  'publishing',
  'requests',
  'tokens',
  'users',
  'templates',
  'words',
  'audit',
  'settings',
] as const;
type Tab = (typeof TABS)[number];

/** Superadmin console: moderation, publishing, banned words (REQUIREMENT.md ADM-4/5, MOD-5). */
export function Admin() {
  // The tab lives in the URL, so the header's Admin menu can switch it.
  const [params, setParams] = useSearchParams();
  const tab: Tab = TABS.find((k) => k === params.get('tab')) ?? 'overview';
  const setTab = (k: Tab) => setParams({ tab: k });
  const [blocked, setBlocked] = useState<string | null>(null);

  // One probe so a missing second factor shows a clear message instead of errors.
  useEffect(() => {
    api('/api/admin/banned-words').catch((err: unknown) => {
      if (err instanceof ApiError && err.status === 403) setBlocked(err.text);
    });
  }, []);

  return (
    <main className="page wide">
      <h1>{t('admin.title')}</h1>
      {blocked ? (
        <Notice kind="error">
          {blocked} <Link to="/account">{t('nav.account')}</Link>
        </Notice>
      ) : (
        <>
          <div className="segmented admin-tabs" role="tablist">
            {TABS.map((k) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={tab === k}
                className={`btn small ${tab === k ? 'on' : ''}`}
                onClick={() => setTab(k)}
              >
                {t(`admin.${k}`)}
              </button>
            ))}
          </div>
          {tab === 'overview' ? (
            <AdminOverview />
          ) : tab === 'tokens' ? (
            <AdminTokens />
          ) : tab === 'users' ? (
            <AdminUsers />
          ) : tab === 'templates' ? (
            <AdminTemplates />
          ) : tab === 'audit' ? (
            <AdminAudit />
          ) : tab === 'settings' ? (
            <AdminSettings />
          ) : tab === 'queue' ? (
            <Queue />
          ) : tab === 'publishing' ? (
            <AdminPublishing />
          ) : tab === 'requests' ? (
            <AdminRequests />
          ) : (
            <Words />
          )}
        </>
      )}
    </main>
  );
}
