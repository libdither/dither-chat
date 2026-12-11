/**
 * Unit tests for packages/protocol/src/mail-markdown.ts (markdownHtml).
 * Covers XSS sanitization (dangerous URI schemes, raw HTML escaping, attribute injection),
 * links/images, emphasis, code blocks vs disabled indented code & setext headings,
 * lists/task lists, blockquotes, tables, line breaks, and empty/CRLF edge cases.
 */
import { expect, test } from 'bun:test';
import { CELL_STYLE, markdownHtml, QUOTE_STYLE, TABLE_STYLE } from '../src/mail-markdown.ts';

test('XSS vectors: strips javascript:, vbscript:, data:text/html links/images and escapes raw HTML tags', () => {
  const jsLink = markdownHtml('[Click me](javascript:alert(1))');
  expect(jsLink).not.toContain('javascript:');
  expect(jsLink).not.toContain('<a');
  expect(jsLink).toContain('Click me');

  const mixedCaseJs = markdownHtml('[Sneaky](  JaVaScRiPt:alert(1)  )');
  expect(mixedCaseJs).not.toContain('<a');
  expect(mixedCaseJs).not.toMatch(/javascript:/i);

  const vbsLink = markdownHtml('[Run](vbscript:msgbox(1))');
  expect(vbsLink).not.toContain('<a');
  expect(vbsLink).not.toMatch(/vbscript:/i);
  expect(vbsLink).toContain('Run');

  const dataLink = markdownHtml('[Payload](data:text/html,<script>alert(1)</script>)');
  expect(dataLink).not.toContain('<a');
  expect(dataLink).not.toContain('data:text/html');
  expect(dataLink).toContain('Payload');

  const jsImg = markdownHtml('![Bad <alt>](javascript:alert(1))');
  expect(jsImg).not.toContain('<img');
  expect(jsImg).not.toContain('<a');
  expect(jsImg).toContain('Bad &lt;alt&gt;');

  const rawHtml = markdownHtml('<script>alert(1)</script>\n\n<img src=x onerror="alert(2)">\n\n<svg onload=alert(3)>');
  expect(rawHtml).not.toContain('<script>');
  expect(rawHtml).not.toContain('<img ');
  expect(rawHtml).not.toContain('<svg ');
  expect(rawHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  expect(rawHtml).toContain('&lt;img src=x onerror=&quot;alert(2)&quot;&gt;');
  expect(rawHtml).toContain('&lt;svg onload=alert(3)&gt;');

  // Link title quotes and angle brackets are escaped so attributes cannot break out.
  const attrBreakout = markdownHtml('[Link](https://example.com/a "bad"title<script>")');
  expect(attrBreakout).not.toContain('<script>');
  expect(attrBreakout).toContain('https://example.com/a');
});

test('safe links and images: allows http/https/mailto and renders images as links rather than <img>', () => {
  expect(markdownHtml('[Site](https://example.com/docs "Docs")')).toBe(
    '<p style="margin:0"><a href="https://example.com/docs" title="Docs">Site</a></p>',
  );
  expect(markdownHtml('[Mail](mailto:alice@example.com)')).toBe(
    '<p style="margin:0"><a href="mailto:alice@example.com">Mail</a></p>',
  );
  expect(markdownHtml('![Chart](https://example.com/chart.png)')).toBe(
    '<p style="margin:0"><a href="https://example.com/chart.png">Chart</a></p>',
  );
  // Image without alt text falls back to the URL itself.
  expect(markdownHtml('![](https://example.com/pic.png)')).toBe(
    '<p style="margin:0"><a href="https://example.com/pic.png">https://example.com/pic.png</a></p>',
  );
  expect(markdownHtml('![Chart](https://example.com/chart.png)')).not.toContain('<img');
});

test('emphasis, fenced code blocks, and disabled indented code / setext headings', () => {
  const emph = markdownHtml('**bold** *italic* ~~gone~~ `inline`');
  expect(emph).toContain('<strong>bold</strong>');
  expect(emph).toContain('<em>italic</em>');
  expect(emph).toContain('<del>gone</del>');
  expect(emph).toContain('<code>inline</code>');

  const fenced = markdownHtml('```ts\nconst x = a < b && c > d;\n```');
  expect(fenced).toBe('<pre><code>const x = a &lt; b &amp;&amp; c &gt; d;</code></pre>');

  // Four-space indented lines stay plain paragraphs (never <pre><code>).
  const indented = markdownHtml('    indented greeting line');
  expect(indented).not.toContain('<pre>');
  expect(indented).toContain('indented greeting line');

  // Signature dashes under a line do NOT turn the line into a setext heading.
  const sig = markdownHtml('Thanks,\nAlice\n--');
  expect(sig).not.toContain('<h1');
  expect(sig).not.toContain('<h2');
  expect(sig).toContain('Alice');

  // ATX headings still work.
  expect(markdownHtml('## Agenda')).toBe('<h2>Agenda</h2>');
});

test('lists, task checkboxes, blockquotes, and GFM tables with inline styles', () => {
  const list = markdownHtml('- [x] Shipped\n- [ ] Pending');
  expect(list).toContain('<ul>');
  expect(list).toContain('☑ ');
  expect(list).toContain('☐ ');
  expect(list).not.toContain('<input');

  const ordered = markdownHtml('1. First\n2. Second');
  expect(ordered).toContain('<ol>');
  expect(ordered).toContain('<li>First</li>');
  expect(ordered).toContain('<li>Second</li>');

  const quote = markdownHtml('> Quoted line');
  expect(quote).toContain(`<blockquote type="cite" style="${QUOTE_STYLE}">`);
  expect(quote).toContain('Quoted line');

  const table = markdownHtml('| Item | Cost |\n| :--- | ---: |\n| Tea | $4 |');
  expect(table).toContain(`<table style="${TABLE_STYLE}">`);
  expect(table).toContain(`<th style="${CELL_STYLE};text-align:left">Item</th>`);
  expect(table).toContain(`<th style="${CELL_STYLE};text-align:right">Cost</th>`);
  expect(table).toContain(`<td style="${CELL_STYLE};text-align:right">$4</td>`);
});

test('edge cases: empty input, CRLF normalization, single-newline breaks, and trailing paragraph margin', () => {
  expect(markdownHtml('')).toBe('');
  expect(markdownHtml('   \r\n\t  ')).toBe('');

  const multi = markdownHtml('First line\r\nSecond line\r\n\r\nFinal paragraph');
  expect(multi).toBe('<p style="margin:0 0 1em">First line<br>Second line</p>\n<p style="margin:0">Final paragraph</p>');
});
