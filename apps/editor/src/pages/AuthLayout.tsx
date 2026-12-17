import type { ReactNode } from 'react';
import { BrandPair } from '../header';
import { ThemeToggle } from '../theme';

export function AuthLayout({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="auth-page">
      <ThemeToggle />
      <BrandPair />
      <main className="auth-card">
        <h1>{title}</h1>
        {children}
      </main>
    </div>
  );
}
