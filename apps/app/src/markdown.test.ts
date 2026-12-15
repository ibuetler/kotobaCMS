import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown.js';

describe('renderMarkdown', () => {
  it('renders headings, paragraphs, lists, emphasis and line breaks', () => {
    const html = renderMarkdown(
      '# Title\n\nOne line\ncontinues.\n\n- **Bold** item\n- *em* item\n  wrapped\n\nStreet 1 \\\nCity',
    );
    expect(html).toBe(
      [
        '<h1>Title</h1>',
        '<p>One line continues.</p>',
        '<ul><li><strong>Bold</strong> item</li><li><em>em</em> item wrapped</li></ul>',
        '<p>Street 1<br>City</p>',
      ].join('\n'),
    );
  });

  it('allows only safe links', () => {
    expect(
      renderMarkdown('[Mail](mailto:a@example.com) [Web](https://example.com) [In](/terms)'),
    ).toBe(
      '<p><a href="mailto:a@example.com">Mail</a> <a href="https://example.com" rel="noopener">Web</a> <a href="/terms">In</a></p>',
    );
    expect(renderMarkdown('[x](javascript:void) [y](//evil.com) [z](http://plain.com)')).toBe(
      '<p>x y z</p>',
    );
  });

  it('never lets HTML through', () => {
    const html = renderMarkdown(
      '<script>alert(1)</script>\n\n# <img src=x onerror=alert(1)>\n\n[a"><b](https://x.com/"onmouseover=1)',
    );
    expect(html).not.toMatch(/<script|<img|<b>|"onmouseover/);
    expect(html).toContain('&lt;script&gt;');
  });
});
