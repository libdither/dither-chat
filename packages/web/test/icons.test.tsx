/**
 * Unit tests for ui/icons.tsx: sprite symbol registration, single-<use> output, fallback, and DOM recovery.
 * Rendered pixel equivalence against raw SVG markup is verified in headless Chromium by scripts/verify-icons.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createDom, type DomEnv } from './fixtures/dom.ts';
import { ICON_SHAPES, Icon } from '../src/ui/icons.tsx';
import { DitherOrb } from '../src/ui/Loader.tsx';

let dom: DomEnv;

beforeEach(() => {
  dom = createDom();
});

afterEach(async () => {
  await dom.cleanup();
});

test('loading orbs share one sprite until the last unmount and reuse it on the next load', async () => {
  const count = () => dom.document.getElementsByTagName('*').length;
  const initial = count();
  await dom.mount(<div><DitherOrb /><DitherOrb appear={false} /></div>);
  const turn = dom.document.getElementById('orb-turn');
  expect(dom.document.querySelectorAll('#orb-turn')).toHaveLength(1);
  expect(dom.document.querySelectorAll('#orb-in')).toHaveLength(1);
  await dom.rerender(<div><DitherOrb /></div>);
  expect(dom.document.getElementById('orb-turn')).toBe(turn);
  await dom.rerender(null);
  expect(count()).toBe(initial);
  await dom.rerender(<DitherOrb />);
  expect(dom.document.getElementById('orb-turn')).toBe(turn);
  await dom.rerender(null);
  expect(count()).toBe(initial);
});

describe('Icon sprite', () => {
  test('every icon renders a single <use> referencing its lazily registered <symbol>', async () => {
    const names = Object.keys(ICON_SHAPES);
    expect(names.length).toBeGreaterThan(100);

    await dom.mount(
      <div>
        {names.map((name) => (
          <Icon key={name} name={name} size={16} />
        ))}
      </div>,
    );

    const sprite = dom.document.getElementById('dither-icon-sprite');
    expect(sprite).not.toBeNull();
    expect(sprite!.querySelectorAll('symbol').length).toBe(names.length);

    const svgs = [...dom.container.querySelectorAll('svg.icon')];
    expect(svgs.length).toBe(names.length);

    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      const svg = svgs[i];
      expect(svg.children.length).toBe(1);
      const use = svg.children[0];
      expect(use.tagName.toLowerCase()).toBe('use');
      expect(use.getAttribute('href')).toBe(`#ic-${name}`);

      const sym = dom.document.getElementById(`ic-${name}`);
      expect(sym).not.toBeNull();
      expect(sym!.getAttribute('viewBox')).toBe('0 0 24 24');
      expect(sym!.children.length).toBeGreaterThan(0);

      // Symbol inner SVG nodes must match parsing the raw shape markup directly (no rewriting or loss).
      const probe = dom.document.createElementNS('http://www.w3.org/2000/svg', 'symbol');
      probe.innerHTML = ICON_SHAPES[name];
      expect(sym!.children.length).toBe(probe.children.length);
      for (let j = 0; j < probe.children.length; j++) {
        expect(sym!.children[j].tagName).toBe(probe.children[j].tagName);
        expect(sym!.children[j].getAttribute('d')).toBe(probe.children[j].getAttribute('d'));
      }
    }
  });

  test('deduplicates symbols across repeated renders and falls back to info for unknown names', async () => {
    await dom.mount(
      <div>
        <Icon name="checks" size={13} />
        <Icon name="checks" size={18} />
        <Icon name="notARealIcon" size={16} />
      </div>,
    );

    const sprite = dom.document.getElementById('dither-icon-sprite')!;
    expect(sprite.querySelectorAll('#ic-checks').length).toBe(1);
    expect(sprite.querySelectorAll('#ic-info').length).toBe(1);
    expect(sprite.querySelectorAll('symbol').length).toBe(2);

    const uses = [...dom.container.querySelectorAll('svg.icon use')].map((u) => u.getAttribute('href'));
    expect(uses).toEqual(['#ic-checks', '#ic-checks', '#ic-info']);
  });

  test('reattaches and repopulates the sprite if removed from the document', async () => {
    await dom.mount(<Icon name="mail" />);
    expect(dom.document.getElementById('ic-mail')).not.toBeNull();

    dom.document.getElementById('dither-icon-sprite')!.remove();
    expect(dom.document.getElementById('dither-icon-sprite')).toBeNull();

    await dom.mount(<Icon name="mail" size={20} />);
    expect(dom.document.getElementById('dither-icon-sprite')).not.toBeNull();
    expect(dom.document.getElementById('ic-mail')).not.toBeNull();
  });
});
