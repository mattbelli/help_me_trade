export type OrderProposalArgs = {
  symbol?: string;
  side?: string;
  qty?: number;
  order_type?: string;
  limit_price?: number;
  asset_class?: string;
  occ_symbol?: string;
  option_underlying?: string;
  option_expiration?: string;
  option_strike?: number;
  option_right?: string;
  multiplier?: number;
  held_qty?: number;
};

export type OrderProposalResult = {
  status?: string;
  execution_mode?: string;
  execution_id?: string;
  proposal?: OrderProposalArgs;
  message?: string;
  error?: string;
};

export type RuleProposalResult = {
  status?: string;
  rule_id?: string;
  rule_name?: string;
  enabled?: boolean;
  summary?: string;
  message?: string;
  error?: string;
};

const ORDER_FAILURE_STATUSES = new Set([
  "rejected",
  "blocked",
  "error",
  "failed",
  "expired",
  "forbidden",
  "hash_mismatch",
]);

const ORDER_SUCCESS_STATUSES = new Set(["submitted", "executed", "filled"]);

const RULE_FAILURE_STATUSES = new Set([
  "rejected",
  "error",
  "failed",
  "blocked",
  "forbidden",
]);

export function executionOutcomeBanner(
  result: OrderProposalResult,
  isError = false,
): {
  variant: "success" | "rejected" | "dry_run";
  title: string;
  description: string;
} {
  const proposal = result.proposal;
  const side = (proposal?.side ?? "buy").toUpperCase();
  const qty = proposal?.qty ?? "—";
  const symbol = proposal?.symbol ?? "—";
  const isOption =
    proposal?.asset_class === "us_option" || proposal?.occ_symbol != null;
  const label = isOption
    ? `${side} ${qty} ${proposal?.option_underlying ?? symbol} ${proposal?.option_right === "C" ? "call" : proposal?.option_right === "P" ? "put" : "option"} contract(s)`
    : `${side} ${qty} ${symbol}`;
  const execId = result.execution_id;
  const trace = execId ? ` Execution ID: ${execId}.` : "";
  const status = (result.status ?? "").toLowerCase();

  if (isError || Boolean(result.error) || ORDER_FAILURE_STATUSES.has(status)) {
    const title =
      status === "blocked"
        ? "Order blocked"
        : status === "expired"
          ? "Proposal expired"
          : status === "forbidden"
            ? "Order forbidden"
            : status === "failed" || status === "error"
              ? "Order failed"
              : status === "hash_mismatch"
                ? "Proposal mismatch"
                : "Order rejected";
    const detail =
      result.error ??
      result.message ??
      (status ? `Order ${status}.` : "Order was not submitted.");
    return {
      variant: "rejected",
      title,
      description: `${detail}${trace}`,
    };
  }

  if (ORDER_SUCCESS_STATUSES.has(status)) {
    return {
      variant: "success",
      title: "Submitted to Alpaca paper",
      description: `${label} sent to Alpaca paper account.${trace}`,
    };
  }

  if (status === "dry_run") {
    return {
      variant: "dry_run",
      title: "DRY RUN — no order placed",
      description:
        result.message ??
        `Would ${label} — logged only, not sent to broker.${trace}`,
    };
  }

  return {
    variant: "rejected",
    title: status
      ? `Order not submitted (${result.status})`
      : "Order status unknown",
    description:
      (result.message ??
        "Unrecognized execution outcome — verify broker orders before retrying.") +
      trace,
  };
}

export function ruleOutcomeBanner(
  result: RuleProposalResult,
  fallbackName?: string,
  isError = false,
): {
  variant: "success" | "rejected";
  title: string;
  description: string;
} {
  const status = (result.status ?? "").toLowerCase();
  if (isError || Boolean(result.error) || RULE_FAILURE_STATUSES.has(status)) {
    return {
      variant: "rejected",
      title: "Could not arm alert rule",
      description:
        result.error ??
        result.message ??
        (status
          ? `Rule request ${status}.`
          : "The create_rule tool returned an error."),
    };
  }

  const name = result.rule_name ?? fallbackName ?? "Alert rule";
  // A trade-action rule is force-disabled at creation (db/ai_tables.py).
  // Never paint that green "Armed" — nothing is watching until the user
  // enables it himself.
  const armed = result.enabled !== false;

  return {
    variant: armed ? "success" : "rejected",
    title: armed ? `Armed: ${name}` : `Saved, not armed: ${name}`,
    description:
      result.message ??
      result.summary ??
      (armed
        ? "Rule saved and enabled — the signal scan will evaluate it."
        : "Rule saved but DISABLED — enable it yourself to start watching."),
  };
}
