/**
 * Shared by matchMedia and the CSS aliases in vite.config.ts. A small mouse window still has desktop
 * controls. Leave room for a landscape phone, without switching layouts when its keyboard changes height.
 * Pane fit is independent (panes.ts and container queries).
 */
export function layoutMedia(staticDemo: boolean) {
  const coarse = '(pointer: coarse)';
  const touchOnly = `(hover: none) and ${coarse}`;
  // Only in the static PR comparison. Both frames share the host's pointer, but its Phone preset
  // explicitly simulates a touch device. A live app never infers touch from a small window.
  if (staticDemo) {
    const preset = '(max-width: 480px)';
    return { phone: preset, coarse: preset, touchOnly: preset };
  }
  return { phone: `${touchOnly} and (max-width: 960px)`, coarse, touchOnly };
}
