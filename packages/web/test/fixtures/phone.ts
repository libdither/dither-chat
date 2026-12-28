/**
 * The one mock of src/phone.ts for the tests that need one (menu-toggle.test.ts, safety.test.ts). Bun's module mocks
 * are the whole process's, and the first test file to mock phone.ts fixes what it exports for the rest: so every such
 * test uses this complete typed mock, which exports everything src/phone.ts exports (including Sheet.tsx's slideAway
 * and useSheetDrag).
 */
import { computed, signal } from '@preact/signals';
import {
  blockingEntryCount,
  closeTopEntry,
  dropEntry,
  entryCount,
  isTopEntry,
  leaveEntry,
  pushEntry,
  pushTransient,
  takeOverEntries,
  targetInTopEntry,
  useStackEntry,
  useTransientEntry,
} from '../../src/overlayStack.ts';

const phone = signal(false);
const touchOnly = signal(false);
const appKeyboard = signal(false);
const imeHeight = signal(0);
const panelOpen = signal(false);
const panelShown = signal(0);
const panelLift = signal(0);
const panelBelow = signal(0);
const keyboardPutAway = signal(0);
const coarsePointer = signal(false);

export const phoneMock = (): typeof import('../../src/phone.ts') => ({
  phone,
  touchOnly,
  coarsePointer,
  reducedMotion: () => false,
  haptic: () => {},
  pushLayer: pushEntry,
  pushOverlay: pushTransient,
  dropLayer: dropEntry,
  takeOverLayers: takeOverEntries,
  leaveLayerEntry: leaveEntry,
  layerCount: entryCount,
  blockingLayerCount: blockingEntryCount,
  isTopLayer: isTopEntry,
  targetInTopLayer: targetInTopEntry,
  closeTopLayer: closeTopEntry,
  useLayer: useStackEntry,
  useOverlay: useTransientEntry,
  appKeyboard,
  imeHeight,
  panelOpen,
  panelShown,
  panelThere: computed(() => panelOpen.value || panelShown.value > 0),
  panelLift,
  panelBelow,
  keyboardPutAway,
  keyboardShown: () => imeHeight.peek() > 0,
  roomOverKeyboard: () => imeHeight.peek() > 0,
  typesIn: (el): el is HTMLElement => !!el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && (el as HTMLInputElement).type !== 'button')),
  panelHeight: () => 0,
  openPanel: () => {},
  closePanel: () => {},
  onIme: () => {},
  keepKeyboardRoom: () => {},
  trackViewport: () => {},
  useSheetDrag: () => {},
  slideAway: (_panel, done) => done(),
});
