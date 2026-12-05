/** Search filter chip popover horizontal anchoring and clamping (searchpop.ts). */
import { describe, expect, test } from 'bun:test';
import { chipPopLeft } from '../src/searchpop.ts';

describe('chipPopLeft', () => {
  test('anchors left-aligned chips under the clicked chip when there is room', () => {
    expect(chipPopLeft({ chipLeft: 16, chipRight: 84, barWidth: 1000, popWidth: 320 })).toBe(16);
    expect(chipPopLeft({ chipLeft: 210, chipRight: 274, barWidth: 1000, popWidth: 320 })).toBe(210);
  });

  test('clamps left-aligned chips inside the bar when near the right or left edge', () => {
    // 740 + 320 > 1000 - 16 -> clamped to 1000 - 16 - 320 = 664
    expect(chipPopLeft({ chipLeft: 740, chipRight: 810, barWidth: 1000, popWidth: 320 })).toBe(664);
    // Scrolled partially past the left padding -> clamped to pad
    expect(chipPopLeft({ chipLeft: -24, chipRight: 40, barWidth: 1000, popWidth: 320 })).toBe(16);
  });

  test('right-aligns the Sort chip popover to the chip right edge', () => {
    // Sort sits at the right edge of a 1000px bar (chipRight = 984) -> 984 - 320 = 664
    expect(chipPopLeft({ chipLeft: 840, chipRight: 984, barWidth: 1000, popWidth: 320, alignRight: true })).toBe(664);
    // Sort slightly inset (chipRight = 900) -> 900 - 320 = 580
    expect(chipPopLeft({ chipLeft: 760, chipRight: 900, barWidth: 1000, popWidth: 320, alignRight: true })).toBe(580);
  });

  test('stays inside narrow phone viewports without negative or overflowing offsets', () => {
    // 390px phone with 320px popover: valid range [16, 54]
    expect(chipPopLeft({ chipLeft: 260, chipRight: 374, barWidth: 390, popWidth: 320, alignRight: true })).toBe(54);
    expect(chipPopLeft({ chipLeft: 220, chipRight: 290, barWidth: 390, popWidth: 320 })).toBe(54);
    // 320px narrow screen where popWidth = calc(100% - 32px) = 288
    expect(chipPopLeft({ chipLeft: 180, chipRight: 304, barWidth: 320, popWidth: 288, alignRight: true })).toBe(16);
  });

  test('rounds fractional coordinates and respects custom horizontal padding', () => {
    expect(chipPopLeft({ chipLeft: 148.6, chipRight: 210.2, barWidth: 900, popWidth: 320, pad: 12 })).toBe(149);
    expect(chipPopLeft({ chipLeft: 800, chipRight: 888, barWidth: 900, popWidth: 320, pad: 12, alignRight: true })).toBe(568);
  });
});
