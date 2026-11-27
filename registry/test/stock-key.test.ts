import { describe, it, expect } from 'vitest';
import { stockKey } from '../src/stock-key.js';

describe('stockKey', () => {
  it('ignores case, dots, dashes, slashes and spaces', () => {
    expect(stockKey('BRK.B')).toBe('BRKB');
    expect(stockKey('brk-b')).toBe('BRKB');
    expect(stockKey('BRK/B')).toBe('BRKB');
    expect(stockKey(' brk b ')).toBe('BRKB');
  });

  it('keeps share classes apart', () => {
    expect(stockKey('GOOG')).not.toBe(stockKey('GOOGL'));
  });
});
