/**
 * Verify every icon in packages/web/src/ui/icons.tsx renders pixel-for-pixel identically through `<Icon>`
 * (lazy `<symbol>` + `<use>` sprite) as when its raw SVG markup is mounted directly, in real headless Chromium.
 *
 * Renders both grids at identical coordinates so Skia tile boundaries match, then asserts every icon is non-blank
 * and has 0 differing pixels (~1-2 s).
 *
 *   bun scripts/verify-icons.ts     (bun run check:icons)
 */
import { resolve } from 'node:path';
import { launch } from './browser.ts';

const root = resolve(import.meta.dir, '..');
const CELL = 48;
const COLS = 12;

async function main() {
  const t0 = performance.now();

  const entryPath = resolve(root, 'packages/web/__verify_icons_entry.tsx');
  const entry = `
    import { h, render } from 'preact';
    import { ICON_SHAPES, Icon } from './src/ui/icons.tsx';

    const CELL = ${CELL};
    const COLS = ${COLS};
    const entries = Object.entries(ICON_SHAPES);
    // Also re-test representative icons with an accent color to verify currentColor inheritance for stroke + fill.
    const extra = [
      { label: 'checks (accent)', name: 'checks', color: '#b79bff' },
      { label: 'more (accent fill)', name: 'more', color: '#b79bff' },
      { label: 'palette (accent fill+stroke)', name: 'palette', color: '#b79bff' },
    ];
    const items = [
      ...entries.map(([name]) => ({ label: name, name, color: '#ffffff' })),
      ...extra,
    ];

    const rows = Math.ceil(items.length / COLS);
    const width = COLS * CELL;
    const height = rows * CELL;

    const grid = document.getElementById('grid')!;
    grid.style.width = width + 'px';
    grid.style.height = height + 'px';

    function mount(mode: 'ref' | 'icon') {
      render(
        items.map((it, i) => {
          const x = (i % COLS) * CELL;
          const y = Math.floor(i / COLS) * CELL;
          const box = { position: 'absolute', left: x + 'px', top: y + 'px', width: CELL + 'px', height: CELL + 'px', color: it.color };
          return h(
            'div',
            { key: mode + ':' + it.label, style: box },
            mode === 'ref'
              ? h('svg', {
                  class: 'ref',
                  width: CELL,
                  height: CELL,
                  viewBox: '0 0 24 24',
                  fill: 'none',
                  stroke: 'currentColor',
                  'stroke-width': '2',
                  'stroke-linecap': 'round',
                  'stroke-linejoin': 'round',
                  dangerouslySetInnerHTML: { __html: ICON_SHAPES[it.name] },
                })
              : h(Icon, { name: it.name, size: CELL }),
          );
        }),
        grid,
      );
    }

    (window as any).__mountIcons = (mode: 'ref' | 'icon') => {
      mount(mode);
      return {
        width,
        height,
        cell: CELL,
        cols: COLS,
        labels: items.map((it) => it.label),
        uniqueCount: entries.length,
        spriteSymbols: document.querySelectorAll('#dither-icon-sprite symbol').length,
        iconUses: document.querySelectorAll('svg.icon > use').length,
        iconCount: document.querySelectorAll('svg.icon').length,
      };
    };
  `;

  const built = await Bun.build({
    entrypoints: [entryPath],
    files: { [entryPath]: entry },
    tsconfig: resolve(root, 'packages/web/tsconfig.json'),
    target: 'browser',
    format: 'esm',
    minify: false,
  });
  if (!built.success) {
    throw new Error('icon harness build failed:\n' + built.logs.map((l) => l.message).join('\n'));
  }
  const bundleJs = await built.outputs[0].text();

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { background: #000000; overflow: hidden; }
  #grid { position: relative; background: #000000; }
  .icon, .ref { display: block; }
</style>
</head>
<body>
<div id="grid"></div>
<script type="module" src="/bundle.js"></script>
</body>
</html>`;

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/bundle.js') return new Response(bundleJs, { headers: { 'content-type': 'text/javascript; charset=utf-8' } });
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  });

  let browser: Awaited<ReturnType<typeof launch>> | undefined;
  try {
    const base = `http://127.0.0.1:${server.port}`;
    browser = await launch();
    const { page } = browser;
    await page.goto(base);
    await page.until('typeof window.__mountIcons === "function"');

    const refMeta = await page.eval<{ width: number; height: number }>('window.__mountIcons("ref")');
    await page.size(refMeta.width, refMeta.height, false);
    await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const { data: refPng } = await page.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: refMeta.width, height: refMeta.height, scale: 1 },
    });

    const meta = await page.eval<{
      width: number;
      height: number;
      cell: number;
      cols: number;
      labels: string[];
      uniqueCount: number;
      spriteSymbols: number;
      iconUses: number;
      iconCount: number;
    }>('window.__mountIcons("icon")');
    await page.eval('new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');

    if (page.errors.length) throw new Error('page errors:\n' + page.errors.join('\n'));
    if (meta.spriteSymbols !== meta.uniqueCount) {
      throw new Error(`expected ${meta.uniqueCount} <symbol> nodes in sprite, got ${meta.spriteSymbols}`);
    }
    if (meta.iconUses !== meta.iconCount) {
      throw new Error(`expected every <Icon> (${meta.iconCount}) to render <use>, got ${meta.iconUses}`);
    }

    const { data: actPng } = await page.send<{ data: string }>('Page.captureScreenshot', {
      format: 'png',
      clip: { x: 0, y: 0, width: meta.width, height: meta.height, scale: 1 },
    });

    const failures = await page.eval<{ label: string; reason: string }[]>(`(async () => {
      const decode = async (b64) => {
        const img = new Image();
        img.src = 'data:image/png;base64,' + b64;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return { w: img.width, data: ctx.getImageData(0, 0, img.width, img.height).data };
      };
      const ref = await decode(${JSON.stringify(refPng)});
      const act = await decode(${JSON.stringify(actPng)});
      const cell = ${CELL};
      const cols = ${COLS};
      const labels = ${JSON.stringify(meta.labels)};
      const bad = [];
      for (let i = 0; i < labels.length; i++) {
        const x0 = (i % cols) * cell;
        const y0 = Math.floor(i / cols) * cell;
        let refLit = 0;
        let actLit = 0;
        let diffPixels = 0;
        let maxDiff = 0;
        for (let dy = 0; dy < cell; dy++) {
          for (let dx = 0; dx < cell; dx++) {
            const p = ((y0 + dy) * ref.w + (x0 + dx)) * 4;
            if (ref.data[p] > 16 || ref.data[p + 1] > 16 || ref.data[p + 2] > 16) refLit++;
            if (act.data[p] > 16 || act.data[p + 1] > 16 || act.data[p + 2] > 16) actLit++;
            const d = Math.max(
              Math.abs(ref.data[p] - act.data[p]),
              Math.abs(ref.data[p + 1] - act.data[p + 1]),
              Math.abs(ref.data[p + 2] - act.data[p + 2]),
            );
            if (d > 0) {
              diffPixels++;
              if (d > maxDiff) maxDiff = d;
            }
          }
        }
        if (refLit === 0 || actLit === 0) {
          bad.push({ label: labels[i], reason: \`blank icon (refLit=\${refLit}, actLit=\${actLit})\` });
        } else if (diffPixels > 0) {
          bad.push({ label: labels[i], reason: \`\${diffPixels} differing pixels (max channel diff \${maxDiff})\` });
        }
      }
      return bad;
    })()`);

    if (failures.length) {
      throw new Error(
        `icon pixel mismatch (${failures.length}/${meta.labels.length}):\n` +
          failures.map((f) => `  - ${f.label}: ${f.reason}`).join('\n'),
      );
    }

    console.log(
      `verify-icons: ${meta.labels.length} icons (${meta.uniqueCount} unique + ${meta.labels.length - meta.uniqueCount} accent) matched raw SVG with 0 differing pixels (${((performance.now() - t0) / 1000).toFixed(1)} s)`,
    );
  } finally {
    await browser?.close();
    server.stop(true);
  }
}

await main();
