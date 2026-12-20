import { describe, expect, it } from 'vitest';
import { estimateFeeCents, formatCents } from './api';

describe('FinCore Web money utilities', () => {
  it('formats simulated balances accurately across currencies', () => {
    expect(formatCents(500000, 'USD')).toBe('$5,000.00');
    expect(formatCents(12505, 'EUR')).toBe('€125.05');
    expect(formatCents(-450, 'USD')).toBe('-$4.50');
  });

  it('estimates transfer fee with min/max bounds and banker rounding', () => {
    expect(estimateFeeCents(500)).toBe(10);
    expect(estimateFeeCents(5000)).toBe(12); // $0.125 -> $0.12 ROUND_HALF_EVEN
    expect(estimateFeeCents(2000000)).toBe(2500);
  });
});
