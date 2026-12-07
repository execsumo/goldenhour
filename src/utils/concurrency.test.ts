import { describe, it, expect } from 'vitest';
import { createConcurrencyLimiter } from './concurrency';

/** Flush microtasks and any pending macrotasks so promise chains settle. */
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('createConcurrencyLimiter', () => {
  it('rejects invalid limits', () => {
    expect(() => createConcurrencyLimiter(0)).toThrow(/positive integer/);
    expect(() => createConcurrencyLimiter(-1)).toThrow(/positive integer/);
    expect(() => createConcurrencyLimiter(1.5)).toThrow(/positive integer/);
    expect(() => createConcurrencyLimiter(NaN)).toThrow(/positive integer/);
  });

  it('never exceeds the limit and wakes waiters FIFO', async () => {
    const acquire = createConcurrencyLimiter(2);
    const started: number[] = [];
    const releases: Array<() => void> = [];

    const task = (id: number) =>
      acquire().then((release) => {
        started.push(id);
        releases.push(release);
      });

    const all = [0, 1, 2, 3, 4].map(task);
    await tick();
    expect(started).toEqual([0, 1]); // only two slots are open

    releases.shift()!();
    await tick();
    expect(started).toEqual([0, 1, 2]); // FIFO: 2 wakes next

    releases.shift()!();
    await tick();
    expect(started).toEqual([0, 1, 2, 3]);

    releases.shift()!();
    await tick();
    expect(started).toEqual([0, 1, 2, 3, 4]);

    await Promise.all(all);
  });

  it('serializes completely with limit 1', async () => {
    const acquire = createConcurrencyLimiter(1);
    let active = 0;
    let maxActive = 0;
    let totalReleased = 0;
    const releases: Array<() => void> = [];

    const task = () =>
      acquire().then((release) => {
        active++;
        maxActive = Math.max(maxActive, active);
        // Wrap the release so the test's counter drops when the slot is freed.
        releases.push(() => {
          totalReleased++;
          active--;
          release();
        });
      });

    const all = Array.from({ length: 3 }, task);
    await tick();
    expect(maxActive).toBe(1);
    expect(releases.length).toBe(1);

    for (let i = 0; i < 3; i++) {
      releases.shift()!();
      await tick();
      expect(maxActive).toBe(1); // never two at once
    }
    await Promise.all(all);
    expect(totalReleased).toBe(3);
    expect(releases.length).toBe(0); // fully drained
  });

  it('makes release idempotent — a double release must not corrupt the count', async () => {
    const acquire = createConcurrencyLimiter(1);
    const first = await acquire();
    first();
    first(); // a second release must not decrement below zero

    const second = await acquire();
    const third = acquire(); // must wait: the slot is held by `second`
    let thirdStarted = false;
    third.then(() => {
      thirdStarted = true;
    });
    await tick();
    expect(thirdStarted).toBe(false);

    second();
    await tick();
    expect(thirdStarted).toBe(true);
  });
});