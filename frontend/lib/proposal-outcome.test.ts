import { describe, expect, it } from "vitest";

import {
  executionOutcomeBanner,
  ruleOutcomeBanner,
} from "./proposal-outcome";

describe("executionOutcomeBanner", () => {
  const baseProposal = { symbol: "AAPL", side: "buy", qty: 5 };

  it.each([
    "rejected",
    "blocked",
    "error",
    "failed",
    "expired",
    "forbidden",
    "hash_mismatch",
  ])(
    "never renders green success for failure status '%s' even when execution_mode is paper",
    (status) => {
      const out = executionOutcomeBanner({
        status,
        execution_mode: "paper",
        execution_id: "exec_123",
        proposal: baseProposal,
        message: `order ${status}`,
      });
      expect(out.variant).toBe("rejected");
      expect(out.description).toContain("Execution ID: exec_123.");
    },
  );

  it("treats result.error as rejected even if status looks successful", () => {
    const out = executionOutcomeBanner({
      status: "submitted",
      execution_mode: "paper",
      error: "Broker timeout",
      proposal: baseProposal,
    });
    expect(out.variant).toBe("rejected");
    expect(out.description).toContain("Broker timeout");
  });

  it("treats isError=true as rejected even without result.error", () => {
    const out = executionOutcomeBanner(
      {
        status: "submitted",
        execution_mode: "paper",
        proposal: baseProposal,
      },
      true,
    );
    expect(out.variant).toBe("rejected");
  });

  it("treats unrecognized or missing status as rejected (never green fallback)", () => {
    const unknown = executionOutcomeBanner({
      status: "pending_unknown",
      execution_mode: "paper",
      proposal: baseProposal,
    });
    expect(unknown.variant).toBe("rejected");

    const empty = executionOutcomeBanner({ execution_mode: "paper" });
    expect(empty.variant).toBe("rejected");
  });

  it.each(["submitted", "executed", "filled"])(
    "renders green success only for '%s'",
    (status) => {
      const out = executionOutcomeBanner({
        status,
        execution_mode: "paper",
        proposal: baseProposal,
      });
      expect(out.variant).toBe("success");
      expect(out.title).toBe("Submitted to Alpaca paper");
      expect(out.description).toContain("BUY 5 AAPL");
    },
  );

  it("renders dry_run only when status is dry_run", () => {
    const dry = executionOutcomeBanner({
      status: "dry_run",
      execution_mode: "dry_run",
      proposal: baseProposal,
    });
    expect(dry.variant).toBe("dry_run");

    const failedDry = executionOutcomeBanner({
      status: "failed",
      execution_mode: "dry_run",
      proposal: baseProposal,
    });
    expect(failedDry.variant).toBe("rejected");
  });
});

describe("ruleOutcomeBanner", () => {
  it.each(["rejected", "error", "failed", "blocked", "forbidden"])(
    "renders rejected for failure status '%s' instead of green Armed",
    (status) => {
      const out = ruleOutcomeBanner(
        { status, rule_name: "SPY dip", enabled: true },
        "SPY dip",
      );
      expect(out.variant).toBe("rejected");
      expect(out.title).toBe("Could not arm alert rule");
    },
  );

  it("renders rejected when enabled is false (trade-action rule force-disabled)", () => {
    const out = ruleOutcomeBanner(
      { status: "created", rule_name: "Auto dip", enabled: false },
      "Auto dip",
    );
    expect(out.variant).toBe("rejected");
    expect(out.title).toBe("Saved, not armed: Auto dip");
  });

  it("renders green Armed when rule succeeds and is enabled", () => {
    const out = ruleOutcomeBanner(
      { status: "armed", rule_name: "NVDA breakout", enabled: true },
      "NVDA breakout",
    );
    expect(out.variant).toBe("success");
    expect(out.title).toBe("Armed: NVDA breakout");
  });
});
