"use client";

import { makeAssistantToolUI } from "@assistant-ui/react";
import { CheckCircle2Icon, Loader2Icon, XCircleIcon } from "lucide-react";

import { OrderProposalCard } from "@/components/agents/order-proposal-card";
import {
  executionOutcomeBanner,
  type OrderProposalArgs as ProposalArgs,
  type OrderProposalResult as ProposalResult,
} from "@/lib/proposal-outcome";
import { cn } from "@/lib/utils";

export { executionOutcomeBanner };

function isProposalResult(value: unknown): value is ProposalResult {
  return typeof value === "object" && value !== null;
}

function ProposalStatusBanner({
  variant,
  title,
  description,
  className,
}: {
  variant: "success" | "rejected" | "processing" | "dry_run";
  title: string;
  description?: string;
  className?: string;
}) {
  const Icon =
    variant === "success"
      ? CheckCircle2Icon
      : variant === "rejected"
        ? XCircleIcon
        : Loader2Icon;

  return (
    <div
      className={cn(
        "my-2 rounded-lg border p-3 text-sm",
        variant === "success" &&
          "border-[var(--c-green)]/40 bg-[var(--c-green-bg)]/10 text-[var(--c-green)]",
        variant === "dry_run" &&
          "border-[var(--fg-dim)]/30 bg-[var(--bg-raised)] text-foreground",
        variant === "rejected" &&
          "border-destructive/40 bg-destructive/10 text-destructive",
        variant === "processing" &&
          "border-[var(--c-accent)]/40 bg-[var(--c-accent-soft)] text-foreground",
        className,
      )}
    >
      <div className="flex items-start gap-2">
        <Icon
          className={cn(
            "mt-0.5 size-4 shrink-0",
            variant === "processing" && "animate-spin",
          )}
        />
        <div className="min-w-0 space-y-1">
          <p className="font-medium">{title}</p>
          {description ? (
            <p className="text-xs leading-relaxed opacity-90">{description}</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

export const ProposeOrderToolUI = makeAssistantToolUI<ProposalArgs, ProposalResult>(
  {
    toolName: "propose_order",
    display: "standalone",
    render: ({
      args,
      result,
      isError,
      status,
      approval,
      respondToApproval,
    }) => {
      const pendingApproval =
        approval?.id != null &&
        approval.approved === undefined &&
        approval.resolution === undefined;

      if (pendingApproval) {
        return (
          <OrderProposalCard
            input={args}
            symbol={args.symbol}
            side={args.side}
            approvalId={approval.id}
            onApprove={() => respondToApproval({ approved: true })}
            onReject={() =>
              respondToApproval({
                approved: false,
                reason: "User rejected order proposal",
              })
            }
          />
        );
      }

      if (approval?.approved === false || approval?.resolution === "cancelled") {
        return (
          <ProposalStatusBanner
            variant="rejected"
            title="Order proposal cancelled"
            description="No order was recorded or sent to your broker."
          />
        );
      }

      if (approval?.approved === true && !result && status?.type === "running") {
        return (
          <ProposalStatusBanner
            variant="processing"
            title="Recording your approval…"
            description="Submitting through the execution service."
          />
        );
      }

      if (result && isProposalResult(result)) {
        const outcome = executionOutcomeBanner(result, Boolean(isError));
        return (
          <ProposalStatusBanner
            variant={outcome.variant}
            title={outcome.title}
            description={outcome.description}
          />
        );
      }

      return null;
    },
  },
);
