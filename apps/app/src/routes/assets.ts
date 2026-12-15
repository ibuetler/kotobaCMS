/** Shared stylesheet for the server-rendered platform pages (landing, setup). */
export const platformCss = `
:root {
  color-scheme: light dark;
  --bg: #fbfaf7; --fg: #1d1b18; --muted: #6b6560; --line: #e4e0d9;
  --accent: #c2410c; --accent-fg: #fff; --card: #fff;
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  line-height: 1.55;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #161412; --fg: #f1ede7; --muted: #a39d96; --line: #2e2a26; --card: #1f1c19; --accent: #fb923c; --accent-fg: #1d1b18; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg); }
a { color: var(--accent); }
header.top, footer.bottom { display: flex; justify-content: space-between; align-items: center; padding: 1rem clamp(1rem, 5vw, 4rem); }
footer.bottom { border-top: 1px solid var(--line); color: var(--muted); font-size: .9rem; gap: 1rem; flex-wrap: wrap; }
footer.bottom nav { display: flex; gap: 1rem; }
.brand { font-weight: 700; font-size: 1.2rem; text-decoration: none; color: var(--fg); }
.brand span { color: var(--accent); }
.hero { padding: clamp(3rem, 10vw, 7rem) clamp(1rem, 5vw, 4rem); max-width: 60rem; }
.hero h1 { font-size: clamp(2.2rem, 6vw, 4rem); line-height: 1.1; margin: 0 0 1rem; }
.hero p { font-size: 1.2rem; color: var(--muted); max-width: 40rem; }
.actions { display: flex; gap: .75rem; flex-wrap: wrap; margin-top: 2rem; }
.btn { display: inline-block; padding: .7rem 1.2rem; border-radius: .5rem; border: 1px solid var(--line); text-decoration: none; color: var(--fg); font-weight: 600; background: var(--card); cursor: pointer; font: inherit; }
.btn.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
section.band { padding: 3rem clamp(1rem, 5vw, 4rem); border-top: 1px solid var(--line); }
section.band h2 { margin-top: 0; }
ol.steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(14rem, 1fr)); gap: 1rem; padding: 0; list-style: none; counter-reset: s; }
ol.steps li { background: var(--card); border: 1px solid var(--line); border-radius: .75rem; padding: 1.25rem; counter-increment: s; }
ol.steps li::before { content: counter(s); display: block; font-weight: 700; color: var(--accent); font-size: 1.5rem; }
.tiles { display: grid; grid-template-columns: repeat(auto-fill, minmax(16rem, 1fr)); gap: 1rem; }
a.tile { display: grid; gap: .25rem; text-decoration: none; color: var(--fg); background: var(--card); border: 1px solid var(--line); border-radius: .75rem; overflow: hidden; padding-bottom: .8rem; }
a.tile:hover, a.tile:focus-visible { border-color: var(--accent); }
a.tile img { width: 100%; height: auto; aspect-ratio: 16 / 10; object-fit: cover; object-position: top; display: block; border-bottom: 1px solid var(--line); margin-bottom: .4rem; }
a.tile strong, a.tile small { padding: 0 .9rem; overflow-wrap: anywhere; }
.muted { color: var(--muted); }
main.narrow { max-width: 28rem; margin: 4rem auto; padding: 0 1rem; }
main.legal { max-width: 46rem; margin: 2rem auto 4rem; padding: 0 clamp(1rem, 5vw, 2rem); line-height: 1.6; }
main.legal h1 { margin-top: 0; }
main.legal a { color: var(--accent); }
form.stack { display: grid; gap: 1rem; }
form.stack label { display: grid; gap: .3rem; font-weight: 600; }
form.stack input { font: inherit; padding: .6rem .7rem; border-radius: .4rem; border: 1px solid var(--line); background: var(--card); color: var(--fg); }
.notice { padding: .8rem 1rem; border-radius: .5rem; border: 1px solid var(--line); background: var(--card); }
.notice.error { border-color: #dc2626; }
`.trim();
