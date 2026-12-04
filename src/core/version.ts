// Version parsing that is good enough for both semver (npm) and PEP 440 (PyPI) ordering.

export interface ParsedVersion {
  raw: string;
  nums: number[];
  pre: boolean; // alpha/beta/rc/dev/canary/next etc.
  preTag: string;
}

const PRE_RE = /(a|b|rc|alpha|beta|dev|pre|canary|next|nightly|insiders|experimental|preview|snapshot)/i;

export function parseVersion(raw: string): ParsedVersion | null {
  const m = raw.trim().replace(/^v/i, "").match(/^(\d+(?:\.\d+)*)(.*)$/);
  if (!m) return null;
  const nums = m[1].split(".").map((n) => Number(n));
  const rest = m[2] ?? "";
  // "+build" metadata and ".postN" are not prereleases.
  const restNoBuild = rest.replace(/\+.*$/, "").replace(/^\.?post\d*$/i, "");
  const pre = restNoBuild.length > 0 && PRE_RE.test(restNoBuild);
  return { raw, nums, pre, preTag: pre ? restNoBuild.replace(/^[-.]/, "") : "" };
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return a.localeCompare(b);
  const len = Math.max(pa.nums.length, pb.nums.length, 3);
  for (let i = 0; i < len; i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (pa.pre !== pb.pre) return pa.pre ? -1 : 1; // 1.0.0-rc < 1.0.0
  return pa.preTag.localeCompare(pb.preTag, undefined, { numeric: true });
}

export function isPrerelease(v: string): boolean {
  return parseVersion(v)?.pre ?? false;
}

export function major(v: string): number {
  return parseVersion(v)?.nums[0] ?? 0;
}

/** Pull the version out of a git tag like "v1.2.3", "zod@3.22.0", "openai-v1.40.0", "pkg/1.2.3". */
export function versionFromTag(tag: string): string | null {
  const matches = tag.match(/\d+\.\d+(?:\.\d+)?(?:[-.]?(?:a|b|rc|alpha|beta|dev|pre|canary|next)\.?\d*)?/gi);
  return matches ? matches[matches.length - 1] : null;
}

/** Loose equality: "1.2" == "1.2.0", "v1.2.3" == "1.2.3". */
export function sameVersion(a: string, b: string): boolean {
  return compareVersions(a, b) === 0 && isPrerelease(a) === isPrerelease(b);
}
