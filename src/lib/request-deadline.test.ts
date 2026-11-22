import { describe, expect, it } from 'vitest';
import { requestDeadline } from './request-deadline';

describe('requestDeadline', () => {
  it('cuts each wait or job to the time left, and to nothing once it has passed', () => {
    let now = 1_000;
    const deadline = requestDeadline(100_000, () => now);
    // More time left than a 30 s job needs: it keeps its own limit.
    expect(deadline.clamp(30_000)).toBe(30_000);
    expect(deadline.expired()).toBe(false);
    now += 80_000;
    expect(deadline.remaining()).toBe(20_000);
    expect(deadline.clamp(30_000)).toBe(20_000);
    now += 20_000;
    expect(deadline.expired()).toBe(true);
    expect(deadline.clamp(30_000)).toBe(0);
    now += 5_000;
    expect(deadline.remaining()).toBe(0);
  });
});
