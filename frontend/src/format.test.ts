import { describe, expect, it } from "vitest";
import { isUnreachable, otherReplica, pickReplica } from "./api/client";
import { ago, money, remaining, shortId } from "./format";

describe("format", () => {
  it("formats money from cents", () => {
    expect(money(123456)).toBe("$1,234.56");
  });
  it("counts down to a deadline", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    expect(remaining("2026-01-01T00:04:05Z", now)).toBe("4m 05s");
    expect(remaining("2026-01-01T00:00:09.2Z", now)).toBe("10s");
    expect(remaining("2025-12-31T23:59:59Z", now)).toBe("expired");
  });
  it("describes elapsed time", () => {
    const now = Date.parse("2026-01-01T01:00:00Z");
    expect(ago("2026-01-01T00:59:30Z", now)).toBe("30s ago");
    expect(ago("2026-01-01T00:00:00Z", now)).toBe("1h ago");
  });
  it("shortens ids", () => {
    expect(shortId("0f7c2a9e-1111-2222")).toBe("0f7c2a9e");
  });
});

describe("routing", () => {
  it("alternates replicas in round-robin mode and pins otherwise", () => {
    const a = pickReplica("round-robin");
    expect(pickReplica("round-robin")).toBe(otherReplica(a));
    expect(pickReplica("api2")).toBe("api2");
  });
  it("only fails over when the replica itself is unreachable", () => {
    expect([0, 502, 503, 504].every(isUnreachable)).toBe(true);
    expect([200, 201, 202, 402, 404, 409, 422, 500].some(isUnreachable)).toBe(false);
  });
});
