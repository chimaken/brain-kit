// Personal-string leakage gate.
//
// This repo publishes; the brain it manages is personal. The hard rule in
// AGENTS.md — no real names, client names, or personal infrastructure anywhere
// in the tree — is enforced here, over the WHOLE working tree, untracked files
// included. The only exemption is a file named LICENSE, which must name the
// copyright holder. Do not add directory exemptions: the ones that used to
// exist (plan/, research/, PROGRESS.md) were dropped at the public cut
// precisely so this gate has nowhere to look away.
//
// This started life as inline shell in ci.yml; it moved here unchanged so it
// can be run locally (`bun run lint`), tested (tests/leakage-gate.test.ts),
// and read. Same patterns, same tree coverage, same no-exemptions policy.
//
// Every pattern is assembled from split string literals so this file — and
// the workflow and test that reference it — never trips the gate itself.
// Keep that trick when editing: a pattern stored whole is a finding.
//
//   bun scripts/checks/check-leakage.ts [root]

import { readFileSync, readdirSync } from "fs";
import { join, resolve } from "path";

// The second alternative allows the public account name ending in "a" — it IS
// the brand now, and appears legitimately in every package name — while still
// catching the bare personal surname and the domain. `$` is end-of-line: the
// scan is per line, exactly like the grep -E it replaced.
const PATTERNS: string[] = [
  "al" + "ain",
  "schles" + "ser([^a]|$)",
  "car" + "ole",
  "buf" + "fy",
  "wyv" + "ern",
  // Personal infrastructure: deploy host and VPS address.
  "coo" + "lify-1",
  "91\\." + "99\\." + "200\\." + "114",
];

// Mirrors the old grep flags: --exclude-dir matched these basenames at any
// depth, --exclude=LICENSE matched the basename anywhere. `.git` is excluded
// whether it is the metadata DIRECTORY or a worktree gitlink FILE — both are
// git plumbing, and the file form holds an absolute local path that names the
// machine's user, which never exists in CI's fresh clone anyway.
// `storybook-static` joins node_modules and dist as BUILD OUTPUT, which is a
// different thing from the authored directories the public cut deliberately
// stopped exempting. It has to be here rather than merely gitignored (this
// scan covers untracked files): Storybook's components manifest records each
// component's `definedInFile` as an ABSOLUTE path, so on any machine whose
// home directory is named after its owner, one local `storybook build` turns
// every subsequent `bun run lint` and `bun run test` red. Worth knowing before
// the Storybook is ever deployed anywhere public.
const EXCLUDED_DIRS = new Set(["node_modules", ".git", "dist", "storybook-static"]);
const EXCLUDED_FILES = new Set(["LICENSE", ".git"]);

export interface Finding {
  file: string;
  line: number;
  text: string;
}

const LINE_PATTERN = new RegExp(PATTERNS.join("|"), "i");
const WHOLE_TEXT_PATTERN = new RegExp(PATTERNS.join("|"), "im");

export function leakagePattern(): RegExp {
  return new RegExp(PATTERNS.join("|"), "i");
}

export interface ScanTextOptions {
  /** Tracker issue/comment bodies only. Never enable for repository files. */
  allowUploadImages?: boolean;
}

const UPLOAD_HOST = "uploads." + "schles" + "ser.net";

function withoutUploadImages(line: string): string {
  // Match complete URL tokens, including other hosts, so an allowed URL nested
  // in another URL's query cannot hide the outer URL's personal strings.
  return line.replace(/https?:\/\/[^\s<>"'()[\]`]+/gi, (token) => {
    try {
      const url = new URL(token);
      if (
        url.protocol === "https:" &&
        url.host === UPLOAD_HOST &&
        !url.username &&
        !url.password &&
        url.pathname.startsWith("/gh/")
      )
        return "";
    } catch {
      // Malformed URLs remain subject to the same personal-string scan.
    }
    return token;
  });
}

export function scanText(file: string, text: string, options: ScanTextOptions = {}): Finding[] {
  if (!options.allowUploadImages && !WHOLE_TEXT_PATTERN.test(text)) return [];
  const findings: Finding[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const scanned = options.allowUploadImages ? withoutUploadImages(lines[i]) : lines[i];
    if (LINE_PATTERN.test(scanned)) {
      findings.push({ file, line: i + 1, text: lines[i].slice(0, 200) });
    }
  }
  return findings;
}

export function scanTree(root: string): Finding[] {
  const findings: Finding[] = [];
  const walk = (dir: string, relativeDir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) walk(full, relative);
        continue;
      }
      if (!entry.isFile() || EXCLUDED_FILES.has(entry.name)) continue;
      let text: string;
      try {
        // Lossy UTF-8 decode: binary files are scanned too, like grep, which
        // reported a bare "Binary file matches" — an ASCII personal string
        // inside one still surfaces here, with a line number.
        text = readFileSync(full).toString("utf-8");
      } catch {
        continue; // Unreadable in this checkout; CI's fresh clone has no such files.
      }
      findings.push(...scanText(relative, text));
    }
  };
  walk(root, "");
  return findings;
}

if (import.meta.main) {
  const root = resolve(process.argv[2] ?? process.cwd());
  const findings = scanTree(root);
  if (findings.length === 0) {
    console.log("Leakage gate clean.");
    process.exit(0);
  }
  console.error("Personal strings found outside allowed locations:");
  for (const finding of findings) {
    console.error(`  ${finding.file}:${finding.line}: ${finding.text.trim()}`);
  }
  process.exit(1);
}
