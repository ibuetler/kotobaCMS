/** What the statistics keep of a User-Agent header: families, never the string. */
export interface ClientInfo {
  bot: boolean;
  browser: string;
  os: string;
  device: 'desktop' | 'mobile' | 'tablet';
}

// Crawlers, link previews, monitoring and scripts; also kotobaCMS's own screenshots.
const BOT_RE =
  /bot\b|bot\/|crawl|spider|slurp|scrap|preview|fetch|monitor|uptime|lighthouse|pagespeed|headless|phantom|curl|wget|python|httpclient|okhttp|java\/|go-http|node-fetch|axios|libwww|facebookexternalhit|whatsapp|telegram|discord|embedly|feed|rss|validator|checker|scan/i;

const BROWSERS: [RegExp, string][] = [
  [/edg(e|a|ios)?\//i, 'Edge'],
  [/opr\/|opera/i, 'Opera'],
  [/samsungbrowser/i, 'Samsung Internet'],
  [/firefox|fxios/i, 'Firefox'],
  [/chrome|crios|chromium/i, 'Chrome'],
  [/safari/i, 'Safari'],
];

const SYSTEMS: [RegExp, string][] = [
  [/windows/i, 'Windows'],
  [/iphone|ipad|ipod/i, 'iOS'],
  [/android/i, 'Android'],
  [/cros/i, 'ChromeOS'],
  [/mac os x|macintosh/i, 'macOS'],
  [/linux|x11/i, 'Linux'],
];

export function classifyUserAgent(ua: string | undefined): ClientInfo {
  const s = ua ?? '';
  const bot = !s || BOT_RE.test(s);
  const browser = BROWSERS.find(([re]) => re.test(s))?.[1] ?? 'Other';
  const os = SYSTEMS.find(([re]) => re.test(s))?.[1] ?? 'Other';
  const device =
    /ipad|tablet/i.test(s) || (/android/i.test(s) && !/mobile/i.test(s))
      ? 'tablet'
      : /mobi|iphone|ipod/i.test(s)
        ? 'mobile'
        : 'desktop';
  return { bot, browser, os, device };
}

/** The referring site's host, or '' when the visit came from the site itself or nowhere. */
export function referrerHost(referer: string | undefined, host: string): string {
  if (!referer) return '';
  let from: string;
  try {
    from = new URL(referer).hostname.toLowerCase();
  } catch {
    return '';
  }
  const strip = (h: string) => h.replace(/^www\./, '');
  if (!from || strip(from) === strip(host.toLowerCase())) return '';
  return strip(from).slice(0, 100);
}

/**
 * The page a path stands for: no query, no `index.html`, no `.html`, so `/about`,
 * `/about.html` and `/about/` count as one page where they are one file.
 */
export function pageKey(rawUrl: string): string {
  let p = rawUrl.split(/[?#]/)[0] || '/';
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep it encoded
  }
  p = p.replace(/\/index\.html$/i, '/').replace(/\.html$/i, '');
  if (!p.startsWith('/')) p = `/${p}`;
  return p.slice(0, 200);
}
