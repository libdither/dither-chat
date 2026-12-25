import { useEffect, useRef, useState } from 'preact/hooks';

/** Keep section anchors in the document for navigation. Start reads on first sight, and pause polls out of view. */
export function useSectionVisible(poll = false) {
  const section = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = section.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        setVisible(entry.isIntersecting);
        if (entry.isIntersecting && !poll) {
          observer.disconnect();
          break;
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [poll]);
  return { section, visible };
}
