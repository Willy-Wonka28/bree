import { describe, expect, it } from "vitest";
import { readIntent } from "@/lib/flow";

describe("readIntent", () => {
  it("picks a route with an amount from the chip", () => {
    expect(readIntent("Put 500 USDC in low risk", false)).toEqual({ kind: "pick", risk: "low", units: 500_00 });
  });

  it("picks a route without an amount", () => {
    expect(readIntent("I want the high risk route", false)).toEqual({ kind: "pick", risk: "high", units: null });
    expect(readIntent("let's go with medium", false)).toEqual({ kind: "pick", risk: "mid", units: null });
  });

  it("questions go to the model", () => {
    expect(readIntent("Why is mid riskier?", false).kind).toBe("ask");
    expect(readIntent("What could liquidate high risk?", false).kind).toBe("ask");
    expect(readIntent("what if I put 500 in low?", true).kind).toBe("ask");
  });

  it("a bare amount is the capital only while Bree is waiting for one", () => {
    expect(readIntent("500", true)).toEqual({ kind: "amount", units: 500_00 });
    expect(readIntent("$1,200 usdc", true)).toEqual({ kind: "amount", units: 1200_00 });
    expect(readIntent("500", false).kind).toBe("ask");
    expect(readIntent("tell me a joke about 500 frogs", true).kind).toBe("ask");
  });
});
