import { describe, expect, it } from 'vitest';
import { esc, html } from './html.js';

describe('html', () => {
  it('escapes interpolated values but not nested Html', () => {
    const inner = html`<b>${'<i>'}</b>`;
    expect(html`<p title="${'"x"'}">${inner}${['<a>', inner]}</p>`.value).toBe(
      '<p title="&quot;x&quot;"><b>&lt;i&gt;</b>&lt;a&gt;<b>&lt;i&gt;</b></p>',
    );
    expect(esc(`'&`)).toBe('&#39;&amp;');
  });
});
