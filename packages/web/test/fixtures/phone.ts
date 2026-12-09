/**
 * The one mock of src/phone.ts for the tests that need one (menu-toggle.test.ts, safety.test.ts). Bun's module mocks
 * are the whole process's, and the first test file to mock phone.ts fixes what it exports for the rest: so every such
 * test uses this complete typed mock, which exports everything src/phone.ts exports (including Sheet.tsx's slideAway
 * and useSheetDrag).
 */
import { signal } from '@preact/signals';

const phone = signal(false);
const touchOnly = signal(false);
const appKeyboard = signal(false);
const imeHeight = signal(0);
const panelOpen = signal(false);
const panelShown = signal(0);
const panelLift = signal(0);

export const phoneMock = (): typeof import('../../src/phone.ts') => ({
  phone,
  touchOnly,
  reducedMotion: () => false,
  haptic: () => {},
  pushLayer: () => 0,
  dropLayer: () => {},
  takeOverLayers: () => false,
  leaveLayerEntry: () => {},
  layerCount: () => 0,
  useLayer: () => {},
  appKeyboard,
  imeHeight,
  panelOpen,
  panelShown,
  panelLift,
  panelHeight: () => 0,
  openPanel: () => {},
  closePanel: () => {},
  onIme: () => {},
  keepKeyboardRoom: () => {},
  trackViewport: () => {},
  useSheetDrag: () => {},
  slideAway: (_panel, done) => done(),
});
