import { useId, type ReactNode } from 'react';
import { ApiError } from './api';
import { t } from '@kotoba/shared';

export function Field(props: {
  label: string;
  type?: string;
  value: string;
  onChange: (v: string) => void;
  autoComplete?: string;
  error?: string;
  hint?: string;
  required?: boolean;
  inputMode?: 'numeric' | 'text' | 'email';
  autoFocus?: boolean;
  minLength?: number;
  maxLength?: number;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{props.label}</label>
      <input
        id={id}
        type={props.type ?? 'text'}
        value={props.value}
        onChange={(e) => props.onChange(e.target.value)}
        autoComplete={props.autoComplete}
        required={props.required ?? true}
        inputMode={props.inputMode}
        autoFocus={props.autoFocus}
        minLength={props.minLength}
        maxLength={props.maxLength}
        aria-invalid={props.error ? true : undefined}
        aria-describedby={props.error || props.hint ? `${id}-desc` : undefined}
      />
      {(props.error || props.hint) && (
        <small id={`${id}-desc`} className={props.error ? 'error' : 'hint'}>
          {props.error ?? props.hint}
        </small>
      )}
    </div>
  );
}

export function Notice({
  kind = 'info',
  children,
}: {
  kind?: 'info' | 'error' | 'success';
  children: ReactNode;
}) {
  return (
    <p className={`notice ${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </p>
  );
}

export function Button(props: {
  children: ReactNode;
  type?: 'submit' | 'button';
  variant?: 'primary' | 'secondary' | 'danger' | 'link';
  busy?: boolean;
  disabled?: boolean;
  onClick?: () => void;
}) {
  return (
    <button
      type={props.type ?? 'button'}
      className={`btn ${props.variant ?? 'secondary'}`}
      disabled={props.disabled || props.busy}
      aria-busy={props.busy || undefined}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="card">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

/** General error text unless the error belongs to a specific field shown elsewhere. */
export function errorText(err: unknown): string {
  return err instanceof ApiError ? err.text : t('apiError.unknown');
}

export function formatDate(iso: string | null | undefined): string {
  return iso ? new Date(iso).toLocaleString() : '—';
}
