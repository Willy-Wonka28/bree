import { describe, expect, it } from "vitest";
import { blocksOf } from "@/components/RichText";

describe("chat text", () => {
  it("stacks list lines instead of running them together", () => {
    expect(blocksOf("Three routes:\n- Low: **9.6%**\n- Mid: **7.3%**\n- High: **8.5%**")).toEqual([
      { kind: "p", text: "Three routes:" },
      { kind: "ul", items: ["Low: **9.6%**", "Mid: **7.3%**", "High: **8.5%**"] },
    ]);
  });

  it("splits a list the model ran into one line with bullets", () => {
    const blocks = blocksOf("Your 300 becomes • 145.6 USDC to Volo • 86.3 USDC to Suilend • 68.1 USDC to NAVI");
    expect(blocks).toEqual([
      { kind: "p", text: "Your 300 becomes" },
      { kind: "ul", items: ["145.6 USDC to Volo", "86.3 USDC to Suilend", "68.1 USDC to NAVI"] },
    ]);
  });
});
