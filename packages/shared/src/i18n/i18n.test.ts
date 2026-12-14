import { describe, expect, it } from 'vitest';
import { t } from './index.js';

describe('t', () => {
  it('replaces placeholders and keeps unknown ones', () => {
    expect(t('error.passwordTooShort', { min: 12 })).toBe(
      'The password must be at least 12 characters long.',
    );
    expect(t('setup.intro')).toContain('{username}');
  });
});
