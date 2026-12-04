// The four DRIFT tools, independent of any MCP transport.

import { readTgz, readZip, tarMember, type ArchiveFile, type ReadLimits } from "./archive.js";
import { classify, getReleaseNotes, type ChangeKind, type ClassifiedLine } from "./changes.js";
import { DriftError, getBytes, getStream, type HttpOptions } from "./http.js";
import { ECOSYSTEM_LABEL, getPackage, resolveVersion, type Archive, type Ecosystem, type PackageInfo, type VersionInfo } from "./registry.js";
import { fileFilter, findSymbol, type SymbolStatus } from "./symbols.js";
import { compareVersions, major, parseVersion } from "./version.js";

export interface ToolResult {
  text: string;
  data: Record<string, unknown>;
}

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : "unknown date");
const KIND_LABEL: Record<ChangeKind, string> = {
  breaking: "Breaking",
  removed: "Removed",
  deprecated: "Deprecated",
  renamed: "Renamed / moved",
  added: "New",
  fixed: "Fixed",
};

function parseSince(since: string | undefined): { kind: "date"; date: string } | { kind: "version"; version: string } {
  if (!since) {
    const d = new Date();
    d.setUTCFullYear(d.getUTCFullYear() - 1);
    return { kind: "date", date: d.toISOString().slice(0, 10) };
  }
  const s = since.trim();
  if (/^\d{4}-\d{2}(-\d{2})?$/.test(s)) return { kind: "date", date: s.length === 7 ? `${s}-01` : s };
  if (parseVersion(s)) return { kind: "version", version: s.replace(/^v/, "") };
  throw new DriftError(`"since" must be a date (YYYY-MM or YYYY-MM-DD) or a version, got "${since}"`);
}

function groupLines(lines: ClassifiedLine[], perKind: number): string {
  const order: ChangeKind[] = ["breaking", "removed", "deprecated", "renamed", "added"];
  const parts: string[] = [];
  for (const k of order) {
    const ls = lines.filter((l) => l.kind === k);
    if (!ls.length) continue;
    parts.push(`**${KIND_LABEL[k]}** (${ls.length})`);
    for (const l of ls.slice(0, perKind)) parts.push(`- \`${l.version}\` ${l.text}`);
    if (ls.length > perKind) parts.push(`- …${ls.length - perKind} more`);
  }
  return parts.join("\n");
}

// ---------------------------------------------------------------- whats_new

export async function whatsNew(
  args: { package: string; ecosystem: Ecosystem; since?: string; include_prereleases?: boolean },
  opts: HttpOptions,
): Promise<ToolResult> {
  const pkg = await getPackage(args.ecosystem, args.package, opts);
  const since = parseSince(args.since);
  const pool = pkg.versions.filter((v) => (args.include_prereleases ? true : !v.prerelease) && !v.yanked);
  const isNew = (v: VersionInfo) =>
    since.kind === "date" ? !!v.date && v.date.slice(0, 10) > since.date : compareVersions(v.version, since.version) > 0;
  const after = pool.filter(isNew);
  const before = pool.filter((v) => !isNew(v));
  const baseline = before.at(-1) ?? null;
  const latestInfo = pkg.versions.find((v) => v.version === pkg.latest);

  const majorsCrossed = baseline
    ? [...new Set(after.map((v) => major(v.version)).filter((m) => m > major(baseline.version)))]
    : [];

  const sinceLabel = since.kind === "date" ? `since ${since.date}` : `after ${since.version}`;
  const out: string[] = [];
  out.push(`## ${pkg.name} (${ECOSYSTEM_LABEL[pkg.ecosystem]}): what changed ${sinceLabel}`);
  out.push(
    `Latest: **${pkg.latest}** (${day(latestInfo?.date)})` +
      (baseline ? ` · Last release before the cutoff: **${baseline.version}** (${day(baseline.date)})` : ""),
  );
  if (latestInfo?.deprecated) out.push(`⚠ The latest version is marked deprecated: "${latestInfo.deprecated}"`);
  out.push(...notesBlock(pkg));

  let lines: ClassifiedLine[] = [];
  let warning: string | undefined;
  if (!after.length) {
    out.push(
      `No ${args.include_prereleases ? "" : "stable "}releases ${sinceLabel}` +
        (pkg.notes.length ? " at this name, but see the warning above." : `. Knowledge as of ${baseline?.version ?? "the cutoff"} is current.`),
    );
  } else {
    out.push(
      `${after.length} release${after.length === 1 ? "" : "s"} ${sinceLabel}` +
        (majorsCrossed.length ? `, crossing **major version${majorsCrossed.length > 1 ? "s" : ""} ${majorsCrossed.join(", ")}**: expect breaking API changes.` : ", no new major version."),
    );
    const rel = await getReleaseNotes(pkg, opts);
    warning = rel.warning;
    const top = after.at(-1)!.version;
    const range = rel.notes.filter((n) => {
      if (!args.include_prereleases && parseVersion(n.version)?.pre) return false;
      if (compareVersions(n.version, top) > 0) return false;
      return baseline ? compareVersions(n.version, baseline.version) > 0 : after.some((v) => compareVersions(v.version, n.version) === 0);
    });
    lines = classify(range);
    if (lines.length) {
      out.push("");
      out.push(groupLines(lines, 8));
    } else if (rel.notes.length) {
      out.push("Release notes exist but no breaking, deprecation or new-API lines were detected in this range.");
    }
    const recent = after.slice(-6).reverse();
    out.push("");
    out.push(`Recent: ${recent.map((v) => `${v.version} (${day(v.date)})`).join(", ")}`);
  }
  if (warning) out.push(`\nNote: ${warning}`);
  const prov = provenance(pkg);
  out.push(prov.text);
  out.push(`Before writing code against ${pkg.name}, prefer the latest API. Use verify_symbol to confirm a specific function or class exists.`);

  return {
    text: out.join("\n"),
    data: {
      package: pkg.name,
      ecosystem: pkg.ecosystem,
      latest: pkg.latest,
      latestDate: latestInfo?.date ?? null,
      baseline: baseline?.version ?? null,
      releasesSince: after.map((v) => ({ version: v.version, date: v.date })),
      majorsCrossed,
      changes: lines,
      notes: pkg.notes,
      provenance: prov.data,
    },
  };
}

// ---------------------------------------------------------------- verify_symbol

export async function verifySymbol(
  args: { package: string; ecosystem: Ecosystem; symbol: string; version?: string },
  opts: HttpOptions,
): Promise<ToolResult> {
  const symbol = args.symbol.trim();
  if (!/^[A-Za-z_$][\w$]*(?:[.#:]+[A-Za-z_$][\w$]*)*$/.test(symbol) || symbol.length > 200) {
    throw new DriftError(`"${args.symbol}" is not an identifier. Pass a name like "createClient" or "Client.chat.completions.create".`);
  }
  const pkg = await getPackage(args.ecosystem, args.package, opts);
  const version = resolveVersion(pkg, args.version);
  const archive = pkg.archiveFor(version);
  if (!archive) throw new DriftError(`No downloadable archive for ${pkg.name}@${version}`);
  const { include } = fileFilter(pkg.ecosystem);

  const segments = symbol.split(/[.#:]+/).filter(Boolean);
  const stats = { scanned: 0 };
  // Only files that mention one of the symbol's segments are kept in memory.
  const limits = { maxUnpackedBytes: 60_000_000, maxFiles: 6000, maxFileBytes: 3_000_000, include, stats, keep: (t: string) => segments.some((seg) => t.includes(seg)) };
  const [files, rel] = await Promise.all([
    readArchive(archive, limits, opts, pkg, version),
    getReleaseNotes(pkg, opts).catch(() => ({ notes: [], warning: undefined })),
  ]);
  const res = findSymbol(files, pkg.ecosystem, symbol);

  // Release-note lines that mention the symbol are the strongest signal for renames and removals.
  const mentionRe = new RegExp(`\\b${res.target.replace(/[$]/g, "\\$")}\\b`);
  const mentions = classify(rel.notes, ["breaking", "removed", "deprecated", "renamed", "added"]).filter((l) => mentionRe.test(l.text)).slice(-6);

  const verdict: Record<SymbolStatus, string> = {
    exported: `✅ \`${res.target}\` is exported by ${pkg.name}@${version}.`,
    defined: `✅ \`${res.target}\` is defined in ${pkg.name}@${version} (as a declaration or member, not necessarily a top-level export).`,
    referenced: `⚠ \`${res.target}\` only appears as a reference in ${pkg.name}@${version}; no declaration was found. It may be internal, generated, or re-exported dynamically.`,
    absent: `❌ \`${res.target}\` does not appear anywhere in the published files of ${pkg.name}@${version}. Do not use it.`,
  };
  const out: string[] = [`## verify_symbol: ${symbol} in ${pkg.name}@${version}`, verdict[res.status]];
  if (res.scopedTo) out.push(`Matches narrowed to files under \`${res.scopedTo}\`, the parent in \`${symbol}\`.`);
  else if (symbol.includes(".") && res.status !== "absent") out.push(`⚠ Found \`${res.target}\`, but not in a file named after its parent; confirm the full path \`${symbol}\` before relying on it.`);
  if (res.parentsMissing.length) out.push(`⚠ Parent segment${res.parentsMissing.length > 1 ? "s" : ""} not found: ${res.parentsMissing.map((s) => `\`${s}\``).join(", ")}.`);
  if (res.hits.length) {
    out.push("");
    for (const h of res.hits.slice(0, 5)) out.push(`- ${h.file}:${h.line} → \`${h.code}\``);
    if (res.totalHits > 5) out.push(`- …${res.totalHits - 5} more matches`);
  }
  if (mentions.length) {
    out.push("\nRelease notes mentioning it:");
    for (const m of mentions) out.push(`- \`${m.version}\` [${KIND_LABEL[m.kind]}] ${m.text}`);
  }
  if (version !== pkg.latest) out.push(`\nChecked ${version}; latest is ${pkg.latest}.`);
  out.push(...notesBlock(pkg));
  if (archive.note) out.push(archive.note);
  out.push(`Scanned ${stats.scanned} files from the published package archive.`);
  if (stats.scanned === 0) out.push(`⚠ No readable source or API files were found in this archive, so absence here is not proof the symbol is missing.`);
  const prov = provenance(pkg, [archive.url]);
  out.push(prov.text);

  return {
    text: out.join("\n"),
    data: {
      package: pkg.name,
      ecosystem: pkg.ecosystem,
      version,
      latest: pkg.latest,
      symbol,
      status: res.status,
      hits: res.hits,
      parentsMissing: res.parentsMissing,
      releaseNoteMentions: mentions,
      filesScanned: stats.scanned,
      archive: archive.url,
      provenance: prov.data,
    },
  };
}

// ---------------------------------------------------------------- migrate

export async function migrate(
  args: { package: string; ecosystem: Ecosystem; from: string; to?: string; include_new_features?: boolean },
  opts: HttpOptions,
): Promise<ToolResult> {
  const pkg = await getPackage(args.ecosystem, args.package, opts);
  const from = resolveVersion(pkg, args.from);
  const to = resolveVersion(pkg, args.to);
  if (compareVersions(from, to) >= 0) {
    return {
      text: `${pkg.name}: ${from} is not older than ${to}. Nothing to migrate.`,
      data: { package: pkg.name, from, to, steps: [] },
    };
  }
  const rel = await getReleaseNotes(pkg, opts);
  const range = rel.notes.filter((n) => compareVersions(n.version, from) > 0 && compareVersions(n.version, to) <= 0);
  const kinds: ChangeKind[] = ["breaking", "removed", "deprecated", "renamed"];
  if (args.include_new_features) kinds.push("added");
  const lines = classify(range, kinds);
  const majors = [...new Set(pkg.versions.filter((v) => !v.prerelease && compareVersions(v.version, from) > 0 && compareVersions(v.version, to) <= 0).map((v) => major(v.version)))].filter((m) => m > major(from));

  const out: string[] = [`## Migrate ${pkg.name} (${ECOSYSTEM_LABEL[pkg.ecosystem]}) ${from} → ${to}`];
  out.push(...notesBlock(pkg));
  out.push(majors.length ? `Crosses major version${majors.length > 1 ? "s" : ""} ${majors.join(", ")}. Read the breaking items first.` : "No major version boundary in this range.");
  out.push(`${range.length} release note${range.length === 1 ? "" : "s"} in range.`);
  if (lines.length) {
    out.push("");
    out.push(groupLines(lines, 15));
  } else {
    out.push(range.length ? "No breaking, removal, deprecation or rename lines were detected in the notes." : "No release notes were found for this range.");
  }
  const guides = range.filter((n) => /migrat|upgrad/i.test(n.body)).map((n) => n.url).filter(Boolean);
  if (guides.length) out.push(`\nNotes that mention a migration or upgrade guide: ${[...new Set(guides)].slice(0, 4).join(" · ")}`);
  if (rel.warning) out.push(`\nNote: ${rel.warning}`);
  const prov = provenance(pkg);
  out.push(prov.text);

  return {
    text: out.join("\n"),
    data: { package: pkg.name, ecosystem: pkg.ecosystem, from, to, majorsCrossed: majors, changes: lines, notesInRange: range.map((n) => ({ version: n.version, url: n.url })), provenance: prov.data },
  };
}

// ---------------------------------------------------------------- check_dependencies

export async function checkDependencies(
  args: { ecosystem: Ecosystem; dependencies: { name: string; version?: string }[] },
  opts: HttpOptions,
): Promise<ToolResult> {
  const deps = args.dependencies.slice(0, 40);
  const results: Record<string, unknown>[] = [];
  const queue = [...deps];
  const worker = async () => {
    for (let d = queue.shift(); d; d = queue.shift()) {
      try {
        const pkg = await getPackage(args.ecosystem, d.name, opts);
        const cleaned = d.version?.replace(/^[\^~>=<\s]+/, "").split(/\s|\|\|/)[0];
        let current: string | null = null;
        try {
          current = cleaned ? resolveVersion(pkg, cleaned) : null;
        } catch {
          current = cleaned ?? null;
        }
        const latestInfo = pkg.versions.find((v) => v.version === pkg.latest);
        const behind = current ? major(pkg.latest) - major(current) : null;
        results.push({
          name: pkg.name,
          current,
          latest: pkg.latest,
          latestDate: latestInfo?.date ?? null,
          majorsBehind: behind,
          deprecated: pkg.versions.find((v) => v.version === current)?.deprecated ?? latestInfo?.deprecated ?? null,
          notes: pkg.notes,
        });
      } catch (e) {
        results.push({ name: d.name, error: (e as Error).message });
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  results.sort((a, b) => Number(b.majorsBehind ?? -1) - Number(a.majorsBehind ?? -1));

  const out: string[] = [`## Dependency drift (${ECOSYSTEM_LABEL[args.ecosystem]}, ${results.length} package${results.length === 1 ? "" : "s"})`];
  const stale = results.filter((r) => Number(r.majorsBehind) > 0);
  out.push(stale.length ? `${stale.length} behind by at least one major version. Run migrate on these before upgrading.` : "Nothing is a major version behind.");
  out.push("");
  for (const r of results) {
    if (r.error) {
      out.push(`- ${r.name}: ${r.error}`);
      continue;
    }
    const tag = Number(r.majorsBehind) > 0 ? ` ⚠ ${r.majorsBehind} major${Number(r.majorsBehind) > 1 ? "s" : ""} behind` : "";
    const dep = r.deprecated ? ` ⚠ deprecated: ${String(r.deprecated).slice(0, 120)}` : "";
    out.push(`- ${r.name}: ${r.current ?? "?"} → latest ${r.latest} (${day(r.latestDate as string)})${tag}${dep}`);
    for (const n of (r.notes as string[] | undefined) ?? []) out.push(`  ⚠ ${n}`);
  }
  if (args.dependencies.length > 40) out.push(`\nOnly the first 40 of ${args.dependencies.length} were checked.`);
  const checkedAt = new Date().toISOString();
  out.push(`\nChecked ${checkedAt.slice(0, 16).replace("T", " ")} UTC against the live registry.`);
  return { text: out.join("\n"), data: { ecosystem: args.ecosystem, results, provenance: { checkedAt } } };
}

/** Every answer says where it came from and when: the registry page, the APIs read, and the check time. */
function provenance(pkg: PackageInfo, extra: string[] = []) {
  const checkedAt = new Date().toISOString();
  const repo = pkg.github ? `https://github.com/${pkg.github.owner}/${pkg.github.repo}` : null;
  const sources = [...new Set([pkg.pageUrl, ...(repo ? [repo] : []), ...pkg.sources, ...extra])];
  const text = `\nSources (checked ${checkedAt.slice(0, 16).replace("T", " ")} UTC): ${[pkg.pageUrl, repo].filter(Boolean).join(" · ")}`;
  return { text, data: { checkedAt, sources } };
}

function notesBlock(pkg: PackageInfo): string[] {
  return pkg.notes.map((n) => `⚠ ${n}`);
}

async function readArchive(archive: Archive, limits: ReadLimits, opts: HttpOptions, pkg: PackageInfo, version: string): Promise<ArchiveFile[]> {
  try {
    switch (archive.kind) {
      case "tgz":
        return await readTgz(await getStream(archive.url, opts), limits);
      case "zip":
        return await readZip(await getBytes(archive.url, opts, 40_000_000), limits);
      case "gem": {
        // A .gem is a plain tar holding data.tar.gz.
        const outer = await getBytes(archive.url, opts, 40_000_000);
        const data = tarMember(outer, (n) => n === "data.tar.gz");
        if (!data) throw new DriftError("gem archive has no data.tar.gz");
        return await readTgz(data, limits);
      }
      case "hex": {
        // A Hex package is a plain tar holding contents.tar.gz.
        const outer = await getBytes(archive.url, opts, 40_000_000);
        const contents = tarMember(outer, (n) => n === "contents.tar.gz");
        if (!contents) throw new DriftError("Hex archive has no contents.tar.gz");
        return await readTgz(contents, limits);
      }
    }
  } catch (e) {
    if (e instanceof DriftError && e.status === 404 && pkg.ecosystem === "maven") {
      throw new DriftError(`${pkg.name}@${version} has no sources jar on Maven Central, so DRIFT cannot read its API. Treat any symbol as unverified.`, 404);
    }
    throw e;
  }
}
