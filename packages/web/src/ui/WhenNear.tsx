/**
 * A long section of Settings on a phone: its heading at once, the rest when the view comes near it (docs/perf.md).
 * The heading keeps its anchor, and going to a section draws them all first (Later.tsx drawLater), so what is above
 * the one gone to has its height by then.
 */
import type { ComponentType } from 'preact';
import { useLayoutEffect, useState } from 'preact/hooks';
import { phone } from '../phone.ts';
import { onDrawLater } from './Later.tsx';
import { SECTIONS } from './settingsSections.ts';
import { useSectionVisible } from './useSectionVisible.ts';

export function WhenNear({ id, of: Section }: { id: string; of: ComponentType }) {
  const { section, visible } = useSectionVisible(false, '400px 0px');
  const narrow = phone.value;
  const [asked, setAsked] = useState(!narrow);
  const shown = asked || visible;
  useLayoutEffect(() => {
    if (shown) return;
    if (!narrow) setAsked(true);
    else return onDrawLater(() => setAsked(true));
  }, [shown, narrow]);
  if (shown) return <Section />;
  return (
    <section class="set-block set-waiting" id={id} ref={section}>
      <h3>{SECTIONS.find((s) => s[2] === id)?.[0]}</h3>
    </section>
  );
}
