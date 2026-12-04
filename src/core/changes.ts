// Release notes: GitHub Releases first, CHANGELOG files as fallback. Then classify each line.

import { getJson, getText, type HttpOptions } from "./http.js";
import type { PackageInfo } from "./registry.js";
import { compareVersions, versionFromTag } from "./version.js";

export interface ReleaseNote {
  version: string;
  title: string;
  date: string | null;
  url: string | null;
  body: string;
  source: "github-release" | "changelog";
}

export type ChangeKind = "breaking" | "removed" | "deprecated" | "renamed" | "added" | "fixed";

export interface ClassifiedLine {
  kind: ChangeKind;
  version: string;
  text: string;
}

interface GhRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  published_at: string | null;
  draft: boolean;
}

function scopeHint(pkg: PackageInfo): string[] {
  // In monorepos tags look like "@scope/pkg@1.2.3" or "pkg-v1.2.3"; keep tags that name this package when any do.
  const bare = pkg.name.split(/[/:]/).at(-1) ?? pkg.name;
  return [pkg.name.toLowerCase(), bare.toLowerCase()].filter((h) => h.length > 1);
}

async function githubReleases(pkg: PackageInfo, opts: HttpOptions): Promise<ReleaseNote[]> {
  if (!pkg.github) return [];
  const { owner, repo } = pkg.github;
  const all: GhRelease[] = [];
  for (let page = 1; page <= 3; page++) {
    const batch = await getJson<GhRelease[]>(
      `https://api.github.com/repos/${owner}/${repo}/releases?per_page=100&page=${page}`,
      opts,
      "application/vnd.github+json",
    );
    if (!batch || !batch.length) break;
    all.push(...batch.filter((r) => !r.draft));
    if (batch.length < 100) break;
  }
  if (!all.length) return [];
  const hints = scopeHint(pkg);
  const named = all.filter((r) => hints.some((h) => r.tag_name.toLowerCase().includes(h)));
  // Only narrow to package-named tags when the repo clearly publishes several packages.
  const pool = named.length >= 3 && named.length < all.length ? named : all;
  const notes: ReleaseNote[] = [];
  for (const r of pool) {
    const v = versionFromTag(r.tag_name) ?? versionFromTag(r.name ?? "");
    if (!v) continue;
    notes.push({
      version: v,
      title: r.name || r.tag_name,
      date: r.published_at,
      url: r.html_url,
      body: (r.body ?? "").slice(0, 20000),
      source: "github-release",
    });
  }
  return notes;
}

const CHANGELOG_FILES = ["CHANGELOG.md", "HISTORY.md", "CHANGES.md", "RELEASES.md", "NEWS.md", "docs/changelog.md", "CHANGELOG.rst", "CHANGES.rst", "HISTORY.rst"];

async function changelogFile(pkg: PackageInfo, opts: HttpOptions): Promise<ReleaseNote[]> {
  if (!pkg.github) return [];
  const { owner, repo, directory } = pkg.github;
  const dirs = directory ? [directory.replace(/^\/+|\/+$/g, "") + "/", ""] : [""];
  for (const dir of dirs) {
    for (const file of CHANGELOG_FILES) {
      const path = `${dir}${file}`;
      if (!/^[A-Za-z0-9_./-]+$/.test(path) || path.includes("..")) continue;
      const text = await getText(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${path}`, opts).catch(() => null);
      if (!text) continue;
      const notes = splitChangelog(text, `https://github.com/${owner}/${repo}/blob/HEAD/${path}`);
      if (notes.length) return notes;
    }
  }
  return [];
}

/** Split a markdown/rst changelog into per-version sections by headings that contain a version. */
export function splitChangelog(text: string, url: string): ReleaseNote[] {
  const lines = text.split(/\r?\n/);
  const notes: ReleaseNote[] = [];
  let cur: ReleaseNote | null = null;
  const heading = (i: number): string | null => {
    const l = lines[i];
    if (/^#{1,4}\s+/.test(l)) return l.replace(/^#{1,4}\s+/, "");
    // rst: a line followed by ==== / ---- / ~~~~ underline
    const next = lines[i + 1];
    if (next && /^[=\-~^]{3,}\s*$/.test(next) && l.trim() && !/^[=\-~^]+$/.test(l)) return l;
    return null;
  };
  for (let i = 0; i < lines.length; i++) {
    const h = heading(i);
    const v = h ? versionFromTag(h.replace(/\(.*?\d{4}.*?\)/g, "")) : null;
    if (h && v && /\d+\.\d+/.test(h) && h.length < 160) {
      if (cur) notes.push(cur);
      const date = h.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? null;
      cur = { version: v, title: h.trim(), date, url, body: "", source: "changelog" };
      continue;
    }
    if (cur && cur.body.length < 20000) cur.body += lines[i] + "\n";
  }
  if (cur) notes.push(cur);
  return notes;
}

export async function getReleaseNotes(pkg: PackageInfo, opts: HttpOptions): Promise<{ notes: ReleaseNote[]; warning?: string }> {
  let warning: string | undefined;
  let notes: ReleaseNote[] = [];
  try {
    notes = await githubReleases(pkg, opts);
  } catch (e) {
    warning = (e as Error).message;
  }
  // Many projects tag releases with empty bodies and keep the real notes in a CHANGELOG.
  const useful = notes.filter((n) => n.body.trim().length > 40);
  if (useful.length < Math.min(3, notes.length || 3)) {
    const fromFile = await changelogFile(pkg, opts).catch(() => []);
    if (fromFile.length) notes = fromFile;
  }
  if (!pkg.github) warning = "No GitHub repository is listed for this package, so release notes are unavailable; version and date data still come from the registry.";
  // de-dupe by version, keep the longest body
  const byVersion = new Map<string, ReleaseNote>();
  for (const n of notes) {
    const prev = byVersion.get(n.version);
    if (!prev || n.body.length > prev.body.length) byVersion.set(n.version, n);
  }
  return { notes: [...byVersion.values()].sort((a, b) => compareVersions(a.version, b.version)), warning };
}

const RULES: [ChangeKind, RegExp][] = [
  ["breaking", /\bbreaking\b|⚠️|\bbackwards?[- ]incompatible\b|\bno longer (supports?|accepts?|works?|available|exported)\b|\bdrop(ped|s)? support\b|\bminimum (supported )?(node|python|version)\b|\brequires? (node|python) ?(>=|\d)/i],
  ["removed", /\bremov(ed|es|e|ing)\b|\bdelet(ed|es)\b|\bdropp?ed\b/i],
  ["deprecated", /\bdeprecat(ed|es|e|ion|ing)\b|\bsoft[- ]deprecat/i],
  ["renamed", /\brenam(ed|es|e|ing)\b|\bmoved (to|from|into)\b|\breplaced (by|with)\b|\bin favou?r of\b/i],
  ["added", /^(\s*[-*]\s*)?(feat|add(ed|s)?|new|introduc(e|ed|es))\b|\bnew (api|option|method|function|hook|parameter|flag|class)\b/i],
  ["fixed", /^(\s*[-*]\s*)?(fix(ed|es)?|bug ?fix)\b/i],
];

/** Pull the lines that matter for code generation out of release notes. */
export function classify(notes: ReleaseNote[], kinds: ChangeKind[] = ["breaking", "removed", "deprecated", "renamed", "added"]): ClassifiedLine[] {
  const out: ClassifiedLine[] = [];
  for (const n of notes) {
    let section = "";
    for (const rawLine of n.body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#{1,6}\s/.test(line) || /^\*\*[^*]+\*\*:?$/.test(line)) {
        section = line.toLowerCase();
        continue;
      }
      if (line.length < 8 || /^(\[|<!--|!\[|full changelog|\*\*full changelog)/i.test(line)) continue;
      if (/^(@\w|[-*]\s*@[\w-]+ made their first contribution)/i.test(line)) continue;
      const text = cleanLine(line);
      if (text.length < 8) continue;
      let kind: ChangeKind | null = null;
      // A section heading like "### Breaking Changes" or "Deprecations" applies to the bullets under it.
      if (/breaking|major/.test(section)) kind = "breaking";
      else if (/remov/.test(section)) kind = "removed";
      else if (/deprecat/.test(section)) kind = "deprecated";
      for (const [k, re] of RULES) {
        if (re.test(line)) {
          // keep a stronger section kind over a weaker line kind
          if (!kind || rank(k) < rank(kind)) kind = k;
          break;
        }
      }
      if (!kind && /feature|added|new/.test(section) && /^[-*]/.test(line)) kind = "added";
      if (kind && kinds.includes(kind)) out.push({ kind, version: n.version, text });
    }
  }
  return out;
}

function rank(k: ChangeKind): number {
  return ["breaking", "removed", "deprecated", "renamed", "added", "fixed"].indexOf(k);
}

function cleanLine(line: string): string {
  return line
    .replace(/^[-*+]\s+/, "")
    .replace(/\(\[?#\d+\]?\([^)]*\)\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\s+by @[\w-]+ in https?:\/\/\S+/gi, "")
    .replace(/https?:\/\/github\.com\/\S+\/pull\/\d+/g, "")
    .replace(/\(\s*[0-9a-f]{7,40}\s*\)/g, "")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(0, 300);
}
