import { describe, it, expect } from "vitest";
import { resolverFromRemedy } from "./derive";

describe("resolverFromRemedy (the kit's reopen remedy names the owner)", () => {
  it("reads the --from role a spec-defect raise recommends", () => {
    const reason =
      "The failing test/NFR for AC3 is a SPEC-DEFECT (the test is wrong, not the code) — revise it in the design lane. " +
      "Recommended: reopen this story from the test-strategist (consort-reopen-story --from test-strategist), re-author, and rebuild.";
    expect(resolverFromRemedy(reason)).toBe("test-strategist");
  });

  it("ignores a --from that is not a role, and a reason with no remedy", () => {
    expect(resolverFromRemedy("consort-reopen-story --from somewhere")).toBeNull();
    expect(resolverFromRemedy("GREEN verify failed")).toBeNull();
    expect(resolverFromRemedy(null)).toBeNull();
  });
});
