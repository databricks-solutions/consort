import { describe, it, expect } from "vitest";
import { runFeatureLanes, type FeatureLaneSpec } from "../../consort/experiment/feature-lane-coordinator";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function specs(count: number, prefix = "f"): FeatureLaneSpec[] {
  return Array.from({ length: count }, (_, i) => ({
    featureId: `${prefix}${i + 1}`,
    featureBranch: `feature-${prefix}${i + 1}`,
  }));
}

describe("runFeatureLanes", () => {
  it("runs every feature and produces one outcome per feature", async () => {
    const { results } = await runFeatureLanes({
      features: specs(3),
      cap: 2,
      driveInLane: async (spec) => {
        await sleep(5);
        return;
      },
    });
    expect(results).toHaveLength(3);
    expect(new Set(results.map((r) => r.featureId))).toEqual(
      new Set(["f1", "f2", "f3"])
    );
    for (const r of results) {
      expect(r.ok).toBe(true);
      expect(r.error).toBeUndefined();
    }
  });

  it("honors the concurrency cap (peak_in_flight <= cap)", async () => {
    let observedPeak = 0;
    let inFlight = 0;
    const { peakInFlight } = await runFeatureLanes({
      features: specs(6),
      cap: 2,
      driveInLane: async () => {
        inFlight++;
        if (inFlight > observedPeak) observedPeak = inFlight;
        await sleep(20);
        inFlight--;
      },
    });
    expect(observedPeak).toBeLessThanOrEqual(2);
    expect(peakInFlight).toBeLessThanOrEqual(2);
    expect(peakInFlight).toBeGreaterThanOrEqual(1); // proves it runs
  });

  it("failure in one feature does not abort the others", async () => {
    const { results } = await runFeatureLanes({
      features: specs(4),
      cap: 2,
      driveInLane: async (spec) => {
        if (spec.featureId === "f2") throw new Error("boom on f2");
        await sleep(5);
      },
    });
    expect(results).toHaveLength(4);
    const byId = Object.fromEntries(results.map((r) => [r.featureId, r]));
    expect(byId["f1"].ok).toBe(true);
    expect(byId["f2"].ok).toBe(false);
    expect(byId["f2"].error).toContain("boom on f2");
    expect(byId["f3"].ok).toBe(true);
    expect(byId["f4"].ok).toBe(true);
  });

  it("each result carries outcome (ok, error) and aggregates timing", async () => {
    const { results, durationMs } = await runFeatureLanes({
      features: specs(2),
      cap: 2,
      driveInLane: async () => {
        await sleep(10);
      },
    });
    for (const r of results) {
      expect(typeof r.ok).toBe("boolean");
      expect(r.ok).toBe(true);
      expect(r.error).toBeUndefined();
    }
    expect(durationMs).toBeGreaterThanOrEqual(0);
  });

  it("empty feature list returns empty results without invoking driveInLane", async () => {
    let invoked = false;
    const { results, peakInFlight } = await runFeatureLanes({
      features: [],
      cap: 2,
      driveInLane: async () => {
        invoked = true;
      },
    });
    expect(results).toEqual([]);
    expect(peakInFlight).toBe(0);
    expect(invoked).toBe(false);
  });

  it("cap=1 forces sequential execution (peak_in_flight === 1)", async () => {
    const { peakInFlight } = await runFeatureLanes({
      features: specs(3),
      cap: 1,
      driveInLane: async () => {
        await sleep(5);
      },
    });
    expect(peakInFlight).toBe(1);
  });

  it("rejects cap < 1", async () => {
    await expect(
      runFeatureLanes({
        features: specs(2),
        cap: 0,
        driveInLane: async () => {
          /* */
        },
      })
    ).rejects.toThrow(/cap must be >= 1/);
  });

  it("default cap is 2", async () => {
    const { peakInFlight } = await runFeatureLanes({
      features: specs(4),
      // cap omitted, should default to 2
      driveInLane: async () => {
        await sleep(5);
      },
    });
    expect(peakInFlight).toBeLessThanOrEqual(2);
  });

  it("feature spec is passed to driveInLane", async () => {
    const seenSpecs: FeatureLaneSpec[] = [];
    await runFeatureLanes({
      features: [
        { featureId: "feature1", featureBranch: "feature-feature1" },
        { featureId: "feature2", featureBranch: "feature-feature2" },
      ],
      cap: 2,
      driveInLane: async (spec) => {
        seenSpecs.push(spec);
      },
    });
    expect(seenSpecs).toHaveLength(2);
    const byId = Object.fromEntries(seenSpecs.map((s) => [s.featureId, s]));
    expect(byId["feature1"].featureBranch).toBe("feature-feature1");
    expect(byId["feature2"].featureBranch).toBe("feature-feature2");
  });

  it("multiple failures are all recorded", async () => {
    const { results } = await runFeatureLanes({
      features: specs(5),
      cap: 3,
      driveInLane: async (spec) => {
        if (spec.featureId === "f1" || spec.featureId === "f3") {
          throw new Error(`failed ${spec.featureId}`);
        }
        await sleep(5);
      },
    });
    const failed = results.filter((r) => !r.ok);
    expect(failed).toHaveLength(2);
    expect(new Set(failed.map((r) => r.featureId))).toEqual(
      new Set(["f1", "f3"])
    );
  });
});
