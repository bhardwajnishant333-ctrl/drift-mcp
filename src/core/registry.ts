// Normalised package metadata from npm and PyPI.

import { DriftError, getJson, type HttpOptions } from "./http.js";
import { compareVersions, isPrerelease } from "./version.js";

export type Ecosystem = "npm" | "pypi";

export interface VersionInfo {
  version: string;
  date: string | null; // ISO
  prerelease: boolean;
  yanked?: boolean;
  deprecated?: string;
}

export interface Archive {
  url: string;
  kind: "tgz" | "zip";
  size?: number;
}

export interface PackageInfo {
  ecosystem: Ecosystem;
  name: string;
  latest: string;
  versions: VersionInfo[]; // ascending
  github: { owner: string; repo: string; directory?: string } | null;
  homepage?: string;
  changelogUrl?: string;
  description?: string;
  /** Archive for a version (lazy, since npm/PyPI give these per version). */
  archiveFor(version: string): Archive | null;
}

const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i;
const PYPI_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

export function validatePackageName(ecosystem: Ecosystem, name: string): string {
  const n = name.trim();
  const ok = n.length > 0 && n.length <= 214 && (ecosystem === "npm" ? NPM_NAME : PYPI_NAME).test(n);
  if (!ok) throw new DriftError(`"${name}" is not a valid ${ecosystem} package name`);
  return n;
}

export function parseGithub(url: unknown): { owner: string; repo: string } | null {
  if (typeof url !== "string") return null;
  const m = url.match(/github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/#?].*)?$/i);
  if (!m) return null;
  const [, owner, repo] = m;
  if (!owner || !repo || owner === "sponsors" || repo === "") return null;
  return { owner, repo };
}

// ---------- npm ----------

interface NpmDoc {
  name: string;
  description?: string;
  "dist-tags"?: Record<string, string>;
  time?: Record<string, string>;
  versions?: Record<string, { deprecated?: string; dist?: { tarball?: string; unpackedSize?: number } }>;
  repository?: { url?: string; directory?: string } | string;
  homepage?: string;
}

async function npmInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const encoded = name.startsWith("@") ? "@" + encodeURIComponent(name.slice(1)) : encodeURIComponent(name);
  const doc = await getJson<NpmDoc>(`https://registry.npmjs.org/${encoded}`, opts);
  if (!doc || !doc.versions) throw new DriftError(`npm package "${name}" not found`, 404);
  const time = doc.time ?? {};
  const versions: VersionInfo[] = Object.keys(doc.versions)
    .map((v) => ({
      version: v,
      date: time[v] ?? null,
      prerelease: isPrerelease(v),
      deprecated: doc.versions![v]?.deprecated,
    }))
    .sort((a, b) => compareVersions(a.version, b.version));
  const repoField = typeof doc.repository === "string" ? { url: doc.repository } : doc.repository;
  let gh = parseGithub(repoField?.url);
  // npm shorthand "owner/repo" or "github:owner/repo"
  if (!gh && typeof repoField?.url === "string") {
    const m = repoField.url.match(/^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (m) gh = { owner: m[1], repo: m[2] };
  }
  const latest = doc["dist-tags"]?.latest ?? versions.filter((v) => !v.prerelease).at(-1)?.version ?? versions.at(-1)!.version;
  return {
    ecosystem: "npm",
    name: doc.name,
    latest,
    versions,
    github: gh ? { ...gh, directory: repoField?.directory } : null,
    homepage: doc.homepage,
    description: doc.description,
    archiveFor(version) {
      const tarball = doc.versions?.[version]?.dist?.tarball;
      return tarball ? { url: tarball, kind: "tgz" } : null;
    },
  };
}

// ---------- PyPI ----------

interface PypiFile {
  filename: string;
  url: string;
  packagetype: string;
  upload_time_iso_8601?: string;
  size?: number;
  yanked?: boolean;
}
interface PypiDoc {
  info: {
    name: string;
    version: string;
    summary?: string;
    home_page?: string;
    project_urls?: Record<string, string> | null;
  };
  releases: Record<string, PypiFile[]>;
}

function pickPypiArchive(files: PypiFile[]): Archive | null {
  const live = files.filter((f) => !f.yanked);
  const wheels = live.filter((f) => f.packagetype === "bdist_wheel");
  const pure = wheels.find((f) => /-py3-none-any\.whl$|-py2\.py3-none-any\.whl$/.test(f.filename));
  // Compiled wheels still carry the .py/.pyi API surface; prefer the smallest one.
  const wheel = pure ?? wheels.sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0];
  if (wheel) return { url: wheel.url, kind: "zip", size: wheel.size };
  const sdist = live.find((f) => f.packagetype === "sdist" && f.filename.endsWith(".tar.gz"));
  if (sdist) return { url: sdist.url, kind: "tgz", size: sdist.size };
  const sdistZip = live.find((f) => f.packagetype === "sdist" && f.filename.endsWith(".zip"));
  return sdistZip ? { url: sdistZip.url, kind: "zip", size: sdistZip.size } : null;
}

async function pypiInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const doc = await getJson<PypiDoc>(`https://pypi.org/pypi/${encodeURIComponent(name)}/json`, opts);
  if (!doc) throw new DriftError(`PyPI package "${name}" not found`, 404);
  const versions: VersionInfo[] = Object.entries(doc.releases)
    .filter(([, files]) => files.length > 0)
    .map(([v, files]) => {
      const dates = files.map((f) => f.upload_time_iso_8601).filter(Boolean).sort() as string[];
      return {
        version: v,
        date: dates[0] ?? null,
        prerelease: isPrerelease(v),
        yanked: files.every((f) => f.yanked),
      };
    })
    .sort((a, b) => compareVersions(a.version, b.version));
  const urls = doc.info.project_urls ?? {};
  let gh = null as ReturnType<typeof parseGithub>;
  let changelogUrl: string | undefined;
  for (const [k, u] of Object.entries(urls)) {
    if (/change|release|history|news/i.test(k)) changelogUrl ??= u;
    if (/source|repo|code|github|homepage/i.test(k)) gh ??= parseGithub(u);
  }
  for (const u of Object.values(urls)) gh ??= parseGithub(u);
  gh ??= parseGithub(doc.info.home_page);
  if (!versions.length) throw new DriftError(`PyPI package "${name}" has no released files`, 404);
  return {
    ecosystem: "pypi",
    name: doc.info.name,
    latest: doc.info.version,
    versions,
    github: gh,
    homepage: doc.info.home_page ?? undefined,
    changelogUrl,
    description: doc.info.summary,
    archiveFor(version) {
      const files = doc.releases[version];
      return files ? pickPypiArchive(files) : null;
    },
  };
}

export async function getPackage(ecosystem: Ecosystem, name: string, opts: HttpOptions = {}): Promise<PackageInfo> {
  const n = validatePackageName(ecosystem, name);
  return ecosystem === "npm" ? npmInfo(n, opts) : pypiInfo(n, opts);
}

/** Resolve "latest", an exact version, or a loose one like "4" / "4.1" to a published version. */
export function resolveVersion(pkg: PackageInfo, requested?: string): string {
  if (!requested || requested === "latest") return pkg.latest;
  const exact = pkg.versions.find((v) => v.version === requested || v.version === requested.replace(/^v/, ""));
  if (exact) return exact.version;
  const prefix = requested.replace(/^v/, "").replace(/\.x$/i, "");
  const candidates = pkg.versions.filter((v) => !v.prerelease && (v.version === prefix || v.version.startsWith(prefix + ".")));
  if (candidates.length) return candidates.at(-1)!.version;
  throw new DriftError(`${pkg.name} has no published version matching "${requested}"`);
}
