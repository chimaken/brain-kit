import { ApprovalCard, Callout, DiffBlock } from "@schlessera/brain-ui-kit";
import type { PolicyChangeReview } from "@schlessera/brain-ui-sdk/tool-contracts";

/**
 * The exact review of one Settings policy proposal (Settings › Apify #3163,
 * Settings › Google #4218): the rationale, what it changes, the exact diff
 * and its base. Approve is the only confirmation; nothing changes until the
 * owner approves. `marker` names the section, as `data-<marker>-review`, so
 * its container can move focus into the review when it appears.
 */
export function PolicyProposalReview({
  marker,
  review,
  deciding,
  onApprove,
  onDecline,
}: {
  marker: "apify" | "google";
  review: PolicyChangeReview;
  deciding: boolean;
  onApprove(): void;
  onDecline(): void;
}) {
  return (
    <div
      data-approval-card
      {...{ [`data-${marker}-review`]: "" }}
      role="group"
      aria-label="Policy change proposed"
      tabIndex={-1}
      className="outline-none"
    >
      <ApprovalCard
        tool="Policy change proposed"
        target={review.path}
        badge="Review policy"
        wrapHeader
        wrapActions
        diff=""
        risk=""
        allowLabel={deciding ? "Writing…" : "Approve and write"}
        denyLabel="Decline"
        onAllow={deciding ? undefined : onApprove}
        onDeny={deciding ? undefined : onDecline}
      >
        <blockquote className="text-sm">{review.rationale}</blockquote>
        <p className="text-xs">
          Changed: {review.sections.join(", ")}. This is the only confirmation; nothing changes
          until you approve.
        </p>
        <div
          className="max-h-60 min-w-0 overflow-auto"
          tabIndex={0}
          role="region"
          aria-label="Exact policy diff"
        >
          <DiffBlock tinted variant="inset" text={review.frontmatterDiff} />
        </div>
        <p className="font-mono text-xs">Base: {review.baseHash ?? "no policy file"}</p>
        {review.warnings.map((warning) => (
          <Callout key={warning} tone="gold" text={warning} />
        ))}
      </ApprovalCard>
    </div>
  );
}
