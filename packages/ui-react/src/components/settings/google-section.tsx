import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Button,
  Callout,
  GoogleDisconnectFlow,
  GooglePolicyControls,
  GoogleSettingsSection,
  GoogleTrainingConfirmations,
  ListRow,
  type GoogleDisconnectAnswer,
  type GoogleDisconnectChoice,
  type GoogleDisconnectFlowProps,
  type GoogleDisconnectPreview,
  type GooglePolicyEdit,
  type GooglePolicyField,
} from "@schlessera/brain-ui-kit";
import type {
  GooglePolicyProposalRead,
  GoogleSettingsAccountRead,
  GoogleSettingsRead,
} from "@schlessera/brain-ui-sdk/protocol";
import type {
  GoogleTrainingConfirmation,
  PolicyChangeReview,
} from "@schlessera/brain-ui-sdk/tool-contracts";
import { useBrainUiRoot } from "../../root-context.js";
import { ApiRequestError } from "../../lib/api-client.js";
import {
  accountView,
  answerView,
  checkHiddenLabel,
  checkSendTo,
  confirmationViews,
  editField,
  endpointViews,
  googleRefusal,
  googleSettingsApi,
  policyView,
  previewView,
} from "../../lib/google-settings.js";
import { GoogleApprovalsSection } from "./google-approvals.js";
import { PolicyProposalReview } from "./policy-proposal-review.js";

/** Not this owner's to see, or a server without Google settings: no section. */
const HIDE = [401, 403, 404];

/** One policy proposal in flight. The controls keep the host's value until the host reports the approved write. */
interface GoogleEdit {
  field: GooglePolicyField;
  phase: "review" | "deciding" | "unconfirmed";
  proposal: GooglePolicyProposalRead;
}

interface Training {
  state: "ready" | "loading" | "failed";
  rows: GoogleTrainingConfirmation[];
  busy: string | null;
  giving: string | null;
  error: string | null;
}
const TRAINING: Training = { state: "loading", rows: [], busy: null, giving: null, error: null };

interface Flow {
  state: GoogleDisconnectFlowProps["state"];
  preview: GoogleDisconnectPreview | null;
  answer: GoogleDisconnectAnswer | null;
  error: string | null;
}

const words = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;

/** The account's state as the phone row names it, in the section's own words. */
function rowValue(account: GoogleSettingsAccountRead): string {
  if (account.revocation) return "Restricted";
  if (account.state === "available") return "Connected";
  if (account.reason === "token_missing") return "Not connected";
  return "Unavailable";
}

/**
 * Settings › Accounts › Google (#4218): the container for the kit's
 * `GoogleSettingsSection`, which holds the policy controls, the remembered
 * approvals (#4212), the training confirmations (#5127) and the disconnect
 * flow (#5124).
 *
 * - **Reads.** `GET /api/google/status` draws the account, the endpoints and
 *   the policy; it never reaches Google. 401, 403 and 404 hide the section
 *   (not this owner's, or a server without it); anything else that fails is
 *   the section's failed state, with Try again.
 * - **Policy.** Nothing writes policy here. Each control's complete new value
 *   goes to `POST /api/google/policy`, which opens the existing policy-change
 *   review; the review is drawn under its key, and only Approve and write
 *   writes it. The controls keep the host's value until the host reports the
 *   write. A lost answer is unconfirmed: Check again reads the same request
 *   and never sends the answer twice.
 * - **Every callback's promise** (`onPropose`, `onWithdraw`, `onGiveVoice`,
 *   `onConfirm`, and the approvals' `onRevoke`) settles when its request
 *   finishes: fulfilled with the host's answer, rejected on a refusal, which
 *   is drawn through the props. Withdrawing and giving a confirmation read
 *   the list again before they settle.
 * - **Disconnect** sends exactly the chats the preview listed and those the
 *   owner keeps. A 409 because a chat was marked since the preview reads the
 *   preview again, so the owner reviews the new list.
 * - **Restricted.** The kit draws no `children` while Google is restricted,
 *   only the purge. The remembered approvals stay listed and individually
 *   revocable there (#4218 review F6), in the section's other slot while no
 *   disconnect flow is open: revoking one is local and sends Google nothing,
 *   and Settings › Security no longer lists them.
 *
 * Every answer applies only to the root, owner and visit that asked for it.
 * `layout="row"` renders only the phone drill-in row; `inline` and `detail`
 * render the whole section.
 */
export function GoogleSection({
  active,
  layout = "inline",
  onOpen,
  onPresence,
}: {
  active: boolean;
  layout?: "inline" | "detail" | "row";
  onOpen?: () => void;
  onPresence?: (present: boolean | null) => void;
}) {
  const root = useBrainUiRoot();
  const api = useMemo(() => googleSettingsApi(root), [root]);
  const [read, setRead] = useState<GoogleSettingsRead | null>(null);
  const [failed, setFailed] = useState(false);
  /** Not this owner's, or a server without the routes: nothing is drawn. */
  const [hidden, setHidden] = useState(false);
  const [checking, setChecking] = useState(false);
  const [edit, setEdit] = useState<GoogleEdit | null>(null);
  const [training, setTraining] = useState<Training>(TRAINING);
  const [flow, setFlow] = useState<Flow | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [approvals, setApprovals] = useState(0);
  /** When the last read landed: the times it draws are formatted against it, never against a render's clock. */
  const [clock, setClock] = useState(0);
  const generation = useRef(0),
    owner = useRef(root.authLock.epoch());
  const editRef = useRef<GoogleEdit | null>(null);
  const focusReview = useRef(false);
  const container = useRef<HTMLDivElement>(null);

  /** Every continuation checks it still belongs to this root, owner and visit. */
  const current = useCallback(
    (token: number) => token === generation.current && owner.current === root.authLock.epoch(),
    [root],
  );
  const announce = useCallback(
    (text: string) => setAnnouncement((value) => (value === text ? `${text}\u00a0` : text)),
    [],
  );
  const setEditBoth = (next: GoogleEdit | null) => {
    editRef.current = next;
    setEdit(next);
  };

  const load = useCallback(
    async (token = generation.current) => {
      try {
        const next = await api.status();
        if (!current(token)) return;
        setClock(Date.now());
        setRead(next);
        setFailed(false);
        setHidden(false);
        onPresence?.(true);
      } catch (err) {
        if (!current(token)) return;
        if (err instanceof ApiRequestError && HIDE.includes(err.status)) {
          setRead(null);
          setHidden(true);
          onPresence?.(false);
          return;
        }
        setFailed(true);
        onPresence?.(true);
      }
    },
    [api, current, onPresence],
  );

  const loadTraining = useCallback(
    async (token = generation.current) => {
      try {
        const rows = await api.confirmations();
        if (!current(token)) return;
        setClock(Date.now());
        setTraining((was) => ({ ...was, state: "ready", rows }));
      } catch {
        if (current(token)) setTraining((was) => ({ ...was, state: "failed" }));
      }
    },
    [api, current],
  );

  // A new visit, root or layout starts empty, before anything of the old one is drawn.
  const [scope, setScope] = useState({ active, root, layout });
  if (scope.active !== active || scope.root !== root || scope.layout !== layout) {
    setScope({ active, root, layout });
    setRead(null);
    setFailed(false);
    setHidden(false);
    setChecking(false);
    setEdit(null);
    setTraining(TRAINING);
    setFlow(null);
    setAnnouncement("");
  }

  useEffect(() => {
    const token = ++generation.current;
    owner.current = root.authLock.epoch();
    editRef.current = null;
    onPresence?.(null);
    if (!active) return;
    void load(token);
    if (layout !== "row") void loadTraining(token);
    // Sign-out or an owner change: drop the old owner's account and every late reply with it.
    const unwatch = root.authLock.state.subscribe((state) => {
      if (state.phase !== "active") {
        generation.current++;
        editRef.current = null;
        setRead(null);
        setEdit(null);
        setFlow(null);
        setTraining(TRAINING);
        return;
      }
      if (owner.current !== root.authLock.epoch()) {
        const next = ++generation.current;
        owner.current = root.authLock.epoch();
        void load(next);
        if (layout !== "row") void loadTraining(next);
      }
    });
    const invalidate = () => {
      generation.current++;
      unwatch();
    };
    return invalidate;
  }, [active, api, layout, load, loadTraining, onPresence, root]);

  // Move focus into a review when it appears.
  useLayoutEffect(() => {
    if (focusReview.current && edit?.phase === "review") {
      focusReview.current = false;
      container.current?.querySelector<HTMLElement>("[data-google-review]")?.focus();
    }
  }, [edit]);

  /* ── Endpoints ────────────────────────────────────────────────────────── */

  function checkEndpoints() {
    if (checking) return;
    const token = generation.current;
    setChecking(true);
    void api
      .checkEndpoints()
      .then((endpoints) => {
        if (!current(token)) return;
        setClock(Date.now());
        setRead((was) => was && { ...was, endpoints, checking: false });
        announce("Checked Google's endpoints.");
      })
      .catch((err: unknown) => {
        if (!current(token)) return;
        announce(`Not checked: ${words(err, "the check couldn't run.")}`);
        void load(token);
      })
      .finally(() => {
        if (current(token)) setChecking(false);
      });
  }

  /* ── Policy ───────────────────────────────────────────────────────────── */

  async function propose(next: GooglePolicyEdit): Promise<void> {
    const shown = read;
    if (!shown || editRef.current) throw new Error("A change is already waiting for review.");
    const token = generation.current;
    try {
      const proposal = await api.propose(next, shown.policy.hash);
      if (!current(token)) return;
      focusReview.current = true;
      setEditBoth({ field: editField(next), phase: "review", proposal });
    } catch (err) {
      if (current(token)) {
        announce(`Unchanged: ${words(err, "the change couldn't be proposed.")}`);
        void load(token);
      }
      throw err;
    }
  }

  function settle(review: PolicyChangeReview, token: number) {
    if (review.state === "updated") {
      setEditBoth(null);
      announce("Changed: the Google policy.");
      void load(token);
    } else if (
      review.state === "pending" ||
      review.state === "writing" ||
      review.state === "unknown"
    ) {
      setEditBoth(editRef.current && { ...editRef.current, phase: "unconfirmed" });
      announce("Not confirmed yet. The setting shows what the host last reported.");
    } else {
      setEditBoth(null);
      announce(`Unchanged: ${review.message}`);
      void load(token);
    }
  }

  async function answer(approve: boolean) {
    const pending = editRef.current;
    if (!pending || pending.phase !== "review") return;
    const token = generation.current;
    setEditBoth({ ...pending, phase: "deciding" });
    try {
      const review = await api.decide(
        pending.proposal.turn_id,
        pending.proposal.request_id,
        approve,
      );
      if (current(token)) settle(review, token);
    } catch (err) {
      if (!current(token)) return;
      // A definitive refusal of the answer is an outcome; a lost or failed reply is not.
      if (err instanceof ApiRequestError && err.status >= 400 && err.status < 500) {
        setEditBoth(null);
        announce(`Unchanged: ${err.message}`);
        void load(token);
        return;
      }
      setEditBoth({ ...pending, phase: "unconfirmed" });
      announce("Not confirmed yet. The setting shows what the host last reported.");
      void reconcile(pending, token);
    }
  }

  /** Read the same request's receipt. Never repeats the answer. */
  async function reconcile(pending: GoogleEdit, token = generation.current) {
    try {
      const review = await root.api.policyProposal(
        pending.proposal.turn_id,
        pending.proposal.request_id,
        null,
      );
      if (!current(token) || review.state === "pending") return;
      settle(review, token);
    } catch {
      /* Still unconfirmed; Check again reads it. */
    }
  }

  function reviewOf(pending: GoogleEdit | null) {
    if (!pending) return null;
    if (pending.phase === "unconfirmed")
      return (
        <div className="space-y-2" data-google-unconfirmed>
          <Callout
            tone="gold"
            text="The host hasn't confirmed this answer. The setting shows what the host last reported. Check again only reads this request; it never sends the answer twice."
          />
          <div className="flex flex-wrap gap-2">
            <Button
              label="Check again"
              tone="quiet"
              block={false}
              reach
              onClick={() => void reconcile(pending)}
            />
          </div>
        </div>
      );
    return (
      <PolicyProposalReview
        marker="google"
        review={pending.proposal.review}
        deciding={pending.phase === "deciding"}
        onApprove={() => void answer(true)}
        onDecline={() => void answer(false)}
      />
    );
  }

  /* ── Training confirmations ───────────────────────────────────────────── */

  async function withdraw(id: string): Promise<void> {
    const token = generation.current;
    setTraining((was) => ({ ...was, busy: id, error: null }));
    try {
      await api.withdraw(id);
    } catch (err) {
      if (current(token))
        setTraining((was) => ({
          ...was,
          error: `Couldn't withdraw: ${words(err, "the host didn't answer.")}`,
        }));
      throw err;
    } finally {
      // The list is read again before the request counts as finished: a withdrawal whose answer was lost may still have happened.
      if (current(token)) {
        await loadTraining(token);
        if (current(token)) setTraining((was) => ({ ...was, busy: null }));
      }
    }
  }

  async function giveVoice(choice: { provider: string; account: string }): Promise<void> {
    const token = generation.current;
    setTraining((was) => ({ ...was, giving: choice.provider, error: null }));
    try {
      await api.giveVoice(choice.provider, choice.account);
    } catch (err) {
      if (current(token)) {
        setTraining((was) => ({
          ...was,
          error: `Couldn't confirm: ${words(err, "the host didn't answer.")}`,
        }));
        if (googleRefusal(err) === "account_mismatch") void load(token);
      }
      throw err;
    } finally {
      if (current(token)) {
        await loadTraining(token);
        if (current(token)) setTraining((was) => ({ ...was, giving: null }));
      }
    }
  }

  /* ── Disconnect ───────────────────────────────────────────────────────── */

  async function readPreview(token = generation.current) {
    try {
      const preview = await api.disconnectPreview();
      if (!current(token)) return;
      setFlow(
        (was) =>
          was && {
            ...was,
            state: "preview",
            preview: previewView(preview, Date.now()),
            error: null,
          },
      );
    } catch (err) {
      if (!current(token)) return;
      setFlow(
        (was) =>
          was && {
            ...was,
            state: "failed",
            error: words(err, "The preview couldn't be read. Nothing was changed."),
          },
      );
    }
  }

  function openDisconnect() {
    setFlow({ state: "loading", preview: null, answer: null, error: null });
    void readPreview();
  }

  async function confirmDisconnect(choice: GoogleDisconnectChoice): Promise<void> {
    const token = generation.current;
    setFlow((was) => was && { ...was, state: "running" });
    try {
      const result = await api.disconnect(choice);
      if (!current(token)) return;
      setFlow((was) => was && { ...was, state: "done", answer: answerView(result) });
      void load(token);
      void loadTraining(token);
      setApprovals((n) => n + 1);
    } catch (err) {
      if (current(token)) {
        if (
          err instanceof ApiRequestError &&
          err.status === 409 &&
          googleRefusal(err) === "stale"
        ) {
          // A chat was marked since the preview: nothing changed, and the owner reviews the new list.
          announce("A chat received Google data since the preview. Review the list again.");
          setFlow((was) => was && { ...was, state: "loading" });
          await readPreview(token);
        } else
          setFlow(
            (was) =>
              was && {
                ...was,
                state: "failed",
                error: words(err, "The disconnect couldn't run. Preview again before retrying."),
              },
          );
      }
      throw err;
    }
  }

  function closeDisconnect() {
    setFlow(null);
    void load();
  }

  /* ── Render ───────────────────────────────────────────────────────────── */

  if (!active || hidden) return null;
  if (layout === "row")
    // The row exists while loading, so Back can return focus to it at once.
    return (
      <div data-google-drill className="[&_[role=button]]:min-h-11">
        <ListRow
          variant="card"
          icon="mail"
          title="Google"
          subtitle="Gmail through Google's MCP servers"
          value={read ? rowValue(read.account) : failed ? "Couldn't load" : "Checking…"}
          chevron
          onClick={onOpen}
        />
      </div>
    );

  const now = clock;
  const account = read?.account ?? null;
  // The kit's restricted state, which draws no children (`GoogleSettingsSection`).
  const restricted = Boolean(account?.revocation);
  const voice = read?.voice.account
    ? { account: read.voice.account, providers: read.voice.providers }
    : null;
  return (
    <div ref={container} className="min-w-0" data-google-settings-container>
      <p className="sr-only" role="status">
        {announcement}
      </p>
      <GoogleSettingsSection
        state={read ? "ready" : failed ? "failed" : "loading"}
        account={account && accountView(account, now)}
        endpoints={read ? endpointViews(read.endpoints, now) : []}
        {...(account?.state === "available" ? { onCheckEndpoints: checkEndpoints } : {})}
        checking={checking || read?.checking === true}
        {...(account && (account.reason !== "token_missing" || account.revocation)
          ? { onOpenDisconnect: openDisconnect }
          : {})}
        onRetry={() => void load()}
        disconnect={
          flow ? (
            <GoogleDisconnectFlow
              state={flow.state}
              preview={flow.preview}
              answer={flow.answer}
              error={flow.error}
              onConfirm={confirmDisconnect}
              {...(flow.state === "running" ? {} : { onCancel: () => setFlow(null) })}
              onRetry={() => {
                setFlow((was) => was && { ...was, state: "loading", answer: null, error: null });
                void readPreview();
              }}
              onClose={closeDisconnect}
            />
          ) : restricted ? (
            // Restricted draws no children: the approvals stay manageable here, and revoking one sends Google nothing.
            <GoogleApprovalsSection key={approvals} active={active} always />
          ) : null
        }
      >
        {read && (
          <>
            <GooglePolicyControls
              policy={policyView(read.policy)}
              editable={read.policy.valid}
              {...(read.policy.valid
                ? {}
                : {
                    readOnlyReason:
                      "The policy file doesn't validate, so Settings can't propose a change. Repair the policy file first.",
                  })}
              pending={edit?.field ?? null}
              review={reviewOf(edit)}
              checkSendTo={checkSendTo}
              checkHiddenLabel={checkHiddenLabel}
              onPropose={propose}
            />
            <GoogleApprovalsSection key={approvals} active={active} always />
            <GoogleTrainingConfirmations
              state={training.state}
              confirmations={confirmationViews(training.rows, now)}
              busy={training.busy}
              error={training.error}
              onWithdraw={withdraw}
              onRetry={() => {
                setTraining((was) => ({ ...was, state: "loading" }));
                void loadTraining();
              }}
              voice={voice}
              giving={training.giving}
              onGiveVoice={giveVoice}
            />
          </>
        )}
      </GoogleSettingsSection>
    </div>
  );
}
