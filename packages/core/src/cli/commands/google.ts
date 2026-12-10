import { googleApprovals } from "../../lib/google/approvals.js";
import { GOOGLE_VIEWS, type GoogleView } from "@schlessera/brain-common/internal/google-operations";
import {
  createStandaloneGoogle,
  type GoogleEnvelope,
  type GoogleReadCommand,
  type StandaloneGoogle,
} from "../../lib/google/standalone.js";
import { inert } from "../../lib/google/approval.js";
import { parseArgs, UsageError } from "../io.js";
import type { CoreCommand } from "../types.js";

const USAGE = `brain google <command> [--json]

  approvals                                        List remembered approvals
  revoke <approval-id>                             Revoke a remembered approval
  status                                           Report policy, home, identity and scopes
  connect [address] [--write] [--remote [--auth-url URL]] [--credentials FILE]
                                                   Connect a Desktop OAuth client
  disconnect [--yes]                               Revoke the grant at Google and empty the home
  gmail search <query…> [--view V] [--limit N]
  gmail read thread|message|draft <id> [--view V]
  gmail labels
  gmail modify <message-id…> [--add LABELS] [--remove LABELS]
  gmail draft create|update|reply [id] [--to ADDR,…] [--cc ADDR,…]
      [--bcc ADDR,…] [--subject TEXT] --body TEXT
  gmail send <draft-id> | trash <message-id…>

gmail modify and gmail draft create run card-less only under the policy's
google.standalone.reversible: allow, with BRAIN_GOOGLE_LEDGER set, in a
standalone home: a host home refuses them, as it refuses disconnect. A draft
update needs a hosted card, and draft reply a hosted conversation. Send and
trash always need the owner's card in a hosted conversation, so they refuse
here before any credential, ledger or request.

Connect prints an authorization URL on stderr; open it in your browser.
--remote saves a ten-minute attempt; finish it with the same command plus
--auth-url URL. --credentials reads a Desktop client JSON; reconnect can reuse
its saved client. Connect asks for read access; --write also asks for Gmail's
modify scope, which every Gmail write needs, and a write on a connection
without it refuses. Reads use the governance policy and structured or content
views (default content). Google approvals use the controlling terminal and
decline without one. Search returns one page; --cursor refuses because host
cursors require a server conversation.

Disconnect revokes the grant at Google, then deletes the home's Google files,
even when Google cannot be reached, and the account's undo records in
BRAIN_GOOGLE_LEDGER. It lists them and asks on the controlling terminal;
--yes skips the question, and without a terminal it refuses. A host home is
refused: the server's disconnect action purges the server's data too.

The home is BRAIN_UI_GOOGLE_HOME when set, else BRAIN_GOOGLE_HOME,
else $XDG_DATA_HOME/brain/google, else ~/.local/share/brain/google.
Set BRAIN_UI_GOOGLE_TOKEN_KEY for the host home, or BRAIN_GOOGLE_TOKEN_KEY
for standalone (at least 32 characters). A local agent with shell access
is inside the standalone boundary; this CLI has no session taint.

With --json, commands print { ok, operation, data } or { ok: false, operation,
error: { code, reason, message } }; a modify that stopped part way adds
partial, and a draft write whose outcome is unknown or whose undo record
could not be kept adds the draft_id Google returned. Otherwise successes
print their data and refusals print their message on stderr. Commands
exit 0 or 1; disconnect exits 1 unless its status is complete.`;

/** A test's standalone service factory. */
export const googleCommandDeps: { create: (root: string) => StandaloneGoogle } = {
  create: (root) => createStandaloneGoogle({ root }),
};

const COMMON = ["json", "human"];
const READ_TARGETS = {
  thread: "gmail.thread.get",
  message: "gmail.message.get",
  draft: "gmail.draft.get",
} as const;

function only(
  flags: Record<string, string | boolean>,
  allowed: readonly string[],
  command: string,
): void {
  for (const key of Object.keys(flags))
    if (![...COMMON, ...allowed].includes(key))
      throw new UsageError(`Unsupported brain google ${command} flag: --${key}`);
}

function text(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new UsageError(`--${name} needs a value.`);
  return value;
}

function viewOf(flags: Record<string, string | boolean>): GoogleView | undefined {
  const value = text(flags, "view");
  if (value === undefined) return undefined;
  if (!(GOOGLE_VIEWS as readonly string[]).includes(value))
    throw new UsageError(`--view is ${GOOGLE_VIEWS.join(" or ")}.`);
  return value as GoogleView;
}

function limitOf(flags: Record<string, string | boolean>): number | undefined {
  const value = text(flags, "limit");
  if (value === undefined) return undefined;
  if (!/^\d{1,3}$/u.test(value)) throw new UsageError("--limit needs a whole number.");
  return Number(value);
}

// JSON already escapes C0 controls. Escape the remaining terminal controls as
// JSON escapes too, preserving the original values when a consumer parses them.
const safeJson = (value: unknown) =>
  JSON.stringify(value, null, 2).replace(/[\u0080-\u009f\p{Cf}\u2028\u2029]/gu, inert);

function human(envelope: GoogleEnvelope): void {
  if (!envelope.ok) {
    console.error(
      `Refused (${envelope.error.code}${envelope.error.reason ? `: ${envelope.error.reason}` : ""}): ${inert(envelope.error.message)}`,
    );
    if (envelope.partial)
      console.error(
        `Changed: ${envelope.partial.changed_message_ids.join(", ") || "none"}. Unchanged: ${envelope.partial.unchanged_message_ids.join(", ") || "none"}. Unknown: ${envelope.partial.unknown_message_ids.join(", ") || "none"}.`,
      );
    // A draft Google confirmed whose undo record was lost was verified; any other one was not (#5577).
    if (envelope.draft_id)
      console.error(
        `Draft: ${envelope.draft_id}${envelope.error.reason === "recording_unavailable" ? "" : " (not verified)"}.`,
      );
    return;
  }
  console.log(safeJson(envelope.data));
}

export const googleCommand: CoreCommand = {
  flags: {
    boolean: ["remote", "write", "yes"],
    value: [
      "add",
      "auth-url",
      "bcc",
      "body",
      "cc",
      "credentials",
      "cursor",
      "limit",
      "remove",
      "subject",
      "to",
      "view",
    ],
  },
  summary:
    "Google Workspace: status, connect, disconnect, Gmail reads and reversible writes under the governance policy",
  helpBlock: USAGE,
  async run(args, cli) {
    const { args: positional, flags } = parseArgs(args);
    const [word, ...rest] = positional;
    if (!word) throw new UsageError(`Usage: ${USAGE.split("\n")[0]}`);
    const service = () => googleCommandDeps.create(cli.brain.root);
    let envelope: GoogleEnvelope;
    switch (word) {
      case "approvals":
      case "revoke":
        only(flags, [], word);
        if (
          (word === "approvals" && rest.length) ||
          (word === "revoke" && (rest.length !== 1 || !/^[a-zA-Z0-9-]{1,128}$/.test(rest[0]!)))
        )
          throw new UsageError("Usage: brain google approvals | revoke <approval-id> [--json]");
        envelope = googleApprovals(cli.brain.root, word, rest[0]);
        break;
      case "status":
        only(flags, [], "status");
        if (rest.length) throw new UsageError("brain google status takes no arguments.");
        envelope = await service().status();
        break;
      case "connect": {
        only(flags, ["write", "remote", "auth-url", "credentials"], "connect");
        if (rest.length > 1)
          throw new UsageError(
            "Usage: brain google connect [address] [--write] [--remote [--auth-url URL]] [--credentials FILE]",
          );
        const authUrl = text(flags, "auth-url");
        if (authUrl !== undefined && flags.remote !== true)
          throw new UsageError("--auth-url finishes a brain google connect --remote.");
        const credentials = text(flags, "credentials");
        envelope = await service().connect({
          ...(rest[0] ? { address: rest[0] } : {}),
          write: flags.write === true,
          remote: flags.remote === true,
          ...(authUrl !== undefined ? { authUrl } : {}),
          ...(credentials ? { credentials } : {}),
        });
        break;
      }
      case "disconnect":
        only(flags, ["yes"], "disconnect");
        if (rest.length) throw new UsageError("brain google disconnect takes no arguments.");
        envelope = await service().disconnect({ yes: flags.yes === true });
        break;
      case "gmail": {
        const [verb, ...words] = rest;
        if (verb === "send" || verb === "trash") {
          only(flags, [], "gmail irreversible write");
          if (!words.length || (verb === "send" && words.length !== 1))
            throw new UsageError("The command needs its target id(s).");
          envelope = await service().write(
            verb === "send" ? "gmail.draft.send" : "gmail.trash",
            verb === "trash" ? { message_ids: words } : { draft_id: words[0] },
          );
          break;
        }
        if (verb === "modify") {
          only(flags, ["add", "remove"], "gmail modify");
          if (!words.length) throw new UsageError("gmail modify needs message ids.");
          const add = text(flags, "add"),
            remove = text(flags, "remove");
          envelope = await service().write("gmail.modify", {
            message_ids: words,
            ...(add !== undefined ? { add_label_ids: add.split(",") } : {}),
            ...(remove !== undefined ? { remove_label_ids: remove.split(",") } : {}),
          });
          break;
        }
        if (verb === "draft") {
          only(flags, ["to", "cc", "bcc", "subject", "body"], "gmail draft");
          const [action, id, ...extra] = words;
          if (
            (action !== "create" && action !== "update" && action !== "reply") ||
            extra.length ||
            (action === "create" ? id !== undefined : id === undefined)
          )
            throw new UsageError(
              "Usage: brain google gmail draft create|update|reply [id] --to ADDRESS --subject TEXT --body TEXT",
            );
          const input: Record<string, unknown> = {
            action,
            ...(id ? (action === "reply" ? { message_id: id } : { draft_id: id }) : {}),
          };
          for (const key of ["to", "cc", "bcc", "subject", "body"]) {
            const value = text(flags, key);
            if (value !== undefined)
              input[key] = ["to", "cc", "bcc"].includes(key) ? value.split(",") : value;
          }
          envelope = await service().write("gmail.draft.save", input);
          break;
        }
        let operation: GoogleReadCommand;
        let input: Record<string, unknown>;
        if (verb === "search") {
          only(flags, ["view", "limit", "cursor"], "gmail search");
          if (!words.length)
            throw new UsageError(
              "brain google gmail search needs a query (Gmail search syntax; put -- before words that start with --).",
            );
          const view = viewOf(flags);
          const limit = limitOf(flags);
          const cursor = text(flags, "cursor");
          operation = "gmail.search";
          input = {
            query: words.join(" "),
            ...(view ? { view } : {}),
            ...(limit !== undefined ? { limit } : {}),
            ...(cursor !== undefined ? { cursor } : {}),
          };
        } else if (verb === "read") {
          only(flags, ["view"], "gmail read");
          const [target, id, ...extra] = words;
          if (!target || !(target in READ_TARGETS) || id === undefined || extra.length)
            throw new UsageError(
              "Usage: brain google gmail read thread|message|draft <id> [--view structured|content]",
            );
          const view = viewOf(flags);
          operation = READ_TARGETS[target as keyof typeof READ_TARGETS];
          input = { target, id, ...(view ? { view } : {}) };
        } else if (verb === "labels") {
          only(flags, [], "gmail labels");
          if (words.length) throw new UsageError("brain google gmail labels takes no arguments.");
          operation = "gmail.labels.list";
          input = { target: "labels" };
        } else {
          throw new UsageError("Usage: brain google gmail search|read|labels …");
        }
        envelope = await service().read(operation, input);
        break;
      }
      default:
        throw new UsageError(`Unknown brain google command: ${word}. ${USAGE.split("\n")[0]}`);
    }
    if (cli.json) console.log(safeJson(envelope));
    else human(envelope);
    // A disconnect that left the grant at Google or a file in the home has a step left for the owner.
    if (envelope.ok && envelope.operation === "disconnect")
      return (envelope.data as { status?: unknown }).status === "complete" ? 0 : 1;
    return envelope.ok ? 0 : 1;
  },
};
