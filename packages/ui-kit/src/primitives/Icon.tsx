/**
 * The ONLY place in the kit an icon set is referenced.
 *
 * The design's own note on this file: "keep the semantic keys in SET, repoint
 * the values to the new set's names... Nothing else in the kit names an icon —
 * components only pass semantic keys like `approval`." That property is what
 * makes an icon-set swap a one-file change, so it is preserved exactly.
 *
 * WHAT WAS DELIBERATELY NOT PORTED. The source emits `<i data-lucide="…">` and
 * calls `window.lucide.createIcons()` on mount, on a 300 ms timer and on every
 * update; Lucide then REPLACES that `<i>` with an `<svg>` behind React's back.
 * That is the one component in the kit whose output does not follow from its
 * props, and the React version is strictly better: `lucide-react` renders the
 * glyph directly, so swapping `icon` swaps the glyph, with no imperative
 * escape hatch and no timer.
 *
 * 89 keys, 87 distinct glyphs. Two pairs are aliases — `deny`/`dismiss` both
 * render an x, `settings`/`filter` both render sliders — and all 89 are kept.
 * They render identically today but mean different things, and collapsing them
 * would leave a future icon set unable to tell them apart.
 *
 * Two glyphs resolve in lucide 0.460 only through DEPRECATED aliases
 * (`more-horizontal`, `bar-chart-3`). They are mapped to the canonical exports
 * so a lucide major that drops the aliases cannot silently blank two icons.
 * The semantic keys `more` and `health` are unchanged: only the right-hand
 * side is an implementation detail.
 *
 * `tests/icon-map.test.ts` asserts every key resolves to a real `lucide-react`
 * export — which turns a whole class of silent blank-icon failures into a red
 * build.
 */

import type { CSSProperties } from "react";
import type { LucideIcon } from "lucide-react";
import {
  Activity,
  Circle,
  Eraser,
  MoveUpRight,
  Pencil,
  Redo2,
  Scan,
  Type,
  Undo2,
  ZoomIn,
  ZoomOut,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  LoaderCircle,
  CircleEllipsis,
  CircleMinus,
  CircleSlash,
  CircleX,
  Contrast,
  Delete,
  GripVertical,
  AlarmClock,
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  BatteryFull,
  Bell,
  Bookmark,
  Bot,
  Brain,
  CalendarCheck,
  CalendarDays,
  ChartColumn,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  CircleHelp,
  Clock,
  Copy,
  CopyCheck,
  Cpu,
  Download,
  Ellipsis,
  EllipsisVertical,
  Expand,
  FileImage,
  FileLock2,
  FilePenLine,
  FileText,
  Fingerprint,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderTree,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  CircleDot,
  Diff,
  Hand,
  History,
  Inbox,
  Info,
  KeyRound,
  Layers,
  ListChecks,
  Lock,
  MessageCircleQuestion,
  MessageSquare,
  Mic,
  MicOff,
  Newspaper,
  Paperclip,
  Star,
  Pause,
  Play,
  Plus,
  Receipt,
  RefreshCw,
  Repeat,
  RotateCcw,
  Rss,
  Search,
  Share2,
  Shield,
  ShieldAlert,
  ShieldCheck,
  ShieldEllipsis,
  ShieldQuestion,
  ShieldX,
  SlidersHorizontal,
  Sparkles,
  Square,
  SquarePen,
  Sunrise,
  Telescope,
  ThumbsDown,
  ThumbsUp,
  TriangleAlert,
  Volume2,
  Wallet,
  Waypoints,
  Wifi,
  X,
  EyeOff,
  Mail,
  Trash2,
} from "lucide-react";

import { warnOnce } from "../internal/dev.js";

/**
 * Semantic key -> Lucide glyph. Order follows the source, so the two files
 * stay comparable line by line.
 */
export const ICONS = {
  reorder: GripVertical,
  brain: Brain,
  approval: ShieldQuestion,
  choose: ListChecks,
  fyi: Info,
  failed: TriangleAlert,
  quarantined: FileLock2,
  unverified: CircleHelp,
  resolved: CheckCheck,
  confirm: Check,
  deny: X,
  later: Clock,
  dismiss: X,
  revert: RotateCcw,
  cancel: GitPullRequestClosed,
  capability: KeyRound,
  scope: Lock,
  policy: ShieldAlert,
  trust: Shield,
  thread: FolderGit2,
  file: FileText,
  image: FileImage,
  folder: Folder,
  "folder-open": FolderOpen,
  edit: FilePenLine,
  search: Search,
  graph: Waypoints,
  history: History,
  files: FolderTree,
  activity: Activity,
  settings: SlidersHorizontal,
  compose: SquarePen,
  more: Ellipsis,  // lucide renames `more-horizontal`; the semantic key is the kit's vocabulary
  menu: EllipsisVertical,
  attach: Paperclip,
  /** Gmail's starred flag (#4209). */
  star: Star,
  /** A mail approval card's head (#4215). */
  mail: Mail,
  /** Deleting a draft or moving mail to Trash (#4215). */
  trash: Trash2,
  /** A blind-copy row: the recipients the others cannot see (#4215, M2). */
  "hidden-copy": EyeOff,
  mic: Mic,
  send: ArrowUp,
  /** The scroll disc's glyph: back down to the newest message (D52 §7). */
  latest: ArrowDown,
  add: Plus,
  share: Share2,
  bookmark: Bookmark,
  copy: Copy,
  retry: RefreshCw,
  up: ThumbsUp,
  down: ThumbsDown,
  steps: Layers,
  agent: Bot,
  researcher: Telescope,
  filer: Inbox,
  watcher: Rss,
  ledger: Receipt,
  model: Cpu,
  wallet: Wallet,
  bell: Bell,
  passkey: Fingerprint,
  secure: ShieldCheck,
  install: Download,
  pause: Pause,
  hand: Hand,
  next: ChevronRight,
  back: ChevronLeft,
  expand: ChevronUp,
  collapse: ChevronDown,
  ask: MessageCircleQuestion,
  deadline: AlarmClock,
  suggestion: Sparkles,
  sunrise: Sunrise,
  calendar: CalendarDays,
  "calendar-ok": CalendarCheck,
  repeat: Repeat,
  dedupe: CopyCheck,
  digest: Newspaper,
  health: ChartColumn,  // lucide renames `bar-chart-3`; the semantic key is the kit's vocabulary
  link: ArrowUpRight,
  /** Open content in its dedicated full-size viewer (a diagram's zoom). */
  enlarge: Expand,
  chat: MessageSquare,
  wifi: Wifi,
  battery: BatteryFull,
  run: Play,
  // The working-session states (D52 §4), each a ringed glyph so a pill and a
  // Working-sheet row read as one family. `queued` reuses `later`.
  attention: CircleAlert,
  stopped: CircleX,
  unheard: CircleEllipsis,
  working: Contrast,
  unproven: CircleDashed,
  loading: LoaderCircle,
  unreachable: CircleSlash,
  finished: CircleCheck,
  withdrawn: CircleMinus,
  filter: SlidersHorizontal,
  // The voice surface (#3692): brain's voice beside your mic, the muted mic,
  // and Interrupt, which stops brain mid-sentence.
  speaker: Volume2,
  "mic-off": MicOff,
  interrupt: Square,
  /** Discard what is held, as a keyboard's backspace key does: lucide's
   * `Delete` is the backspace-key glyph (#3762). */
  backspace: Delete,
  // The markup editor (#3983): its five tools share `hand` for Pan, plus
  // history and the zoom controls.
  pen: Pencil,
  arrow: MoveUpRight,
  ellipse: Circle,
  text: Type,
  undo: Undo2,
  redo: Redo2,
  erase: Eraser,
  "zoom-in": ZoomIn,
  "zoom-out": ZoomOut,
  fit: Scan,
  // GitHub objects and reviews (#3800). Four reuse a session-state glyph
  // under their own meaning, so a future icon set can tell them apart.
  "pr-open": GitPullRequest,
  "pr-merged": GitMerge,
  "pr-closed": GitPullRequestClosed,
  "issue-open": CircleDot,
  "issue-closed": CircleCheck,
  "not-planned": CircleSlash,
  draft: GitPullRequestDraft,
  commit: GitCommitHorizontal,
  "changes-requested": Diff,
  "review-pending": CircleDashed,
  // The chat policy disc (D59): each state is its own shape. Normal is
  // `secure`, inputs to review `policy`, unknown `unverified`; Strict adds
  // `scope` as a pip.
  "policy-recording": ShieldEllipsis,
  "policy-restricted": ShieldX,
} as const satisfies Record<string, LucideIcon>;

/** Every semantic name the kit knows. The kit's icon vocabulary. */
export type IconName = keyof typeof ICONS;

export interface IconProps {
  /** Semantic key, not a glyph name. */
  icon?: IconName;
  /** Box edge in px; the glyph is drawn at the same size. */
  size?: number;
  /** Any CSS colour. Defaults to `currentColor`, so an icon inside a Chip or a
   * Button takes that component's colour without being told. */
  color?: string;
  strokeWidth?: number;
}

export function Icon({ icon = "brain", size = 16, color, strokeWidth = 2 }: IconProps) {
  // Ported verbatim from renderVals(): the box is an inline-flex square that
  // centres the glyph and refuses to shrink.
  const box: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    flex: "none",
    width: size,
    height: size,
    color: color || "currentColor",
  };

  const Glyph = ICONS[icon] as LucideIcon | undefined;
  if (!Glyph) {
    // DC resolved an unknown key to `SET[key] || key` and handed it to Lucide,
    // which left the element empty. React renders the same empty box — but the
    // DC runtime also warned on an unresolved hole and React is silent, so the
    // warning is re-created here. (runtime-to-react.md §8.5)
    warnOnce(`Icon: unknown semantic key "${icon}". Nothing will render.`);
    return <span style={box} />;
  }

  return (
    <span style={box}>
      <Glyph width={size} height={size} strokeWidth={strokeWidth} />
    </span>
  );
}
