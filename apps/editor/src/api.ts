import { t, type MessageKey } from '@kotoba/shared';
import { PASSWORD_MIN_LENGTH, type Palette } from '@kotoba/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly field?: string,
    readonly until?: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(code);
  }

  /** User-facing message for this error. */
  get text(): string {
    const key = `apiError.${this.code}` as MessageKey;
    try {
      const msg = t(key, {
        min: PASSWORD_MIN_LENGTH,
        until: this.until ? new Date(this.until).toLocaleTimeString() : '',
      });
      return msg === key ? t('apiError.unknown') : msg;
    } catch {
      return t('apiError.unknown');
    }
  }
}

function csrfToken(): string {
  const match = document.cookie.match(/(?:^|;\s*)__Host-kotoba_csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]!) : '';
}

/** JSON API call with the CSRF header; throws ApiError on non-2xx responses. */
export async function api<T = unknown>(path: string, body?: unknown, method?: string): Promise<T> {
  const m = method ?? (body === undefined ? 'GET' : 'POST');
  const res = await fetch(path, {
    method: m,
    credentials: 'same-origin',
    headers: {
      ...(m !== 'GET' ? { 'content-type': 'application/json', 'x-csrf-token': csrfToken() } : {}),
    },
    body: m !== 'GET' ? JSON.stringify(body ?? {}) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    throw new ApiError(
      res.status,
      typeof data.error === 'string' ? data.error : 'unknown',
      typeof data.field === 'string' ? data.field : undefined,
      typeof data.until === 'string' ? data.until : undefined,
      data,
    );
  }
  return data as T;
}

export interface TwoFactor {
  totp: boolean;
  passkeys: number;
  recoveryCodesLeft: number;
  enabled: boolean;
}

export interface User {
  id: string;
  username: string;
  email: string;
  emailVerified: boolean;
  isSuperadmin: boolean;
  twoFactor: TwoFactor;
  mustEnroll2fa: boolean;
}

export interface SessionInfo {
  user: User | null;
  pendingMfa: boolean;
}

export interface ProfileInfo {
  id: string;
  name: string;
  description: string;
  defaultDescription: string;
  pages: string[];
}

export interface Catalog {
  profiles: ProfileInfo[];
  presets: (Palette & { id: string; name: string })[];
  limits: { name: number; description: number };
  baseDomain: string;
}

export type SiteStatus =
  'draft' | 'pending_approval' | 'pending_dns' | 'live' | 'suspended' | 'deleted';
export type SiteRole = 'owner' | 'editor' | 'superadmin';

export interface SiteSummary {
  id: string;
  name: string;
  status: SiteStatus;
  profile: string;
  hostname: string | null;
  role: SiteRole;
  updatedAt: string;
}

export interface SiteDetail extends SiteSummary {
  palette: Palette;
  contentLanguage: string;
  description: string | null;
  createdAt: string;
}

export type LabelCheck =
  { available: true } | { available: false; reason: 'invalid' | 'reserved' | 'taken' };

export interface Activity {
  tool: string;
  path?: string;
  to?: string;
  ok: boolean;
  error?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  author: { id: string; username: string } | null;
  runId: string | null;
  meta: {
    status?: 'completed' | 'failed' | 'cancelled';
    outcome?: string;
    commit?: string | null;
    activities?: Activity[];
    changed?: { status: string; path: string }[];
    quickAction?: string;
  } | null;
  createdAt: string;
}

export interface RunningInfo {
  runId: string;
  user: { id: string; username: string } | null;
  startedAt: string;
}

export interface ChatState {
  messages: ChatMessage[];
  running: RunningInfo | null;
  quickActions: { id: string; title: string }[];
  aiConfigured: boolean;
}

export interface SiteVersion {
  commit: string;
  author: string;
  date: string;
  summary: string;
  kind: string | null;
  runId: string | null;
  files: { status: string; path: string }[];
}

export type SiteEvent =
  | { type: 'ready'; running: RunningInfo | null }
  | { type: 'run.started'; run: RunningInfo; kind: string }
  | { type: 'run.text'; runId: string; delta: string }
  | { type: 'run.activity'; runId: string; activity: Activity }
  | { type: 'run.finished'; runId: string; status: string; outcome: string; commit: string | null }
  | { type: 'chat.message'; message: ChatMessage }
  | { type: 'history.changed'; commit: string | null; reason: string };
