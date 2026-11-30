/**
 * A mail's words as a tree (mail/blocks.ts, docs/mail.md "A mail as a chat message"): the structure it keeps, the cut at
 * the quote, a designed mail read in its order (tables, pictures, buttons, what it hides, its footer), when it gives up
 * (the size caps), and hostile input: only text and http(s)/mailto links
 * come out. Invented text only.
 */
import { describe, expect, test } from 'bun:test';
import type * as P from '@dither-chat/protocol';
import { messageHtml } from '../src/mail/compose.ts';
import { carriesMore, MAX_BYTES, MAX_NODES, mailBlocks } from '../src/mail/blocks.ts';
import { sanitizeMail } from '../src/mail/sanitize.ts';

/** The tree of a mail as the hub makes it: from the sanitiser's output. */
const tree = (html: string) => mailBlocks(sanitizeMail(html, { images: 'block' }).html);
const blocks = (html: string) => {
  const t = tree(html);
  if (!('blocks' in t)) throw new Error(`no blocks: ${t.none}`);
  return t.blocks;
};

/** Every string and href in a tree, and every key its nodes have. */
function walk(bs: P.MailBlock[], out = { text: [] as string[], hrefs: [] as string[], kinds: new Set<string>(), keys: new Set<string>() }) {
  const inl = (xs: P.MailInline[]) => {
    for (const x of xs) {
      if (typeof x === 'string') out.text.push(x);
      else {
        out.kinds.add(x.t);
        for (const k of Object.keys(x)) out.keys.add(k);
        if (x.t === 'a') out.hrefs.push(x.href);
        if (x.t !== 'br') inl(x.c);
      }
    }
  };
  for (const b of bs) {
    out.kinds.add(b.t);
    for (const k of Object.keys(b)) out.keys.add(k);
    if (b.t === 'p' || b.t === 'h') inl(b.c);
    else if (b.t === 'quote') walk(b.c, out);
    else if (b.t === 'list') for (const i of b.items) walk(i, out);
    else if (b.t === 'pre') out.text.push(b.text);
  }
  return out;
}

describe('structure', () => {
  test('paragraphs, headings, lists, quotes, code, rules, marks and links', () => {
    expect(
      blocks(
        '<h1>Plan</h1><p>We <b>meet</b> at <i>noon</i>, <u>sharp</u>, <s>not</s> <code>10</code>.</p><ul><li>bread</li><li>cheese</li></ul>' +
          '<ol start="3"><li>three</li><li>four</li></ol><blockquote><p>a quote</p></blockquote><pre><code>let x = 1;\n  x += 1;</code></pre><hr>' +
          '<p><a href="https://maps.example/park">the park</a> or <a href="mailto:jo@park.example">write</a></p>',
      ),
    ).toEqual([
      { t: 'h', level: 1, c: ['Plan'] },
      { t: 'p', c: ['We ', { t: 'b', c: ['meet'] }, ' at ', { t: 'i', c: ['noon'] }, ', ', { t: 'u', c: ['sharp'] }, ', ', { t: 's', c: ['not'] }, ' ', { t: 'code', c: ['10'] }, '.'] },
      { t: 'list', ordered: false, items: [[{ t: 'p', c: ['bread'] }], [{ t: 'p', c: ['cheese'] }]] },
      { t: 'list', ordered: true, start: 3, items: [[{ t: 'p', c: ['three'] }], [{ t: 'p', c: ['four'] }]] },
      { t: 'quote', c: [{ t: 'p', c: ['a quote'] }] },
      { t: 'pre', text: 'let x = 1;\n  x += 1;' },
      { t: 'hr' },
      { t: 'p', c: [{ t: 'a', href: 'https://maps.example/park', c: ['the park'] }, ' or ', { t: 'a', href: 'mailto:jo@park.example', c: ['write'] }] },
    ]);
  });

  test('whitespace collapses as HTML does; a <div> is a line, an empty line ends a paragraph', () => {
    expect(blocks('<div dir="ltr">Hi  Sam,\n<div><br></div><div>Line <b> one </b></div><div>Line two</div><div><br></div><div>Best,</div><div>Alice</div></div>')).toEqual([
      { t: 'p', c: ['Hi Sam,'] },
      { t: 'p', c: ['Line ', { t: 'b', c: ['one'] }, { t: 'br' }, 'Line two'] },
      { t: 'p', c: ['Best,', { t: 'br' }, 'Alice'] },
    ]);
    expect(blocks('one<br><br><br>two')).toEqual([{ t: 'p', c: ['one'] }, { t: 'p', c: ['two'] }]);
  });

  test('tags left open close as HTML closes them; marks open across paragraphs carry on', () => {
    expect(blocks('<p>a<p>b<ul><li>x<li>y</ul>')).toEqual([
      { t: 'p', c: ['a'] },
      { t: 'p', c: ['b'] },
      { t: 'list', ordered: false, items: [[{ t: 'p', c: ['x'] }], [{ t: 'p', c: ['y'] }]] },
    ]);
    expect(blocks('<b><p>one</p><p>two</p></b>')).toEqual([
      { t: 'p', c: [{ t: 'b', c: ['one'] }] },
      { t: 'p', c: [{ t: 'b', c: ['two'] }] },
    ]);
    // Bold in bold is bold.
    expect(blocks('<b>a <strong>b</strong></b>')).toEqual([{ t: 'p', c: [{ t: 'b', c: ['a b'] }] }]);
  });

  test('Markdown sent from here comes back as its tree', () => {
    const html = messageHtml('new', 'See you at **7:30**!\n\n- bring the map\n- and `cash`', null, false);
    expect(blocks(html)).toEqual([
      { t: 'p', c: ['See you at ', { t: 'b', c: ['7:30'] }, '!'] },
      { t: 'list', ordered: false, items: [[{ t: 'p', c: ['bring the map'] }], [{ t: 'p', c: ['and ', { t: 'code', c: ['cash'] }] }]] },
    ]);
  });
});

describe('the quote', () => {
  test('the quoted mail goes, with its "On … wrote:" line', () => {
    expect(blocks('<p>Yes, Friday.</p><div class="gmail_quote"><div class="gmail_attr">On Mon, Sam wrote:</div><blockquote class="gmail_quote">old</blockquote></div>')).toEqual([{ t: 'p', c: ['Yes, Friday.'] }]);
    expect(blocks('<p>Yes.</p><p>On Mon, Sam &lt;sam@rivera.example&gt; wrote:</p><blockquote type="cite"><p>old</p></blockquote>')).toEqual([{ t: 'p', c: ['Yes.'] }]);
    expect(blocks('<div>Yes.</div><div id="appendonsend"></div><hr><div>From: Sam</div><div>old</div>')).toEqual([{ t: 'p', c: ['Yes.'] }]);
  });

  test('an answer between the lines keeps its quotes, as quotes', () => {
    expect(blocks('<blockquote type="cite">Friday?</blockquote><p>Yes.</p><blockquote type="cite">Noon?</blockquote><p>Better at one.</p>')).toEqual([
      { t: 'quote', c: [{ t: 'p', c: ['Friday?'] }] },
      { t: 'p', c: ['Yes.'] },
      { t: 'quote', c: [{ t: 'p', c: ['Noon?'] }] },
      { t: 'p', c: ['Better at one.'] },
    ]);
  });

  test('nothing above the quote: no tree', () => {
    expect(tree('<blockquote type="cite"><p>only old words</p></blockquote>')).toEqual({ none: 'empty' });
  });
});

describe('a designed mail, read in its order', () => {
  /** As the hub reads it for the chat: pictures under a policy, loaded ones through the proxy. */
  const shown = (html: string, action: 'load' | 'hold' = 'load') => {
    const t = mailBlocks(sanitizeMail(html, { images: 'block', decide: () => ({ action, class: 'shared', why: '' }), proxy: (u) => `/api/mail/img/tok${u.length}`, cid: (c) => `/api/mail/messages/m/cid/${c}` }).html);
    if (!('blocks' in t)) throw new Error(`no blocks: ${t.none}`);
    return t;
  };

  test('a table that lays the mail out gives its cells one after another', () => {
    expect(blocks('<table width="600"><tr><td><p>Sale</p></td></tr></table>')).toEqual([{ t: 'p', c: ['Sale'] }]);
    expect(
      blocks(
        '<table><tr><td><table><tr><td><h1>News</h1><p>The first story, which runs on for a while.</p></td></tr></table></td>' +
          '<td><p>The second story.</p><ul><li>one</li><li>two</li></ul></td></tr></table><p>After.</p>',
      ),
    ).toEqual([
      { t: 'h', level: 1, c: ['News'] },
      { t: 'p', c: ['The first story, which runs on for a while.'] },
      { t: 'p', c: ['The second story.'] },
      { t: 'list', ordered: false, items: [[{ t: 'p', c: ['one'] }], [{ t: 'p', c: ['two'] }]] },
      { t: 'p', c: ['After.'] },
    ]);
  });

  test('rows of short cells stay rows: a receipt, a table of data with its headers', () => {
    expect(blocks('<p>Your order:</p><table><tr><td>Rain shell</td><td>1</td><td>$80.00</td></tr><tr><td><b>Total</b></td><td></td><td>$80.00</td></tr></table>')).toEqual([
      { t: 'p', c: ['Your order:'] },
      { t: 'grid', rows: [[['Rain shell'], ['1'], ['$80.00']], [[{ t: 'b', c: ['Total'] }], [], ['$80.00']]] },
    ]);
    expect(blocks('<table><tr><th>Day</th><th>Talk</th></tr><tr><td>Thu</td><td><p>Maps</p></td></tr></table>')).toEqual([{ t: 'grid', head: true, rows: [[['Day'], ['Talk']], [['Thu'], ['Maps']]] }]);
  });

  test('a grid loses its empty columns and rows, and a row of one cell is a paragraph between its rows', () => {
    expect(
      blocks('<table><tr><td>&nbsp;</td><td colspan="2">Summary</td></tr><tr><td></td><td>Subtotal</td><td>$40</td></tr><tr><td></td><td></td><td></td></tr><tr><td></td><td>Shipping</td><td>$5</td></tr></table>'),
    ).toEqual([
      { t: 'p', c: ['Summary'] },
      { t: 'grid', rows: [[['Subtotal'], ['$40']], [['Shipping'], ['$5']]] },
    ]);
  });

  test('cells left open, and a long cell: still read, the long one as layout', () => {
    expect(blocks('<table><tr><td>a<td>b<tr><td>c<td>d</table>')).toEqual([{ t: 'grid', rows: [[['a'], ['b']], [['c'], ['d']]] }]);
    const long = 'word '.repeat(60).trim();
    expect(blocks(`<table><tr><td>${long}</td><td>side</td></tr></table>`)).toEqual([{ t: 'p', c: [long] }, { t: 'p', c: ['side'] }]);
  });

  test('a picture bigger than a logo is a block: through the proxy when it loads, with no address when held', () => {
    const html = '<p>Look:</p><a href="https://shop.example/p/1"><img src="https://pics.example/a.png" width="600" height="300" alt="A tent"></a><p>Nice.</p>';
    expect(shown(html).blocks).toEqual([
      { t: 'p', c: ['Look:'] },
      { t: 'img', src: `/api/mail/img/tok${'https://pics.example/a.png'.length}`, w: 600, h: 300, alt: 'A tent', href: 'https://shop.example/p/1' },
      { t: 'p', c: ['Nice.'] },
    ]);
    expect(shown(html, 'hold').blocks[1]).toEqual({ t: 'img', w: 600, h: 300, alt: 'A tent', href: 'https://shop.example/p/1' });
    // Of no known size: still a picture, its size left to the page.
    expect(shown('<p>Look:</p><img src="https://pics.example/a.png">', 'hold').blocks[1]).toEqual({ t: 'img' });
    // A part of the mail itself.
    expect(shown('<p>Sketch:</p><img src="cid:s@x" width="300" height="180">').blocks[1]).toEqual({ t: 'img', src: '/api/mail/messages/m/cid/s@x', w: 300, h: 180 });
  });

  test('icons, spacers and bands that say nothing are left out; the tree never names the web', () => {
    const t = shown(
      '<p>Hi</p><img src="https://p.example/i.png" width="40" height="40"><img src="https://p.example/s.gif" width="20"><img src="https://p.example/band.png" width="600" height="60" alt="">' +
        '<img src="data:image/png;base64,AAAA" width="400" height="300"><p>Bye</p>',
    );
    expect(t.blocks).toEqual([{ t: 'p', c: ['Hi'] }, { t: 'p', c: ['Bye'] }]);
    expect(JSON.stringify(shown('<img src="https://pics.example/a.png" width="600" height="300"><p>x</p>'))).not.toContain('pics.example');
  });

  test('what the mail hides is not its words: by its own style, by its sheet, and the filler of a preview line', () => {
    expect(blocks('<div style="display:none;max-height:0;overflow:hidden">Preview text ‌ ‌ ‌</div><p>Hello.</p><span style="visibility:hidden">x</span><p style="opacity:0">y</p>')).toEqual([{ t: 'p', c: ['Hello.'] }]);
    expect(blocks('<style>.pre{display:none} .m{display:none}</style><div class="pre">Preview</div><p>Hello.</p><p class="m">Phone copy</p>')).toEqual([{ t: 'p', c: ['Hello.'] }]);
    expect(blocks('<p>One‌​͏ two­.</p>')).toEqual([{ t: 'p', c: ['One two.'] }]);
  });

  test('a link drawn as a button says so: by its own fill, its class in the sheet, or the filled cell around it', () => {
    const btn = (html: string) => (blocks(html)[0] as { c: P.MailInline[] }).c[0];
    expect(btn('<p><a href="https://shop.example/buy" style="background:#c2410c;color:#fff;padding:8px 14px">Buy now</a></p>')).toEqual({ t: 'a', href: 'https://shop.example/buy', btn: true, c: ['Buy now'] });
    expect(btn('<style>.b{display:inline-block;background-color:#06c;padding:6px}</style><p><a class="b" href="https://shop.example/buy">Buy now</a></p>')).toEqual({ t: 'a', href: 'https://shop.example/buy', btn: true, c: ['Buy now'] });
    expect(btn('<table><tr><td bgcolor="#0066cc"><a href="https://shop.example/buy"><b>Buy now</b></a></td></tr></table>')).toEqual({ t: 'a', href: 'https://shop.example/buy', btn: true, c: [{ t: 'b', c: ['Buy now'] }] });
    expect(btn('<p><a href="https://shop.example/buy" style="color:#06c">Buy now</a></p>')).toEqual({ t: 'a', href: 'https://shop.example/buy', c: ['Buy now'] });
    expect(btn('<table><tr><td bgcolor="#eee"><a href="https://shop.example/a">A whole sentence that is linked, in a tinted box.</a></td></tr></table>')).toEqual({ t: 'a', href: 'https://shop.example/a', c: ['A whole sentence that is linked, in a tinted box.'] });
  });

  test('backgrounds and colours give nothing and stop nothing', () => {
    expect(blocks('<div style="background:#fe0"><p>a</p></div><div bgcolor="#0ef"><p style="color:red">b</p></div>')).toEqual([{ t: 'p', c: ['a'] }, { t: 'p', c: ['b'] }]);
  });

  test('the mail\'s own footer is found from the end, and "view in your browser" at the top is not its words', () => {
    const t = tree(
      '<p><a href="https://n.example/v">View this email in your browser</a></p><h1>News</h1><p>The story of the week, told at some length.</p><hr>' +
        '<p>You are receiving this because you signed up. <a href="https://n.example/u">Unsubscribe</a></p><p>Example Press, 12 Harbour Road</p>',
    );
    expect(t).toMatchObject({ foot: 2 });
    expect((t as { blocks: P.MailBlock[] }).blocks.map((b) => b.t)).toEqual(['h', 'p', 'hr', 'p', 'p']);
  });

  test('no footer where none is said, in a mail that is nothing else, or in a long paragraph that only mentions one', () => {
    expect(tree('<p>See you at eight.</p><p>Sam</p>')).not.toHaveProperty('foot');
    expect(tree('<p>Unsubscribe</p>')).not.toHaveProperty('foot');
    expect(tree('<p>Hi.</p><p>Unsubscribe from this list.</p>')).not.toHaveProperty('foot');
    expect(tree(`<p>The first part of the letter, long enough to stand on its own.</p><p>${'I read their privacy policy last night and '.repeat(30)}it is long.</p>`)).not.toHaveProperty('foot');
  });
});

describe('giving up and caps', () => {
  test('a small picture (a logo in a signature) is left out of the words, and their formatting stays', () => {
    expect(blocks('<p>Sounds <b>good</b>.</p><p>Alice <img src="https://logo.example/l.png" width="80" height="24" alt="logo"></p>')).toEqual([
      { t: 'p', c: ['Sounds ', { t: 'b', c: ['good'] }, '.'] },
      { t: 'p', c: ['Alice'] },
    ]);
  });

  test('a style sheet shows nothing and gives nothing', () => {
    expect(blocks('<style>p { color: red }</style><p>Hi <b>there</b></p>')).toEqual([{ t: 'p', c: ['Hi ', { t: 'b', c: ['there'] }] }]);
  });

  test(`past ${MAX_NODES} nodes or ${MAX_BYTES} bytes above the quote: no tree; a long quote under short words is fine`, () => {
    expect(tree('<p>' + 'word '.repeat(MAX_BYTES / 4) + '</p>')).toEqual({ none: 'size' });
    expect(tree('<p>' + '<b>a</b> '.repeat(MAX_NODES) + '</p>')).toEqual({ none: 'size' });
    expect('blocks' in tree('<p>' + 'word '.repeat(2000) + '</p>')).toBe(true);
    const t = tree('<p>Yes.</p><blockquote type="cite">' + '<p>old <b>words</b></p>'.repeat(3000) + '</blockquote>');
    expect(t).toEqual({ blocks: [{ t: 'p', c: ['Yes.'] }] });
  });

  test('a huge mail gives up on its size', () => {
    expect(tree('<p>' + '<i>x</i>'.repeat(200_000) + '</p>')).toEqual({ none: 'size' });
  });
});

describe('hostile input', () => {
  const hostile =
    '<script>alert("s")</script><p onclick="alert(1)" style="x:expression(alert(1))">Hi <a href="javascript:alert(1)">j1</a> <a href="jav&#x61;script:alert(2)">j2</a> ' +
    '<a href=" JaVaScRiPt:alert(3)">j3</a> <a href="data:text/html,<script>alert(4)</script>">d</a> <a href="vbscript:x">v</a> <a href="#top">here</a> ' +
    '<a href="https://ok.example/&quot;onmouseover=&quot;x">ok</a></p><iframe src="https://evil.example"></iframe><svg><script>alert(5)</script></svg>' +
    '<math><mi xlink:href="javascript:alert(6)">m</mi></math><form><input value="pw"></form><textarea><b>raw</b></textarea>' +
    '<p>&lt;b&gt;not bold&lt;/b&gt; &amp;amp; <img src=x onerror=alert(7)></p><b>left open';

  test('through the sanitiser: only text and http(s)/mailto links come out', () => {
    const w = walk(blocks(hostile));
    expect(w.hrefs).toEqual(['https://ok.example/%22onmouseover=%22x']);
    expect(w.text.join(' ')).not.toMatch(/alert|script|pw|raw/i);
    // Markup written as text stays text.
    expect(w.text.join(' ')).toContain('<b>not bold</b> &amp;');
    expect([...w.keys].every((k) => ['t', 'c', 'href', 'level', 'ordered', 'start', 'items', 'text'].includes(k))).toBe(true);
  });

  test('walked straight, unsanitised, it still gives only text and safe links', () => {
    const t = mailBlocks(hostile);
    const w = walk('blocks' in t ? t.blocks : []);
    expect(w.hrefs.every((h) => /^(https?:\/\/|mailto:)/.test(h))).toBe(true);
    expect(w.text.join(' ')).not.toMatch(/alert\(|pw|raw/);
  });

  test('deep nesting is flattened, never followed', () => {
    let deep = '';
    for (let i = 0; i < 300; i++) deep += '<blockquote><ul><li><b><i>';
    const t = tree(deep + 'bottom');
    const depth = (bs: P.MailBlock[]): number => Math.max(0, ...bs.map((b) => (b.t === 'quote' ? 1 + depth(b.c) : b.t === 'list' ? 1 + Math.max(0, ...b.items.map(depth)) : 0)));
    expect('blocks' in t && depth(t.blocks)).toBeLessThanOrEqual(6);
    expect('blocks' in t && walk(t.blocks).text.join('')).toBe('bottom');
  });
});

describe('carriesMore', () => {
  test('formatting, or a link with words of its own; not plain lines or a link that shows its address', () => {
    expect(carriesMore([{ t: 'p', c: ['plain', { t: 'br' }, 'lines'] }])).toBe(false);
    expect(carriesMore([{ t: 'p', c: [{ t: 'a', href: 'https://x.example/a', c: ['x.example/a'] }] }])).toBe(false);
    expect(carriesMore([{ t: 'p', c: [{ t: 'a', href: 'https://x.example/a', c: ['the plan'] }] }])).toBe(true);
    expect(carriesMore([{ t: 'p', c: [{ t: 'i', c: ['so'] }] }])).toBe(true);
    expect(carriesMore([{ t: 'hr' }])).toBe(true);
  });
});
