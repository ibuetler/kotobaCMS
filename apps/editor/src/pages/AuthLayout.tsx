import type { ReactNode } from 'react';
import { ThemeToggle } from '../theme';

export function AuthLayout({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="auth-page">
      <ThemeToggle />
      <a className="brand" href="/">
        kotoba<span>CMS</span>
      </a>
      <main className="auth-card">
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}
