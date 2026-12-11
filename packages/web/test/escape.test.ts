/**
 * Escape is the back button of a keyboard (docs/desktop.md "Escape and back", escape.ts): what nothing else took closes
 * the top layer, or with none open leaves the page, but never from where a message is being written.
 */
import { describe, expect, test } from 'bun:test';
import { checkEscapeSource } from '../../../scripts/check-escape.ts';
import { escapeAct } from '../src/escape.ts';

const base = { handled: false, layers: 0, field: 'none' as const, canLeave: true };

describe('an Escape nothing took', () => {
  test('leaves a page with somewhere to go back to', () => {
    expect(escapeAct(base)).toBe('page');
  });
  test('stays on a list, which has nowhere to go', () => {
    expect(escapeAct({ ...base, canLeave: false })).toBe('none');
  });
  test('closes the top layer first, wherever the cursor is', () => {
    expect(escapeAct({ ...base, layers: 2 })).toBe('layer');
    expect(escapeAct({ ...base, layers: 1, field: 'text' })).toBe('layer');
  });
  test('leaves from a one-line box (search), not from where text is written', () => {
    expect(escapeAct({ ...base, field: 'line' })).toBe('page');
    expect(escapeAct({ ...base, field: 'text' })).toBe('none');
  });
});

describe('an Escape something took', () => {
  test('goes no further: no layer closed, no page left', () => {
    expect(escapeAct({ ...base, handled: true })).toBe('none');
    expect(escapeAct({ ...base, handled: true, layers: 1 })).toBe('none');
  });
});

describe('check-escape static gate', () => {
  test('checks both single-quoted and double-quoted Escape key checks', () => {
    const singleBad = `const k = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };`;
    const doubleBad = `const k = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };`;
    const doubleGood = `const k = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); close(); } };`;
    expect(checkEscapeSource('sample.tsx', singleBad)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', doubleBad)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', doubleGood)).toEqual([]);
  });

  test('requires preventDefault() on the Escape branch itself, not merely in another branch or elsewhere in the file', () => {
    const otherBranch = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
        } else if (e.key === "Escape") {
          close();
        }
      };
    `;
    const earlierIf = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Tab') e.preventDefault();
        if (e.key === 'Escape') close();
      };
    `;
    const switchOtherCase = `
      const onKey = (e: KeyboardEvent) => {
        switch (e.key) {
          case 'Enter':
            e.preventDefault();
            return;
          case "Escape":
            close();
            break;
        }
      };
    `;
    const earlyReturnBeforePrevent = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') { close(); return; }
        e.preventDefault();
      };
    `;
    const conditionalHelper = `
      const maybeStop = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault(); };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') { maybeStop(e); close(); }
      };
    `;
    expect(checkEscapeSource('sample.tsx', otherBranch)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', earlierIf)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', switchOtherCase)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', earlyReturnBeforePrevent)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', conditionalHelper)).toHaveLength(1);
  });

  test('accepts legitimate Escape branches: guard returns, fallthrough preventDefault, logical &&, switch, and unconditional helpers', () => {
    const guard = `
      const k = (e: KeyboardEvent) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        close();
      };
    `;
    const fallthrough = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key === '+') zoom();
        else if (e.key === 'Escape') clear();
        else return;
        e.preventDefault();
      };
    `;
    const logicalAnd = `const k = (e: KeyboardEvent) => e.key === "Escape" && (e.preventDefault(), close());`;
    const switchGood = `
      const onKey = (e: KeyboardEvent) => {
        switch (e.key) {
          case "Escape":
            e.preventDefault();
            close();
            break;
        }
      };
    `;
    const helperGood = `
      const stop = (e: KeyboardEvent) => { e.preventDefault(); e.stopPropagation(); };
      const onKey = (e: KeyboardEvent) => {
        if (e.key === 'Escape') { stop(e); close(); }
      };
    `;
    const annotated = `
      const onKey = (e: KeyboardEvent) => {
        // escape: intentionally lets Escape bubble
        if (e.key === "Escape") note();
      };
    `;
    expect(checkEscapeSource('sample.tsx', guard)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', fallthrough)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', logicalAnd)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', switchGood)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', helperGood)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', annotated)).toEqual([]);
  });

  test('rejects negated && guards and conditional preventDefault after a guard return', () => {
    const andGuardEnterOnly = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' && e.key !== 'Enter') return;
        if (e.key === 'Enter') {
          e.preventDefault();
          submit();
          return;
        }
        close();
      };
    `;
    const guardConditionalPrevent = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return;
        if (e.shiftKey) {
          e.preventDefault();
        }
        close();
      };
    `;
    const orGuardGood = `
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        close();
      };
    `;
    expect(checkEscapeSource('sample.tsx', andGuardEnterOnly)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', guardConditionalPrevent)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', orGuardGood)).toEqual([]);
  });

  test('follows simple local const boolean aliases for Escape checks', () => {
    const aliasGood = `
      const onKey = (e: KeyboardEvent) => {
        const isEsc = e.key === 'Escape';
        if (isEsc) {
          e.preventDefault();
          close();
        }
      };
    `;
    const aliasNegatedGuardGood = `
      const onKey = (e: KeyboardEvent) => {
        const isEsc = e.key === 'Escape';
        if (!isEsc) return;
        e.preventDefault();
        close();
      };
    `;
    const aliasBad = `
      const onKey = (e: KeyboardEvent) => {
        const isEsc = e.key === 'Escape';
        if (isEsc) {
          close();
        }
      };
    `;
    const aliasEarlyReturnBeforePrevent = `
      const onKey = (e: KeyboardEvent) => {
        const isEsc = e.key === 'Escape';
        if (isEsc) {
          close();
          return;
        }
        e.preventDefault();
      };
    `;
    const aliasShadowedBad = `
      const onKey = (e: KeyboardEvent) => {
        const isEsc = e.key === 'Escape';
        {
          const isEsc = true;
          if (isEsc) e.preventDefault();
        }
        if (isEsc) close();
      };
    `;
    expect(checkEscapeSource('sample.tsx', aliasGood)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', aliasNegatedGuardGood)).toEqual([]);
    expect(checkEscapeSource('sample.tsx', aliasBad)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', aliasEarlyReturnBeforePrevent)).toHaveLength(1);
    expect(checkEscapeSource('sample.tsx', aliasShadowedBad)).toHaveLength(1);
  });

  test('flags Escape listeners registered inside useEffect instead of useLayoutEffect', () => {
    const inUseEffect = `
      useEffect(() => {
        const k = (e: KeyboardEvent) => e.key === "Escape" && (e.preventDefault(), close());
        window.addEventListener('keydown', k);
      }, []);
    `;
    expect(checkEscapeSource('sample.tsx', inUseEffect).some((p) => p.includes('useEffect'))).toBe(true);
  });
});
