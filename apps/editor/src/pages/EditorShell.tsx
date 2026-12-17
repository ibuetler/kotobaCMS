import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import { Link, useParams } from 'react-router';
import { t, type MessageKey } from '@kotoba/shared';
import { ApiError, api, type SiteDetail } from '../api';
import { Notice, errorText } from '../ui';
import { normalizePath, previewSrc } from '../siteUtils';
import { useSiteEvents } from '../editor/events';
import { ChatPanel } from '../editor/ChatPanel';
import { RequestSentDialog, useRequestSent } from '../requestSent';
import { HistoryPanel } from '../editor/HistoryPanel';
import { MediaPanel } from '../editor/MediaPanel';
import { useAttachments } from '../editor/attachments';
import { PublishPanel, publishLabel, usePublishing } from '../editor/PublishPanel';
import { TemplatePanel } from '../editor/TemplatePanel';
import { DomainPanel } from '../editor/DomainPanel';
import { BackupSite } from '../editor/BackupSite';
import { DeleteSite } from '../editor/DeleteSite';
import { DesignPanel } from '../editor/DesignPanel';
import { VisitorsPanel } from '../editor/VisitorsPanel';
import { InboxPanel, useInboxUnread } from '../editor/InboxPanel';
import { MembersPanel } from '../editor/MembersPanel';
import { LanguagesPanel } from '../editor/LanguagesPanel';

const VIEWPORTS = { desktop: null, tablet: 768, mobile: 390 } as const;
type Viewport = keyof typeof VIEWPORTS;

const CHAT_WIDTH_KEY = 'kotoba.chatWidth';
const CHAT_MIN = 280;
const CHAT_MAX = 720;
/** Renew the preview URL this long before its token expires. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const clampWidth = (w: number) => Math.round(Math.min(CHAT_MAX, Math.max(CHAT_MIN, w)));

function initialChatWidth(): number {
  const stored = Number(localStorage.getItem(CHAT_WIDTH_KEY));
  return Number.isFinite(stored) && stored > 0 ? clampWidth(stored) : 400;
}

/**
 * Editor (REQUIREMENT.md §4.4, ED-1/ED-2): sandboxed draft preview on the left,
 * the AI chat or version history on the right (ED-4, ED-7). The preview reloads
 * itself after every change and keeps its scroll position (ED-3).
 */
export function EditorShell() {
  const [requestSent, dismissRequestSent] = useRequestSent();
  const { siteId = '' } = useParams();
  const [site, setSite] = useState<SiteDetail | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ base: string; expiresAt: number } | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // `src` changes only on explicit navigation; `path` follows clicks inside the iframe.
  const [src, setSrc] = useState<string | null>(null);
  const [path, setPath] = useState('/');
  const [pathInput, setPathInput] = useState('/');
  const [reloadKey, setReloadKey] = useState(0);
  const [viewport, setViewport] = useState<Viewport>('desktop');
  const [chatWidth, setChatWidth] = useState(initialChatWidth);
  const [dragging, setDragging] = useState(false);
  type Panel =
    | 'chat'
    | 'media'
    | 'history'
    | 'design'
    | 'languages'
    | 'inbox'
    | 'visitors'
    | 'members'
    | 'publish'
    | 'domain'
    | 'backup'
    | 'template';
  // Emails link here with ?panel=inbox (new messages), ?panel=backup (backups) or
  // ?panel=domain (custom domains).
  const [panel, setPanel] = useState<Panel>(() => {
    const wanted = new URLSearchParams(window.location.search).get('panel');
    return wanted === 'inbox' || wanted === 'publish' || wanted === 'backup' || wanted === 'domain'
      ? wanted
      : 'chat';
  });
  const frame = useRef<HTMLIFrameElement>(null);
  const pathRef = useRef('/');
  // Last scroll offset the preview reported, and the one to restore after a reload.
  const scrollRef = useRef(0);
  const restoreScroll = useRef<number | null>(null);
  const previewRef = useRef<{ base: string } | null>(null);
  const { subscribe, connected } = useSiteEvents(siteId);
  const attachments = useAttachments(siteId, subscribe);
  const publishing = usePublishing(siteId, subscribe);
  const unread = useInboxUnread(siteId, subscribe, !site?.template);

  useEffect(() => {
    let active = true;
    api<{ site: SiteDetail }>(`/api/sites/${encodeURIComponent(siteId)}`)
      .then(({ site }) => active && setSite(site))
      .catch((err: unknown) => {
        if (!active) return;
        setLoadError(
          err instanceof ApiError && err.status === 404 ? t('editor.notFound') : errorText(err),
        );
      });
    return () => {
      active = false;
    };
  }, [siteId]);

  // Settings changed elsewhere (another editor, a language change): reload the site.
  useEffect(
    () =>
      subscribe((event) => {
        if (event.type !== 'site.changed') return;
        api<{ site: SiteDetail }>(`/api/sites/${encodeURIComponent(siteId)}`)
          .then(({ site }) => setSite(site))
          .catch(() => {});
      }),
    [subscribe, siteId],
  );

  const fetchPreview = useCallback(
    () =>
      api<{ url: string; expiresAt: string }>(
        `/api/sites/${encodeURIComponent(siteId)}/preview-token`,
        {},
      ).then(({ url, expiresAt }) => ({ base: url, expiresAt: new Date(expiresAt).getTime() })),
    [siteId],
  );

  // First preview URL once the site is known (later site updates keep the preview).
  const loaded = site !== null;
  useEffect(() => {
    if (!loaded) return;
    let active = true;
    fetchPreview()
      .then((p) => {
        if (!active) return;
        setPreview(p);
        setSrc(previewSrc(p.base, pathRef.current));
      })
      .catch((err: unknown) => active && setPreviewError(errorText(err)));
    return () => {
      active = false;
    };
  }, [loaded, fetchPreview]);

  // Renew the signed URL before it expires, staying on the current page.
  useEffect(() => {
    if (!preview) return;
    const delay = Math.max(10_000, preview.expiresAt - Date.now() - REFRESH_MARGIN_MS);
    const timer = setTimeout(() => {
      fetchPreview()
        .then((p) => {
          setPreview(p);
          setSrc(previewSrc(p.base, pathRef.current));
        })
        .catch((err: unknown) => setPreviewError(errorText(err)));
    }, delay);
    return () => clearTimeout(timer);
  }, [preview, fetchPreview]);

  // Location reports from the preview. Its origin is opaque ("null"), so trust is
  // established by the message source being our own iframe.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (!frame.current || event.source !== frame.current.contentWindow) return;
      const data = event.data as { type?: unknown; path?: unknown; y?: unknown };
      if (data?.type === 'kotoba:preview-scroll' && typeof data.y === 'number') {
        scrollRef.current = Math.max(0, data.y);
        return;
      }
      if (data?.type !== 'kotoba:preview-location' || typeof data.path !== 'string') return;
      const y = restoreScroll.current;
      if (y !== null) {
        restoreScroll.current = null;
        // The preview's origin is opaque, so '*' is the only usable target; the
        // message carries nothing but a number.
        frame.current.contentWindow?.postMessage({ type: 'kotoba:scroll-to', y }, '*');
      }
      const p = normalizePath(data.path.slice(0, 500));
      pathRef.current = p;
      setPath(p);
      setPathInput(p);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  useEffect(() => {
    previewRef.current = preview;
  }, [preview]);

  // Live refresh (ED-3): reload the current page after the AI or a history action
  // changed the files, then scroll back to where the user was.
  useEffect(
    () =>
      subscribe((event) => {
        const changed =
          (event.type === 'run.finished' && event.commit) || event.type === 'history.changed';
        const current = previewRef.current;
        if (!changed || !current) return;
        restoreScroll.current = scrollRef.current;
        setSrc(previewSrc(current.base, pathRef.current));
        setReloadKey((k) => k + 1);
      }),
    [subscribe],
  );

  function navigateTo(e: FormEvent) {
    e.preventDefault();
    if (!preview) return;
    const p = normalizePath(pathInput);
    pathRef.current = p;
    setPath(p);
    setPathInput(p);
    restoreScroll.current = null;
    setSrc(previewSrc(preview.base, p));
    setReloadKey((k) => k + 1);
  }

  function reload() {
    if (!preview) return;
    setSrc(previewSrc(preview.base, pathRef.current));
    setReloadKey((k) => k + 1);
  }

  // ---- Resizable split ------------------------------------------------------
  const setWidth = (w: number) => {
    const next = clampWidth(w);
    setChatWidth(next);
    localStorage.setItem(CHAT_WIDTH_KEY, String(next));
  };
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (dragging) setWidth(window.innerWidth - e.clientX);
  };
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    e.currentTarget.releasePointerCapture(e.pointerId);
    setDragging(false);
  };
  const onSeparatorKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 80 : 20;
    if (e.key === 'ArrowLeft') setWidth(chatWidth + step);
    else if (e.key === 'ArrowRight') setWidth(chatWidth - step);
    else return;
    e.preventDefault();
  };

  if (loadError) {
    return (
      <div className="page">
        <Notice kind="error">{loadError}</Notice>
        <Link to="/">{t('editor.back')}</Link>
      </div>
    );
  }
  if (!site) return <p className="page">{t('editor.loading')}</p>;

  const width = VIEWPORTS[viewport];
  const template = site.template;
  const tabs = template
    ? (['chat', 'history', 'template'] as const)
    : ([
        'chat',
        'media',
        'history',
        'design',
        'languages',
        'inbox',
        'visitors',
        'members',
        'publish',
        'domain',
        // Backups are for owners (EXP-1).
        ...(site.role === 'editor' ? [] : (['backup'] as const)),
      ] as const);

  return (
    <main
      className={`split ${dragging ? 'dragging' : ''}`}
      style={{ gridTemplateColumns: `minmax(0, 1fr) auto ${chatWidth}px` }}
    >
      {requestSent && (
        <RequestSentDialog
          title={requestSent}
          closeLabel={t('requests.sentDialog.back')}
          onClose={dismissRequestSent}
        />
      )}
      <section className="preview-pane" aria-label={t('editor.preview')}>
        <div className="preview-toolbar">
          <Link
            to={template ? `/admin?tab=templates&template=${encodeURIComponent(template.id)}` : '/'}
            className="muted"
            title={template ? t('editor.template.back') : t('editor.back')}
          >
            ←
          </Link>
          <span className="site-title">
            <strong>{site.name}</strong>
            {template ? (
              <button
                type="button"
                className="badge template"
                title={t('editor.template.open')}
                onClick={() => setPanel('template')}
              >
                {t('editor.template.badge')}
              </button>
            ) : publishing.publishing ? (
              <button
                type="button"
                className={`badge publish-${publishing.publishing.state}${
                  publishing.publishing.changesPending ? ' changes' : ''
                }`}
                title={t('publish.open')}
                onClick={() => setPanel('publish')}
              >
                {publishLabel(publishing.publishing)}
              </button>
            ) : (
              <span className={`badge status-${site.status}`}>
                {t(`site.status.${site.status}` as MessageKey)}
              </span>
            )}
            {!template && publishing.publishing?.live && publishing.publishing.url && (
              // The published site, as visitors see it (the preview shows the draft).
              <a
                className="btn small live-link"
                href={publishing.publishing.url}
                target="_blank"
                rel="noopener noreferrer"
                title={publishing.publishing.hostname ?? undefined}
              >
                {t('editor.viewLive')}
              </a>
            )}
          </span>
          <form className="path-form" onSubmit={navigateTo}>
            <label className="visually-hidden" htmlFor="preview-path">
              {t('editor.path')}
            </label>
            <input
              id="preview-path"
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              spellCheck={false}
              autoComplete="off"
            />
            <button type="submit" className="btn small">
              {t('editor.go')}
            </button>
          </form>
          <button type="button" className="btn small" onClick={reload} disabled={!preview}>
            {t('editor.reload')}
          </button>
          <div className="segmented" role="group" aria-label={t('editor.viewport')}>
            {(Object.keys(VIEWPORTS) as Viewport[]).map((v) => (
              <button
                key={v}
                type="button"
                className={`btn small ${viewport === v ? 'on' : ''}`}
                aria-pressed={viewport === v}
                onClick={() => setViewport(v)}
              >
                {t(`editor.viewport.${v}` as MessageKey)}
              </button>
            ))}
          </div>
          {preview && (
            <a
              className="btn small"
              href={previewSrc(preview.base, path)}
              target="_blank"
              rel="noopener noreferrer"
            >
              {t('editor.openTab')}
            </a>
          )}
        </div>
        <div className="preview-stage">
          {previewError && (
            <Notice kind="error">
              {t('editor.previewError')} {previewError}
            </Notice>
          )}
          {src && (
            <iframe
              key={reloadKey}
              ref={frame}
              title={t('editor.preview')}
              src={src}
              // Never allow-same-origin: drafts run in an opaque origin (§3.4).
              sandbox="allow-scripts allow-forms allow-popups allow-modals"
              referrerPolicy="no-referrer"
              className={viewport}
              style={width ? { width: `${width}px` } : undefined}
            />
          )}
        </div>
      </section>
      <div
        className="splitter"
        role="separator"
        aria-orientation="vertical"
        aria-label={t('editor.resize')}
        aria-valuemin={CHAT_MIN}
        aria-valuemax={CHAT_MAX}
        aria-valuenow={chatWidth}
        tabIndex={0}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={onSeparatorKey}
      />
      <aside className="chat" aria-label={t('editor.chat')}>
        <div className="chat-tabs" role="tablist">
          {tabs.map((p) => (
            <button
              key={p}
              type="button"
              role="tab"
              aria-selected={panel === p}
              className={`btn small ${panel === p ? 'on' : ''}`}
              onClick={() => setPanel(p)}
            >
              {p === 'chat'
                ? t('editor.chat')
                : p === 'media'
                  ? t('editor.media')
                  : p === 'history'
                    ? t('editor.history')
                    : p === 'template'
                      ? t('editor.template.tab')
                      : p === 'design'
                        ? t('design.tab')
                        : p === 'languages'
                          ? t('languages.tab')
                          : p === 'visitors'
                            ? t('visitors.tab')
                            : p === 'inbox'
                              ? t('inbox.tab')
                              : p === 'members'
                                ? t('members.tab')
                                : p === 'backup'
                                  ? t('backup.tab')
                                  : p === 'domain'
                                    ? t('domain.tab')
                                    : t('publish.tab')}
              {p === 'inbox' && unread > 0 && (
                <span className="tab-count" aria-label={t('inbox.unreadCount', { count: unread })}>
                  {unread}
                </span>
              )}
            </button>
          ))}
          {!connected && <small className="muted offline">{t('editor.offline')}</small>}
        </div>
        {/* Both stay mounted so neither misses events while hidden. */}
        <div className="chat-body" hidden={panel !== 'chat'}>
          <ChatPanel
            siteId={site.id}
            subscribe={subscribe}
            attachments={attachments}
            uploads={!template}
          />
        </div>
        <div className="chat-body" hidden={panel !== 'media'}>
          <MediaPanel
            siteId={site.id}
            subscribe={subscribe}
            onAttach={(m) => {
              attachments.addMedia(m);
              setPanel('chat');
            }}
          />
        </div>
        <div className="chat-body" hidden={panel !== 'history'}>
          <HistoryPanel siteId={site.id} subscribe={subscribe} />
        </div>
        {!template && (
          <div className="chat-body" hidden={panel !== 'design'}>
            <DesignPanel
              // Undo or a color change elsewhere: start again from the site's colors.
              key={JSON.stringify(site.palette)}
              site={site}
              subscribe={subscribe}
              onStarted={() => setPanel('chat')}
            />
          </div>
        )}
        {!template && (
          <div className="chat-body" hidden={panel !== 'inbox'}>
            <InboxPanel siteId={site.id} subscribe={subscribe} active={panel === 'inbox'} />
          </div>
        )}
        {!template && (
          <div className="chat-body" hidden={panel !== 'members'}>
            <MembersPanel siteId={site.id} active={panel === 'members'} />
          </div>
        )}
        {!template && (
          <div className="chat-body" hidden={panel !== 'visitors'}>
            <VisitorsPanel siteId={site.id} active={panel === 'visitors'} />
          </div>
        )}
        {!template && (
          <div className="chat-body" hidden={panel !== 'languages'}>
            <LanguagesPanel
              key={site.extraLanguages.join(',')}
              site={site}
              subscribe={subscribe}
              onStarted={(languages) => {
                if (languages) setSite({ ...site, extraLanguages: languages });
                setPanel('chat');
              }}
            />
          </div>
        )}
        {template ? (
          <div className="chat-body" hidden={panel !== 'template'}>
            <TemplatePanel template={template} />
          </div>
        ) : (
          <>
            <div className="chat-body" hidden={panel !== 'backup'}>
              {/* Mounted while shown: opening the tab loads the latest backups. */}
              {panel === 'backup' && site.role !== 'editor' && (
                <div className="backup-panel">
                  <BackupSite siteId={site.id} />
                </div>
              )}
            </div>
            <div className="chat-body" hidden={panel !== 'domain'}>
              {/* Mounted while shown: the domain state is loaded on opening. */}
              {panel === 'domain' && (
                <DomainPanel
                  siteId={site.id}
                  canEdit={site.role !== 'editor'}
                  subscribe={subscribe}
                />
              )}
            </div>
            <div className="chat-body" hidden={panel !== 'publish'}>
              <PublishPanel siteId={site.id} canPublish={site.role !== 'editor'} hook={publishing}>
                {site.role !== 'editor' && <DeleteSite site={site} />}
              </PublishPanel>
            </div>
          </>
        )}
      </aside>
    </main>
  );
}
