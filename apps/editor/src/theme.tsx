import { useState } from 'react';
import { t } from '@kotoba/shared';

export type Theme = 'dark' | 'light';

const THEME_KEY = 'kotoba.theme';

/** The saved choice; dark unless the member picked light. */
export function storedTheme(): Theme {
  try {
    return localStorage.getItem(THEME_KEY) === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

/** Dark is the stylesheet's default; light is switched on by an attribute on <html>. */
export function applyTheme(theme: Theme): void {
  if (theme === 'light') document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const next: Theme = theme === 'dark' ? 'light' : 'dark';
  const label = t(next === 'light' ? 'theme.toLight' : 'theme.toDark');
  return (
    <button
      type="button"
      className="btn theme-toggle"
      aria-label={label}
      title={label}
      onClick={() => {
        applyTheme(next);
        try {
          localStorage.setItem(THEME_KEY, next);
        } catch {
          // Private mode: the choice lasts for this page only.
        }
        setTheme(next);
      }}
    >
      <span aria-hidden="true">{next === 'light' ? '☀' : '☾'}</span>
    </button>
  );
}
