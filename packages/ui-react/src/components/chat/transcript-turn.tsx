import { Chip, Disclosure, MessageBubble, SpokenTurn, StatusDot } from "@schlessera/brain-ui-kit";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils.js";

/**
 * The pieces of one transcript turn that are pure presentation (S7, the
 * `chat` directory). `MessageBubble` in `message-bubble.tsx` stays the
 * memoized container that reads the message, groups its parts and routes
 * the tool timelines, ask cards and markdown; these draw the frame around
 * them on the kit.
 *
 * A user turn is the design's tucked bubble (kit `MessageBubble role="user"`,
 * right-aligned, one corner cut); a brain turn has no bubble — "the answer is
 * the page" — and the kit's decorative action row is off, because the app's
 * share menu is real and sits under the last text block. The thinking blurb
 * is a kit `Disclosure` whose summary says what is hidden ("Thought for ~N
 * tokens"), controlled by the container so it can auto-collapse when the
 * stream ends. A user turn that came in by voice is the kit's `SpokenTurn`,
 * whose inline amber mic replaces the old header badge; a typed or legacy turn
 * stays a plain bubble.
 */
interface TurnHeaderProps {
  who: string;
  /** Mono time, already formatted. Absent prints no time (a turn shell the host has not timed). */
  when?: string;
  /** Explicit effort provenance, already formatted; defaults leave this absent. */
  effort?: string;
  tone: "user" | "brain" | "neutral";
}

export function TurnHeader(p: TurnHeaderProps) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span
        className={cn(
          "select-none font-[family-name:var(--font-mono)] text-xs font-semibold uppercase tracking-widest",
          p.tone === "neutral"
            ? "text-muted-foreground"
            : p.tone === "user"
              ? "text-primary"
              : "text-accent",
        )}
      >
        {p.who}
      </span>
      {p.effort && (
        <span className="font-[family-name:var(--font-mono)] text-[10px] text-[var(--bk-amber-ink)]">
          {p.effort}
        </span>
      )}
      <div className="h-px flex-1 bg-border/40" />
      {p.when !== undefined && (
        <span
          data-turn-time=""
          className="shrink-0 font-[family-name:var(--font-mono)] text-[10px] text-muted-foreground"
        >
          {p.when}
        </span>
      )}
    </div>
  );
}

/** The user's bubble: attachments above the text, both the container's. A
 * spoken turn carries the mic mark first, so its words lead. */
export function UserTurn({ children, spoken = false }: { children: ReactNode; spoken?: boolean }) {
  if (spoken) return <SpokenTurn speaker="you">{children}</SpokenTurn>;
  return (
    <MessageBubble role="user" text="">
      <div className="space-y-2 text-left">{children}</div>
    </MessageBubble>
  );
}

/** A resumed message knows only how many images it carried. */
export function AttachmentCount({ count }: { count: number }) {
  return (
    <Chip
      label={`${count} image${count === 1 ? "" : "s"}`}
      icon="image"
      variant="outline"
      tone="neutral"
      mono={false}
    />
  );
}

interface ThinkingBlockProps {
  content: ReactNode;
  /** Roughly how much was thought; the collapsed summary's number. */
  chars: number;
  streaming: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ThinkingBlock(p: ThinkingBlockProps) {
  if (p.streaming) {
    return (
      <div className="rounded-lg bg-surface/50 px-4 py-3">
        <div className="font-[family-name:var(--font-mono)] text-xs italic leading-relaxed text-muted-foreground/60 whitespace-pre-wrap">
          {p.content}
          <span className="ml-1 inline-flex align-middle">
            <StatusDot tone="amber" pulse size={6} />
          </span>
        </div>
      </div>
    );
  }
  return (
    <Disclosure
      label={`Thought for ~${Math.round(p.chars / 4)} tokens`}
      icon="agent"
      open={p.open}
      onOpenChange={p.onOpenChange}
    >
      <div className="font-[family-name:var(--font-mono)] text-xs italic leading-relaxed text-muted-foreground/60 whitespace-pre-wrap">
        {p.content}
      </div>
    </Disclosure>
  );
}
