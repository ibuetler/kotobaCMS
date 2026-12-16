import { useEffect, useId, useState, type FormEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { api, postForm, type FeatureRequest, type SiteDetail } from '../api';
import type { RequestPrefill } from '../editor/ChatPanel';
import { Button, Field, Notice, errorText, formatDate } from '../ui';
import { RequestSentDialog, useRequestSent, type RequestSentState } from '../requestSent';
import { RequestImageList, RequestImagePicker, useRequestImages } from '../requestImages';

export function RequestStatus({ status }: { status: FeatureRequest['status'] }) {
  return (
    <span className={`badge request-${status}`}>
      {t(`requests.status.${status}` as MessageKey)}
    </span>
  );
}

/** Members raise feature requests and follow the answers (`/requests?site=<id>` from the editor). */
export function Requests() {
  const [params] = useSearchParams();
  const siteId = params.get('site');
  const [site, setSite] = useState<string | null>(null);
  // Opened with "Request this feature" under an AI reply: start from the chat.
  const location = useLocation();
  const navigate = useNavigate();
  const prefill = (location.state as { prefill?: RequestPrefill } | null)?.prefill;
  const [justSent, dismissSent] = useRequestSent();
  const [title, setTitle] = useState(prefill?.title ?? '');
  const [body, setBody] = useState(prefill?.body ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mine, setMine] = useState<FeatureRequest[] | null>(null);
  const bodyId = useId();
  const pictures = useRequestImages();

  const load = () =>
    api<{ requests: FeatureRequest[] }>('/api/requests')
      .then((d) => setMine(d.requests))
      .catch((err: unknown) => setError(errorText(err)));

  useEffect(() => {
    void load();
  }, []);

  // `/requests#mine` (from the menus and the pop-up) jumps to the list once it is there.
  useEffect(() => {
    if (location.hash === '#mine' && mine) document.getElementById('mine')?.scrollIntoView();
  }, [location.hash, mine]);

  useEffect(() => {
    if (!siteId) return;
    api<{ site: SiteDetail }>(`/api/sites/${encodeURIComponent(siteId)}`)
      .then((d) => setSite(d.site.name))
      .catch(() => setSite(null));
  }, [siteId]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const fields = { title, body, ...(siteId && site ? { siteId } : {}) };
      if (pictures.images.length) {
        // With pictures: one multipart request, the fields first.
        const form = new FormData();
        for (const [k, v] of Object.entries(fields)) form.append(k, v);
        pictures.images.forEach((img, i) =>
          form.append('image', img.blob, `image-${i + 1}.${img.blob.type.split('/')[1]}`),
        );
        await postForm('/api/requests', form);
      } else {
        await api('/api/requests', fields);
      }
      pictures.clear();
      const state: RequestSentState = { requestSent: title.trim() };
      // From the editor: straight back to it; the pop-up shows there.
      if (siteId && site) {
        void navigate(`/sites/${encodeURIComponent(siteId)}`, { state });
        return;
      }
      setTitle('');
      setBody('');
      void navigate(
        { pathname: location.pathname, search: location.search },
        { replace: true, state },
      );
      await load();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="page">
      <h1>{t('requests.title')}</h1>
      <p className="muted">{t('requests.intro')}</p>

      <section className="card request-form">
        <h2>{t('requests.newTitle')}</h2>
        {prefill && <Notice kind="info">{t('requests.prefilled')}</Notice>}
        {error && <Notice kind="error">{error}</Notice>}
        <form onSubmit={(e) => void submit(e)}>
          <Field
            label={t('requests.field.title')}
            hint={t('requests.field.titleHint')}
            value={title}
            onChange={setTitle}
            minLength={3}
            maxLength={120}
          />
          <div className="field">
            <label htmlFor={bodyId}>{t('requests.field.body')}</label>
            <textarea
              id={bodyId}
              rows={6}
              required
              minLength={10}
              maxLength={4000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
              onPaste={pictures.onPaste}
              aria-describedby={`${bodyId}-hint`}
            />
            <small id={`${bodyId}-hint`} className="hint">
              {t('requests.field.bodyHint')}
            </small>
          </div>
          <RequestImagePicker state={pictures} />
          {site && <p className="muted small">{t('requests.field.site', { site })}</p>}
          <Button type="submit" variant="primary" busy={busy}>
            {t('requests.submit')}
          </Button>
        </form>
      </section>

      {justSent && (
        <RequestSentDialog title={justSent} closeLabel={t('common.close')} onClose={dismissSent} />
      )}

      <h2 id="mine">{t('requests.mine')}</h2>
      {!mine && !error && <p className="muted">{t('common.loading')}</p>}
      {mine && mine.length === 0 && <p className="muted">{t('requests.none')}</p>}
      {mine && mine.length > 0 && (
        <ul className="request-list">
          {mine.map((r) => (
            <li key={r.id} className="card">
              <div className="request-head">
                <strong>{r.title}</strong>
                <RequestStatus status={r.status} />
              </div>
              <p className="muted small">
                {t('requests.sentOn', { date: formatDate(r.createdAt) })}
                {r.siteName && <> · {t('requests.fromSite', { site: r.siteName })}</>}
              </p>
              <p className="request-body">{r.body}</p>
              <RequestImageList images={r.images} title={r.title} />
              {r.reply && (
                <div className="request-reply">
                  <small>{t('requests.reply')}</small>
                  <p>{r.reply}</p>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}
