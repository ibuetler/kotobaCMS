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
      const max = this.data.max;
      const msg = t(key, {
        min: PASSWORD_MIN_LENGTH,
        until: this.until ? new Date(this.until).toLocaleTimeString() : '',
        max:
          typeof max === 'number'
            ? this.code === 'media_too_large' ||
              this.code === 'request_image_too_large' ||
              this.code === 'import_too_large'
              ? formatBytes(max)
              : max
            : '',
        needed: typeof this.data.needed === 'number' ? this.data.needed.toLocaleString() : '',
        left: typeof this.data.left === 'number' ? this.data.left.toLocaleString() : '',
      });
      return msg === key ? t('apiError.unknown') : msg;
    } catch {
      return t('apiError.unknown');
    }
  }
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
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

/** Uploads one file as multipart/form-data (field "file"). */
export async function uploadFile<T>(path: string, file: Blob, name: string): Promise<T> {
  const form = new FormData();
  form.append('file', file, name);
  return postForm<T>(path, form);
}

/** Sends form fields and files (multipart) and returns the JSON answer. */
export async function postForm<T>(path: string, form: FormData): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'x-csrf-token': csrfToken() },
    body: form,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok)
    throw new ApiError(
      res.status,
      typeof data.error === 'string'
        ? data.error
        : res.status === 413
          ? 'media_too_large'
          : 'unknown',
      undefined,
      undefined,
      data,
    );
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

/** A row of the superadmin's all-sites list. */
export interface AdminSiteSummary extends SiteSummary {
  owner: string | null;
  ownerStatus: 'active' | 'suspended' | 'deleted' | null;
}

export interface FeatureRequest {
  id: string;
  title: string;
  body: string;
  status: 'open' | 'planned' | 'done' | 'declined';
  reply: string | null;
  siteName: string | null;
  /** Addresses of attached images. */
  images: string[];
  createdAt: string;
  updatedAt: string;
}

/** A request as superadmins see it. */
export interface AdminFeatureRequest extends FeatureRequest {
  siteId: string | null;
  username: string | null;
  /** Superadmin who last changed status or reply. */
  updatedBy: string | null;
}

export interface SiteDetail extends SiteSummary {
  /** Set on the workspace a superadmin edits a starter template in. */
  template: { id: string; name: string } | null;
  palette: Palette;
  contentLanguage: string;
  /** Further languages, each in its own folder. */
  extraLanguages: string[];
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
    attachments?: { id: string; name: string }[];
    /** The AI could not help and proposed a feature request. */
    featureSuggestion?: { title: string; details: string };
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
  quickActions: { id: string; title: string; description: string }[];
  aiConfigured: boolean;
  tokens: TokenStatus;
}

/** A site's AI tokens this month (TOK-6). */
export interface TokenStatus {
  period: string;
  allowance: number;
  customAllowance: boolean;
  used: number;
  credits: number;
  free: boolean;
  blocked: boolean;
  /** The platform's monthly cap is reached: AI is paused for everyone. */
  paused: boolean;
  contact: string;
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
  | { type: 'history.changed'; commit: string | null; reason: string }
  | { type: 'media.changed'; mediaId: string; status: MediaStatus | 'deleted' }
  | { type: 'site.changed' }
  | { type: 'inbox.changed' };

export type PublishState =
  'unpublished' | 'waiting_approval' | 'waiting_dns' | 'waiting_certificate' | 'live' | 'suspended';

export interface PublishEntry {
  n: number;
  status: 'pending_approval' | 'published' | 'rejected' | 'superseded';
  commit: string;
  at: string;
  by: string | null;
  rejectReason: string | null;
  live: boolean;
}

/** GET /api/sites/:id/publishing (ED-8). */
export interface Publishing {
  state: PublishState;
  siteStatus: string;
  changesPending: boolean;
  hostname: string | null;
  url: string | null;
  hostnameStatus: string | null;
  certStatus: string | null;
  showcaseOptIn: boolean;
  live: { n: number; commit: string; at: string } | null;
  pending: { n: number; commit: string; at: string; reReview: boolean } | null;
  publishes: PublishEntry[];
}

export type MediaStatus = 'pending' | 'approved' | 'held' | 'rejected' | 'failed';

export interface MediaItem {
  id: string;
  status: MediaStatus;
  name: string;
  format: string;
  bytes: number;
  width: number | null;
  height: number | null;
  alt: string;
  dominantColor: string | null;
  lqip: string | null;
  variants: { file: string; width: number; format: string; bytes: number; path: string }[];
  reason: string | null;
  usedIn: string[];
  createdAt: string;
}

/** The smallest variant that is still sharp enough for a thumbnail. */
export function thumbnailFile(m: Pick<MediaItem, 'variants'>, min = 320): string | null {
  const svg = m.variants.find((v) => v.format === 'svg');
  if (svg) return svg.file;
  const webp = m.variants.filter((v) => v.format === 'webp').sort((a, b) => a.width - b.width);
  return (webp.find((v) => v.width >= min) ?? webp.at(-1))?.file ?? null;
}
