import { useEffect, useId, useRef } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { t } from '@kotoba/shared';

/** Router state the request form leaves behind after sending. */
export interface RequestSentState {
  requestSent?: string;
}

/** The title of a request just sent (from router state), and a way to dismiss the pop-up. */
export function useRequestSent(): [string | null, () => void] {
  const location = useLocation();
  const navigate = useNavigate();
  const sent = (location.state as RequestSentState | null)?.requestSent ?? null;
  const dismiss = () =>
    void navigate(
      { pathname: location.pathname, search: location.search },
      { replace: true, state: null },
    );
  return [sent, dismiss];
}

/** Thank-you pop-up after a feature request was sent. */
export function RequestSentDialog({
  title,
  closeLabel,
  onClose,
}: {
  title: string;
  closeLabel: string;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      className="dialog request-sent"
      aria-labelledby={headingId}
      onClose={onClose}
      // A click on the backdrop closes it, like Escape.
      onClick={(e) => {
        if (e.target === e.currentTarget) e.currentTarget.close();
      }}
    >
      <div className="request-sent-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="28" height="28">
          <path
            d="M5 12.5l4.5 4.5L19 7.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </div>
      <h2 id={headingId}>{t('requests.sentDialog.title')}</h2>
      <p className="request-sent-title">“{title}”</p>
      <p className="muted">{t('requests.sentDialog.body')}</p>
      <div className="dialog-actions">
        <Link className="btn" to="/requests#mine">
          {t('requests.sentDialog.list')}
        </Link>
        <button
          type="button"
          className="btn primary"
          autoFocus
          onClick={() => ref.current?.close()}
        >
          {closeLabel}
        </button>
      </div>
    </dialog>
  );
}
