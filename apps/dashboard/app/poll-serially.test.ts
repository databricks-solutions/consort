import { describe, it, expect, vi, afterEach } from "vitest";
import { pollSerially } from "./poll-serially";

afterEach(() => vi.useRealTimers());

describe("pollSerially (no overlapping requests)", () => {
  it("never starts a pull while the previous one is in flight, however slow the server is", async () => {
    vi.useFakeTimers();
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const pull = () => {
      calls++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // A response slower than the interval (the saturated dev server).
      return new Promise<void>((r) => setTimeout(() => {
        inFlight--;
        r();
      }, 5000));
    };
    const stop = pollSerially(pull, 1000);
    await vi.advanceTimersByTimeAsync(20_000);
    stop();
    expect(maxInFlight).toBe(1);
    // 6s per cycle (5s response + 1s wait) over 20s: 4 pulls, not the 20 a setInterval would fire.
    expect(calls).toBe(4);
  });

  it("keeps polling after a failed pull, and stops when stopped", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const stop = pollSerially(async () => {
      calls++;
      throw new Error("network");
    }, 1000);
    await vi.advanceTimersByTimeAsync(3_500);
    expect(calls).toBe(4);
    stop();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toBe(4);
  });
});
