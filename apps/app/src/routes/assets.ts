import { createHash } from 'node:crypto';

/** Shared stylesheet for the server-rendered platform pages (landing, legal, setup). */
/*
 * Hacking-Lab look (www.hacking-lab.com "cyber-brand"), the same tokens as the editor:
 * navy and teal with a violet glow. Dark is the default; <html data-theme="light">
 * switches to light (theme.js, stored as `kotoba.theme`).
 */
export const platformCss = `
:root {
  color-scheme: dark;
  --bg: #0c1222; --fg: #f2f5fc; --muted: #b0bdd1; --line: #2b3951;
  --panel: #151f34; --soft: #111a2d;
  --accent: #74e4cb; --accent-hover: #99efdc; --on-accent: #082b28;
  --violet: #b6a4ff; --focus: #a99aff; --glow: #7153aa1f; --danger: #ffb4b4;
  font-family: 'Avenir Next', 'Segoe UI', system-ui, -apple-system, Roboto, sans-serif;
  line-height: 1.6;
}
:root[data-theme='light'] {
  color-scheme: light;
  --bg: #fafbff; --fg: #18253c; --muted: #4e607c; --line: #d0d9e9;
  --panel: #fff; --soft: #f0f3fc;
  --accent: #096f66; --accent-hover: #07594f; --on-accent: #fff;
  --violet: #6a4bba; --focus: #6b48bd; --glow: #7153aa0d; --danger: #a9233b;
}
* { box-sizing: border-box; }
html { background: var(--bg); }
body {
  margin: 0; min-height: 100vh; display: flex; flex-direction: column; color: var(--fg);
  background: radial-gradient(ellipse at 85% 13%, var(--glow), transparent 38%), var(--bg);
}
main { flex: 1; }
a { color: var(--accent); text-underline-offset: 3px; }
a:hover { color: var(--accent-hover); }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }

header.top, footer.bottom, .band, .hero {
  width: min(100% - 2 * clamp(1rem, 5vw, 4rem), 72rem); margin-inline: auto;
}
header.top { display: flex; justify-content: space-between; align-items: center; gap: 1rem; padding: 1.1rem 0; border-bottom: 1px solid var(--line); }
header.top .tools { display: flex; align-items: center; gap: .6rem; }
.brand { font-weight: 700; font-size: 1.3rem; letter-spacing: -.5px; text-decoration: none; color: var(--fg); }
.brand span { color: var(--accent); }
.brand:hover { color: var(--fg); }
footer.bottom { display: flex; justify-content: space-between; align-items: center; gap: 1rem; flex-wrap: wrap; padding: 1.5rem 0 2rem; border-top: 1px solid var(--line); color: var(--muted); font-size: .9rem; }
footer.bottom nav { display: flex; gap: 1.25rem; }
footer.bottom a { color: var(--muted); text-decoration: none; }
footer.bottom a:hover { color: var(--accent); }

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: .45rem;
  padding: .8rem 1.25rem; border-radius: 6px; border: 1px solid var(--line);
  background: transparent; color: var(--fg); font-family: inherit; font-size: .95rem; font-weight: 600; line-height: 1.2;
  text-decoration: none; cursor: pointer; transition: border-color .15s, background .15s, color .15s;
}
.btn:hover { border-color: var(--accent); color: var(--fg); }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
.btn.primary:hover { background: var(--accent-hover); border-color: var(--accent-hover); color: var(--on-accent); }
.btn.small { padding: .55rem .9rem; font-size: .9rem; }

.theme-toggle {
  display: inline-flex; align-items: center; justify-content: center;
  width: 2.6rem; height: 2.6rem; padding: 0; border: 1px solid var(--line); border-radius: 6px;
  background: var(--panel); color: var(--fg); cursor: pointer;
}
.theme-toggle:hover { border-color: var(--accent); }
.theme-toggle svg { width: 1.15rem; height: 1.15rem; }
.theme-toggle .moon { display: none; }
[data-theme='light'] .theme-toggle .sun { display: none; }
[data-theme='light'] .theme-toggle .moon { display: block; }

.hero { padding: clamp(3.5rem, 10vw, 7rem) 0 clamp(3rem, 8vw, 5.5rem); }
.eyebrow {
  display: inline-block; padding: .4rem .85rem; border-radius: 20px;
  background: var(--soft); border: 1px solid var(--line);
  color: var(--violet); font: 600 .8rem/1.5 system-ui, sans-serif; letter-spacing: .3px;
}
.hero h1 {
  font-size: clamp(2.6rem, 6vw, 4.6rem); font-weight: 650; line-height: 1.08;
  letter-spacing: -0.045em; margin: 1.4rem 0 1.5rem; max-width: 52rem;
}
.hero h1 em { font-style: normal; color: var(--accent); }
.hero p { font-size: 1.2rem; line-height: 1.75; color: var(--muted); max-width: 40rem; margin: 0; }
.actions { display: flex; gap: .75rem; flex-wrap: wrap; margin-top: 2.25rem; }

section.band { padding: 3.5rem 0; border-top: 1px solid var(--line); }
section.band h2 { margin: 0 0 1.5rem; font-size: clamp(1.6rem, 3vw, 2.1rem); letter-spacing: -1px; line-height: 1.2; }
section.band > p { color: var(--muted); max-width: 44rem; font-size: 1.05rem; }
ol.steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr)); gap: 1rem; padding: 0; margin: 0; list-style: none; counter-reset: s; }
ol.steps li { background: var(--panel); border: 1px solid var(--line); border-radius: 12px; padding: 1.5rem; counter-increment: s; color: var(--muted); }
ol.steps li::before {
  content: '0' counter(s); display: block; margin-bottom: .6rem;
  font: 700 .85rem/1 ui-monospace, 'SF Mono', Menlo, monospace; letter-spacing: 1px; color: var(--violet);
}
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 1rem; }
a.tile { display: grid; gap: .25rem; text-decoration: none; color: var(--fg); background: var(--panel); border: 1px solid var(--line); border-radius: 12px; overflow: hidden; padding-bottom: .9rem; transition: border-color .15s, transform .15s; }
a.tile:hover, a.tile:focus-visible { border-color: var(--accent); transform: translateY(-2px); color: var(--fg); }
a.tile img { width: 100%; height: auto; aspect-ratio: 16 / 10; object-fit: cover; object-position: top; display: block; border-bottom: 1px solid var(--line); margin-bottom: .5rem; }
/* The empty-state line spans the whole grid. */
.tiles > p { grid-column: 1 / -1; margin: 0; }
a.tile strong, a.tile small { padding: 0 1rem; overflow-wrap: anywhere; }
.pricing { background: linear-gradient(120deg, color-mix(in srgb, var(--violet) 9%, var(--soft)), var(--soft)); border: 1px solid var(--line); border-radius: 18px; padding: clamp(1.5rem, 4vw, 2.25rem); }
.pricing h2 { margin-top: 0; }
.pricing p { color: var(--muted); margin: 0; max-width: 44rem; }
.muted { color: var(--muted); }

main.narrow { width: min(100% - 2rem, 28rem); margin: 4rem auto; }
main.legal { width: min(100% - 2 * clamp(1rem, 5vw, 2rem), 46rem); margin: 2.5rem auto 4rem; line-height: 1.8; }
main.legal h1 { margin-top: 0; letter-spacing: -1px; }
form.stack { display: grid; gap: 1rem; }
form.stack label { display: grid; gap: .3rem; font-weight: 600; }
form.stack input { font: inherit; padding: .65rem .75rem; border-radius: 6px; border: 1px solid var(--line); background: var(--soft); color: var(--fg); }
.notice { padding: .8rem 1rem; border-radius: 8px; border: 1px solid var(--line); background: var(--panel); }
.notice.error { border-color: var(--danger); }
@media (max-width: 640px) { .hero h1 { letter-spacing: -0.03em; } header.top .btn { padding: .55rem .8rem; } }
`.trim();

/**
 * Applies the stored theme before the first paint (loaded in <head>), then wires the
 * toggle buttons. Separate file: the CSP allows no inline scripts.
 */
export const themeJs = `
(function () {
  var KEY = 'kotoba.theme';
  var root = document.documentElement;
  function apply(theme) {
    if (theme === 'light') root.setAttribute('data-theme', 'light');
    else root.removeAttribute('data-theme');
  }
  var stored = null;
  try { stored = localStorage.getItem(KEY); } catch (e) {}
  apply(stored);
  function label(btn) {
    var light = root.getAttribute('data-theme') === 'light';
    var text = light ? btn.getAttribute('data-to-dark') : btn.getAttribute('data-to-light');
    btn.setAttribute('aria-label', text); btn.setAttribute('title', text);
  }
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('.theme-toggle').forEach(function (btn) {
      label(btn);
      btn.addEventListener('click', function () {
        var next = root.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
        apply(next);
        try { localStorage.setItem(KEY, next); } catch (e) {}
        label(btn);
      });
    });
  });
})();
`.trim();

const short = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 10);
/** Content hashes for the asset URLs, so they can be cached long and never go stale. */
export const PLATFORM_CSS_URL = `/assets/platform.css?v=${short(platformCss)}`;
export const THEME_JS_URL = `/assets/theme.js?v=${short(themeJs)}`;
