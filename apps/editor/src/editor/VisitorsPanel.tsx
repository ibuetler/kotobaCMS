import { useEffect, useState } from 'react';
import { t, type MessageKey } from '@kotoba/shared';
import { api } from '../api';
import { Notice, errorText } from '../ui';

interface Entry {
  key: string;
  count: number;
}
type TopKey = 'page' | 'referrer' | 'country' | 'browser' | 'os' | 'device' | 'notfound';
interface Stats {
  from: string;
  to: string;
  days: { day: string; views: number; visitors: number }[];
  totals: { views: number; visitors: number };
  top: Record<TopKey, Entry[]>;
}

const RANGES = [7, 30, 90, 365] as const;
const LISTS: TopKey[] = ['page', 'referrer', 'country', 'browser', 'os', 'device', 'notfound'];
const OTHER = '(other)';

const regionNames = (() => {
  try {
    return new Intl.DisplayNames([navigator.language || 'en'], { type: 'region' });
  } catch {
    return null;
  }
})();

/** 🇨🇭 from CH. */
const flag = (code: string) =>
  String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));

function label(list: TopKey, key: string): string {
  if (key === OTHER) return t('visitors.other');
  if (!key) return t(list === 'referrer' ? 'visitors.direct' : 'visitors.unknown');
  if (list === 'country') return `${flag(key)} ${regionNames?.of(key) ?? key}`;
  if (list === 'device') return t(`visitors.device.${key}` as MessageKey);
  return key;
}

const shortDay = (day: string, long: boolean) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, {
    timeZone: 'UTC',
    day: 'numeric',
    month: 'short',
    ...(long ? { weekday: 'short' } : {}),
  });

/**
 * Visitor statistics of the published site (STAT): counted by the site server without
 * cookies; only daily totals are kept.
 */
export function VisitorsPanel({ siteId, active }: { siteId: string; active: boolean }) {
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [data, setData] = useState<{ published: boolean; stats: Stats } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [table, setTable] = useState(false);

  useEffect(() => {
    if (!active) return;
    let live = true;
    api<{ published: boolean; stats: Stats }>(
      `/api/sites/${encodeURIComponent(siteId)}/stats?days=${days}`,
    )
      .then((d) => live && (setData(d), setError(null)))
      .catch((err: unknown) => live && setError(errorText(err)));
    return () => {
      live = false;
    };
  }, [siteId, days, active]);

  const stats = data?.stats;
  return (
    <div className="visitors-panel">
      <div className="visitors-head">
        <h2>{t('visitors.title')}</h2>
        <div className="segmented" role="group" aria-label={t('visitors.range')}>
          {RANGES.map((r) => (
            <button
              key={r}
              type="button"
              className={`btn small ${days === r ? 'on' : ''}`}
              aria-pressed={days === r}
              onClick={() => setDays(r)}
            >
              {t(`visitors.range.${r}` as MessageKey)}
            </button>
          ))}
        </div>
      </div>
      {error && <Notice kind="error">{error}</Notice>}
      {!data && !error && <p className="muted">{t('common.loading')}</p>}
      {data && !data.published && <Notice kind="info">{t('visitors.notPublished')}</Notice>}
      {stats && (
        <>
          <div className="visitors-totals">
            <div>
              <span className="visitors-number">{stats.totals.visitors.toLocaleString()}</span>
              <span className="muted small">{t('visitors.visitors')}</span>
            </div>
            <div>
              <span className="visitors-number">{stats.totals.views.toLocaleString()}</span>
              <span className="muted small">{t('visitors.views')}</span>
            </div>
          </div>
          <DailyChart days={stats.days} />
          <button type="button" className="btn small link" onClick={() => setTable((v) => !v)}>
            {table ? t('visitors.hideTable') : t('visitors.showTable')}
          </button>
          {table && (
            <table className="visitors-table">
              <thead>
                <tr>
                  <th>{t('visitors.day')}</th>
                  <th>{t('visitors.visitors')}</th>
                  <th>{t('visitors.views')}</th>
                </tr>
              </thead>
              <tbody>
                {[...stats.days].reverse().map((d) => (
                  <tr key={d.day}>
                    <td>{shortDay(d.day, true)}</td>
                    <td>{d.visitors.toLocaleString()}</td>
                    <td>{d.views.toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {LISTS.map((list) =>
            list === 'notfound' && !stats.top.notfound.length ? null : (
              <TopList key={list} list={list} entries={stats.top[list]} />
            ),
          )}
          <p className="muted small">{t('visitors.how')}</p>
        </>
      )}
    </div>
  );
}

/** A bar standing on the baseline `y`, its top corners rounded. */
function barPath(x: number, y: number, w: number, h: number) {
  const r = Math.min(3, w / 2, h);
  const top = y - h;
  return `M${x},${y} V${top + r} Q${x},${top} ${x + r},${top} H${x + w - r} Q${x + w},${top} ${x + w},${top + r} V${y} Z`;
}

/** Visitors per day: one bar each; the tooltip adds the page views. */
function DailyChart({ days }: { days: Stats['days'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(1, ...days.map((d) => d.visitors));
  const W = 320;
  const H = 120;
  const step = W / days.length;
  const bar = Math.max(1, Math.min(18, step - 2));
  const shown = hover !== null ? days[hover] : null;
  return (
    <figure className="visitors-chart">
      <div className="visitors-tip" aria-live="polite">
        {shown ? (
          <>
            <strong>{shortDay(shown.day, true)}</strong>{' '}
            {t('visitors.tip', {
              visitors: shown.visitors.toLocaleString(),
              views: shown.views.toLocaleString(),
            })}
          </>
        ) : (
          <span className="muted">{t('visitors.perDay')}</span>
        )}
      </div>
      <svg
        viewBox={`0 0 ${W} ${H + 18}`}
        role="img"
        aria-label={t('visitors.perDay')}
        onPointerLeave={() => setHover(null)}
      >
        <line className="baseline" x1={0} x2={W} y1={H} y2={H} />
        {days.map((d, i) => {
          const h = d.visitors ? Math.max(2, (d.visitors / max) * (H - 8)) : 0;
          const x = i * step + (step - bar) / 2;
          return (
            <g key={d.day} onPointerEnter={() => setHover(i)}>
              {/* The hit target is the whole column, not just the bar. */}
              <rect className="hit" x={i * step} y={0} width={step} height={H} />
              {h > 0 && (
                <path className={`bar ${hover === i ? 'on' : ''}`} d={barPath(x, H, bar, h)} />
              )}
            </g>
          );
        })}
        <text className="axis" x={0} y={H + 14}>
          {shortDay(days[0]!.day, false)}
        </text>
        <text className="axis" x={W} y={H + 14} textAnchor="end">
          {shortDay(days.at(-1)!.day, false)}
        </text>
        <text className="axis" x={0} y={10}>
          {max.toLocaleString()}
        </text>
      </svg>
    </figure>
  );
}

function TopList({ list, entries }: { list: TopKey; entries: Entry[] }) {
  const [all, setAll] = useState(false);
  const max = Math.max(1, ...entries.map((e) => e.count));
  const shown = all ? entries : entries.slice(0, 8);
  return (
    <section className="visitors-list">
      <h3>
        {t(`visitors.list.${list}` as MessageKey)}
        <span className="muted small">
          {t(list === 'page' || list === 'notfound' ? 'visitors.views' : 'visitors.visitors')}
        </span>
      </h3>
      {entries.length === 0 ? (
        <p className="muted small">{t('visitors.none')}</p>
      ) : (
        <ul>
          {shown.map((e) => (
            <li key={e.key}>
              <span className="visitors-fill" style={{ width: `${(e.count / max) * 100}%` }} />
              <span className="visitors-key" title={e.key}>
                {label(list, e.key)}
              </span>
              <span className="visitors-count">{e.count.toLocaleString()}</span>
            </li>
          ))}
        </ul>
      )}
      {entries.length > 8 && (
        <button type="button" className="btn small link" onClick={() => setAll((v) => !v)}>
          {all ? t('visitors.fewer') : t('visitors.more', { n: String(entries.length) })}
        </button>
      )}
    </section>
  );
}
