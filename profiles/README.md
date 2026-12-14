# Starter profiles

Each folder is a profile offered by the site wizard (REQUIREMENT.md WIZ-2).

- `profile.json`: id, name, description, default description, page list.
- `prompt.md`: profile-specific instructions for the AI (used from M3).
- `preview.svg`: wizard thumbnail. `{{color.<key>}}` placeholders are replaced with the
  chosen palette (keys: bg, surface, text, muted, border, primary, onPrimary, accent).
- `files/`: the starter site. Files from `_base/` are copied first, then the profile's files.

Text files may use these placeholders (values are HTML-escaped):
`{{site.name}}`, `{{site.description}}`, `{{site.lang}}`, `{{year}}`.

Rules for starter files (the AI follows the same rules):

- Use **relative URLs only** (`assets/site.css`, `../index.html`). Sites are previewed under a
  path prefix and must also work when exported.
- Colors come from `assets/theme.css` custom properties (`--color-*`), generated from the palette.
- No external resources (fonts, scripts, trackers).
