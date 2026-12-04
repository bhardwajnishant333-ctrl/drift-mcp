// Normalised package metadata for ten ecosystems.
// npm, PyPI, crates.io, RubyGems, Packagist, pub.dev and Hex are read from their own registries;
// Go, Maven and NuGet come through Google's deps.dev, which indexes them with publish dates.

import { DriftError, getJson, type HttpOptions } from "./http.js";
import { compareVersions, isPrerelease } from "./version.js";

export const ECOSYSTEMS = ["npm", "pypi", "cargo", "go", "rubygems", "maven", "nuget", "packagist", "pub", "hex"] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];

export const ECOSYSTEM_LABEL: Record<Ecosystem, string> = {
  npm: "npm (JavaScript/TypeScript)",
  pypi: "PyPI (Python)",
  cargo: "crates.io (Rust)",
  go: "Go modules",
  rubygems: "RubyGems (Ruby)",
  maven: "Maven Central (Java/Kotlin/Scala)",
  nuget: "NuGet (.NET)",
  packagist: "Packagist (PHP)",
  pub: "pub.dev (Dart/Flutter)",
  hex: "Hex (Elixir/Erlang)",
};

export interface VersionInfo {
  version: string;
  date: string | null; // ISO
  prerelease: boolean;
  yanked?: boolean;
  deprecated?: string;
}

export type ArchiveKind = "tgz" | "zip" | "gem" | "hex";

export interface Archive {
  url: string;
  kind: ArchiveKind;
  size?: number;
  note?: string;
}

export interface PackageInfo {
  ecosystem: Ecosystem;
  name: string;
  latest: string;
  versions: VersionInfo[]; // ascending
  github: { owner: string; repo: string; directory?: string } | null;
  homepage?: string;
  description?: string;
  /** Human-readable registry page. */
  pageUrl: string;
  /** API endpoints actually read, for provenance. */
  sources: string[];
  /** Extra facts worth telling the model (e.g. Go major versions living at /v2). */
  notes: string[];
  archiveFor(version: string): Archive | null;
}

const NAME_RULES: Record<Ecosystem, RegExp> = {
  npm: /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/i,
  pypi: /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/,
  cargo: /^[A-Za-z][A-Za-z0-9_-]{0,63}$/,
  go: /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}(?:\/[A-Za-z0-9._~-]+)+$/,
  rubygems: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  maven: /^[A-Za-z0-9][A-Za-z0-9._-]*:[A-Za-z0-9][A-Za-z0-9._-]*$/,
  nuget: /^[A-Za-z0-9][A-Za-z0-9._-]*$/,
  packagist: /^[a-z0-9](?:[_.-]?[a-z0-9]+)*\/[a-z0-9](?:(?:[_.]|-{1,2})?[a-z0-9]+)*$/,
  pub: /^[a-z_][a-z0-9_]*$/,
  hex: /^[a-z][a-z0-9_]*$/,
};

const NAME_HINT: Record<Ecosystem, string> = {
  npm: '"react" or "@scope/name"',
  pypi: '"pydantic"',
  cargo: '"serde"',
  go: 'a module path like "github.com/gin-gonic/gin"',
  rubygems: '"rails"',
  maven: '"groupId:artifactId", e.g. "com.google.code.gson:gson"',
  nuget: '"Newtonsoft.Json"',
  packagist: '"vendor/package", e.g. "laravel/framework"',
  pub: '"http"',
  hex: '"phoenix"',
};

export function validatePackageName(ecosystem: Ecosystem, name: string): string {
  const n = name.trim();
  if (!n || n.length > 214 || n.includes("..") || !NAME_RULES[ecosystem].test(n)) {
    throw new DriftError(`"${name}" is not a valid ${ecosystem} package name. Expected ${NAME_HINT[ecosystem]}.`);
  }
  return n;
}

export function parseGithub(url: unknown): { owner: string; repo: string; directory?: string } | null {
  if (typeof url !== "string") return null;
  const m = url.match(/github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/tree\/[^/]+\/([^?#]+))?(?:[/#?].*)?$/i);
  if (!m) return null;
  const [, owner, repo, directory] = m;
  if (!owner || !repo || owner === "sponsors") return null;
  return directory ? { owner, repo, directory: directory.replace(/\/+$/, "") } : { owner, repo };
}

const sortVersions = (vs: VersionInfo[]) => vs.sort((a, b) => compareVersions(a.version, b.version));
const latestStable = (vs: VersionInfo[]) => vs.filter((v) => !v.prerelease && !v.yanked).at(-1)?.version ?? vs.at(-1)!.version;

// ---------------------------------------------------------------- npm

interface NpmDoc {
  name: string;
  description?: string;
  "dist-tags"?: Record<string, string>;
  time?: Record<string, string>;
  versions?: Record<string, { deprecated?: string; dist?: { tarball?: string } }>;
  repository?: { url?: string; directory?: string } | string;
  homepage?: string;
}

async function npmInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const encoded = name.startsWith("@") ? "@" + encodeURIComponent(name.slice(1)) : encodeURIComponent(name);
  const api = `https://registry.npmjs.org/${encoded}`;
  const doc = await getJson<NpmDoc>(api, opts);
  if (!doc || !doc.versions) throw new DriftError(`npm package "${name}" not found`, 404);
  const time = doc.time ?? {};
  const versions = sortVersions(
    Object.keys(doc.versions).map((v) => ({ version: v, date: time[v] ?? null, prerelease: isPrerelease(v), deprecated: doc.versions![v]?.deprecated })),
  );
  const repoField = typeof doc.repository === "string" ? { url: doc.repository } : doc.repository;
  let gh = parseGithub(repoField?.url);
  if (!gh && typeof repoField?.url === "string") {
    const m = repoField.url.match(/^(?:github:)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    if (m) gh = { owner: m[1], repo: m[2] };
  }
  if (gh && repoField?.directory) gh.directory = repoField.directory;
  return {
    ecosystem: "npm",
    name: doc.name,
    latest: doc["dist-tags"]?.latest ?? latestStable(versions),
    versions,
    github: gh,
    homepage: doc.homepage,
    description: doc.description,
    pageUrl: `https://www.npmjs.com/package/${doc.name}`,
    sources: [api],
    notes: [],
    archiveFor(version) {
      const tarball = doc.versions?.[version]?.dist?.tarball;
      return tarball ? { url: tarball, kind: "tgz" } : null;
    },
  };
}

// ---------------------------------------------------------------- PyPI

interface PypiFile { filename: string; url: string; packagetype: string; upload_time_iso_8601?: string; size?: number; yanked?: boolean }
interface PypiDoc {
  info: { name: string; version: string; summary?: string; home_page?: string; project_urls?: Record<string, string> | null };
  releases: Record<string, PypiFile[]>;
}

function pickPypiArchive(files: PypiFile[]): Archive | null {
  const live = files.filter((f) => !f.yanked);
  const wheels = live.filter((f) => f.packagetype === "bdist_wheel");
  const pure = wheels.find((f) => /-py3-none-any\.whl$|-py2\.py3-none-any\.whl$/.test(f.filename));
  const wheel = pure ?? [...wheels].sort((a, b) => (a.size ?? 0) - (b.size ?? 0))[0];
  if (wheel) return { url: wheel.url, kind: "zip", size: wheel.size };
  const sdist = live.find((f) => f.packagetype === "sdist" && f.filename.endsWith(".tar.gz"));
  if (sdist) return { url: sdist.url, kind: "tgz", size: sdist.size };
  const sdistZip = live.find((f) => f.packagetype === "sdist" && f.filename.endsWith(".zip"));
  return sdistZip ? { url: sdistZip.url, kind: "zip", size: sdistZip.size } : null;
}

async function pypiInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const api = `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
  const doc = await getJson<PypiDoc>(api, opts);
  if (!doc) throw new DriftError(`PyPI package "${name}" not found`, 404);
  const versions = sortVersions(
    Object.entries(doc.releases)
      .filter(([, files]) => files.length > 0)
      .map(([v, files]) => ({
        version: v,
        date: (files.map((f) => f.upload_time_iso_8601).filter(Boolean).sort() as string[])[0] ?? null,
        prerelease: isPrerelease(v),
        yanked: files.every((f) => f.yanked),
      })),
  );
  if (!versions.length) throw new DriftError(`PyPI package "${name}" has no released files`, 404);
  const urls = doc.info.project_urls ?? {};
  let gh: ReturnType<typeof parseGithub> = null;
  for (const [k, u] of Object.entries(urls)) if (/source|repo|code|github|homepage/i.test(k)) gh ??= parseGithub(u);
  for (const u of Object.values(urls)) gh ??= parseGithub(u);
  gh ??= parseGithub(doc.info.home_page);
  return {
    ecosystem: "pypi",
    name: doc.info.name,
    latest: doc.info.version,
    versions,
    github: gh,
    homepage: doc.info.home_page ?? undefined,
    description: doc.info.summary,
    pageUrl: `https://pypi.org/project/${doc.info.name}/`,
    sources: [api],
    notes: [],
    archiveFor(version) {
      const files = doc.releases[version];
      return files ? pickPypiArchive(files) : null;
    },
  };
}

// ---------------------------------------------------------------- crates.io

interface CratesDoc {
  crate: { name: string; description?: string; repository?: string; homepage?: string; max_stable_version?: string; max_version?: string };
  versions: { num: string; created_at: string; yanked: boolean }[];
}

async function cargoInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const api = `https://crates.io/api/v1/crates/${encodeURIComponent(name)}`;
  const doc = await getJson<CratesDoc>(api, opts);
  if (!doc) throw new DriftError(`crate "${name}" not found on crates.io`, 404);
  const versions = sortVersions(doc.versions.map((v) => ({ version: v.num, date: v.created_at, prerelease: isPrerelease(v.num), yanked: v.yanked })));
  const crate = doc.crate.name;
  return {
    ecosystem: "cargo",
    name: crate,
    latest: doc.crate.max_stable_version || latestStable(versions),
    versions,
    github: parseGithub(doc.crate.repository) ?? parseGithub(doc.crate.homepage),
    homepage: doc.crate.homepage,
    description: doc.crate.description,
    pageUrl: `https://crates.io/crates/${crate}`,
    sources: [api],
    notes: [],
    archiveFor(version) {
      return { url: `https://static.crates.io/crates/${crate}/${crate}-${version}.crate`, kind: "tgz" };
    },
  };
}

// ---------------------------------------------------------------- RubyGems

interface GemVersion { number: string; created_at: string; prerelease: boolean; platform: string }
interface GemDoc { name: string; version: string; info?: string; source_code_uri?: string; homepage_uri?: string; changelog_uri?: string }

async function rubygemsInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const api = `https://rubygems.org/api/v1/gems/${encodeURIComponent(name)}.json`;
  const vapi = `https://rubygems.org/api/v1/versions/${encodeURIComponent(name)}.json`;
  const [doc, list] = await Promise.all([getJson<GemDoc>(api, opts), getJson<GemVersion[]>(vapi, opts)]);
  if (!doc || !list) throw new DriftError(`gem "${name}" not found on RubyGems`, 404);
  const seen = new Map<string, VersionInfo>();
  for (const v of list) {
    // One entry per version; platform-specific builds share the number.
    if (!seen.has(v.number) || v.platform === "ruby") seen.set(v.number, { version: v.number, date: v.created_at, prerelease: v.prerelease || isPrerelease(v.number) });
  }
  const versions = sortVersions([...seen.values()]);
  return {
    ecosystem: "rubygems",
    name: doc.name,
    latest: doc.version,
    versions,
    github: parseGithub(doc.source_code_uri) ?? parseGithub(doc.homepage_uri) ?? parseGithub(doc.changelog_uri),
    homepage: doc.homepage_uri,
    description: doc.info,
    pageUrl: `https://rubygems.org/gems/${doc.name}`,
    sources: [api, vapi],
    notes: [],
    archiveFor(version) {
      return { url: `https://rubygems.org/downloads/${doc.name}-${version}.gem`, kind: "gem" };
    },
  };
}

// ---------------------------------------------------------------- Packagist

interface PackagistVersion {
  version: string;
  version_normalized?: string;
  time?: string;
  description?: string;
  homepage?: string;
  source?: { url?: string };
  dist?: { url?: string; type?: string; reference?: string };
  abandoned?: boolean | string;
}

async function packagistInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const api = `https://repo.packagist.org/p2/${name}.json`;
  const doc = await getJson<{ packages: Record<string, PackagistVersion[]> }>(api, opts);
  const list = doc?.packages?.[name];
  if (!list || !list.length) throw new DriftError(`Packagist package "${name}" not found`, 404);
  // p2 metadata is "minified": each entry only lists fields that changed from the previous one.
  const full: PackagistVersion[] = [];
  let prev: PackagistVersion = { version: "" };
  for (const entry of list) {
    const merged = { ...prev, ...entry };
    full.push(merged);
    prev = merged;
  }
  const byVersion = new Map(full.map((v) => [v.version.replace(/^v/, ""), v]));
  const versions = sortVersions(
    full.map((v) => ({ version: v.version.replace(/^v/, ""), date: v.time ?? null, prerelease: isPrerelease(v.version) || /dev/i.test(v.version) })),
  );
  const head = full[0];
  const notes: string[] = [];
  if (head.abandoned) notes.push(`Packagist marks this package abandoned${typeof head.abandoned === "string" ? `; suggested replacement: ${head.abandoned}` : ""}.`);
  return {
    ecosystem: "packagist",
    name,
    latest: latestStable(versions),
    versions,
    github: parseGithub(head.source?.url) ?? parseGithub(head.homepage),
    homepage: head.homepage,
    description: head.description,
    pageUrl: `https://packagist.org/packages/${name}`,
    sources: [api],
    notes,
    archiveFor(version) {
      const v = byVersion.get(version);
      const url = v?.dist?.url;
      if (!url) return null;
      // GitHub dists point at the API zipball; codeload serves the same archive without API rate limits.
      const m = url.match(/^https:\/\/api\.github\.com\/repos\/([^/]+)\/([^/]+)\/zipball\/([0-9a-f]{7,40})$/i);
      if (m) return { url: `https://codeload.github.com/${m[1]}/${m[2]}/zip/${m[3]}`, kind: "zip" };
      return { url, kind: "zip" };
    },
  };
}

// ---------------------------------------------------------------- pub.dev

interface PubVersion { version: string; published?: string; archive_url: string; retracted?: boolean; pubspec: { description?: string; homepage?: string; repository?: string } }
interface PubDoc { name: string; latest: PubVersion; versions: PubVersion[]; isDiscontinued?: boolean; replacedBy?: string }

async function pubInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const api = `https://pub.dev/api/packages/${encodeURIComponent(name)}`;
  const doc = await getJson<PubDoc>(api, opts);
  if (!doc) throw new DriftError(`pub.dev package "${name}" not found`, 404);
  const byVersion = new Map(doc.versions.map((v) => [v.version, v]));
  const versions = sortVersions(doc.versions.map((v) => ({ version: v.version, date: v.published ?? null, prerelease: isPrerelease(v.version), yanked: !!v.retracted })));
  const spec = doc.latest.pubspec;
  const notes: string[] = [];
  if (doc.isDiscontinued) notes.push(`pub.dev marks this package discontinued${doc.replacedBy ? `; replaced by ${doc.replacedBy}` : ""}.`);
  return {
    ecosystem: "pub",
    name: doc.name,
    latest: doc.latest.version,
    versions,
    github: parseGithub(spec.repository) ?? parseGithub(spec.homepage),
    homepage: spec.homepage,
    description: spec.description,
    pageUrl: `https://pub.dev/packages/${doc.name}`,
    sources: [api],
    notes,
    archiveFor(version) {
      const v = byVersion.get(version);
      return v ? { url: v.archive_url, kind: "tgz" } : null;
    },
  };
}

// ---------------------------------------------------------------- Hex

interface HexDoc {
  name: string;
  latest_stable_version?: string;
  latest_version?: string;
  meta?: { description?: string; links?: Record<string, string> };
  releases: { version: string; inserted_at: string; has_docs?: boolean }[];
  retirements?: Record<string, { reason?: string; message?: string }>;
}

async function hexInfo(name: string, opts: HttpOptions): Promise<PackageInfo> {
  const api = `https://hex.pm/api/packages/${encodeURIComponent(name)}`;
  const doc = await getJson<HexDoc>(api, opts);
  if (!doc) throw new DriftError(`Hex package "${name}" not found`, 404);
  const retired = doc.retirements ?? {};
  const versions = sortVersions(
    doc.releases.map((r) => ({
      version: r.version,
      date: r.inserted_at,
      prerelease: isPrerelease(r.version),
      yanked: !!retired[r.version],
      deprecated: retired[r.version] ? `retired: ${retired[r.version].reason ?? ""} ${retired[r.version].message ?? ""}`.trim() : undefined,
    })),
  );
  const links = doc.meta?.links ?? {};
  let gh: ReturnType<typeof parseGithub> = null;
  for (const u of Object.values(links)) gh ??= parseGithub(u);
  return {
    ecosystem: "hex",
    name: doc.name,
    latest: doc.latest_stable_version ?? latestStable(versions),
    versions,
    github: gh,
    description: doc.meta?.description,
    pageUrl: `https://hex.pm/packages/${doc.name}`,
    sources: [api],
    notes: [],
    archiveFor(version) {
      return { url: `https://repo.hex.pm/tarballs/${doc.name}-${version}.tar`, kind: "hex" };
    },
  };
}

// ---------------------------------------------------------------- deps.dev (Go, Maven, NuGet)

interface DepsPackage {
  packageKey: { system: string; name: string };
  versions: { versionKey: { version: string }; publishedAt?: string; isDefault?: boolean; isDeprecated?: boolean; deprecatedReason?: string }[];
}
interface DepsVersion { links?: { label: string; url: string }[]; relatedProjects?: { projectKey: { id: string }; relationType: string }[] }

const DEPS_SYSTEM: Partial<Record<Ecosystem, string>> = { go: "go", maven: "maven", nuget: "nuget" };
const GO_PSEUDO = /-(?:[0-9a-z.]*\.)?\d{14}-[0-9a-f]{12}(?:\+incompatible)?$/;

/** Go module proxy escaping: uppercase letters become "!" + lowercase. */
export function goEscape(path: string): string {
  return path.replace(/[A-Z]/g, (c) => "!" + c.toLowerCase());
}

async function depsDevPackage(eco: Ecosystem, name: string, opts: HttpOptions): Promise<{ doc: DepsPackage; api: string } | null> {
  const api = `https://api.deps.dev/v3/systems/${DEPS_SYSTEM[eco]}/packages/${encodeURIComponent(name)}`;
  const doc = await getJson<DepsPackage>(api, opts);
  return doc && doc.versions?.length ? { doc, api } : null;
}

async function depsDevInfo(eco: Ecosystem, name: string, opts: HttpOptions): Promise<PackageInfo> {
  const found = await depsDevPackage(eco, name, opts);
  if (!found) throw new DriftError(`${ECOSYSTEM_LABEL[eco]} package "${name}" not found`, 404);
  const { doc, api } = found;
  const canonical = doc.packageKey.name;
  let raw = doc.versions;
  if (eco === "go") {
    const tagged = raw.filter((v) => !GO_PSEUDO.test(v.versionKey.version));
    if (tagged.length) raw = tagged; // pseudo-versions are commits, not releases
  }
  const versions = sortVersions(
    raw.map((v) => ({
      version: v.versionKey.version,
      date: v.publishedAt ?? null,
      prerelease: isPrerelease(v.versionKey.version.replace(/^v/, "")) || /SNAPSHOT/i.test(v.versionKey.version),
      deprecated: v.isDeprecated ? v.deprecatedReason || "deprecated" : undefined,
    })),
  );
  const def = raw.find((v) => v.isDefault)?.versionKey.version;
  const latest = def && !isPrerelease(def.replace(/^v/, "")) ? def : latestStable(versions);
  const vapi = `${api}/versions/${encodeURIComponent(latest)}`;
  const detail = await getJson<DepsVersion>(vapi, opts).catch(() => null);
  let gh: ReturnType<typeof parseGithub> = null;
  for (const l of detail?.links ?? []) if (l.label === "SOURCE_REPO") gh ??= parseGithub(l.url);
  for (const p of detail?.relatedProjects ?? []) if (p.relationType === "SOURCE_REPO") gh ??= parseGithub(`https://${p.projectKey.id}`);
  if (eco === "go") gh ??= parseGithub(`https://${canonical}`);

  const notes: string[] = [];
  if (eco === "go") {
    // In Go, v2+ of a module is a different import path. Look for newer majors so the model doesn't miss them.
    const base = canonical.replace(/\/v\d+$/, "");
    const cur = Math.max(Number(canonical.match(/\/v(\d+)$/)?.[1] ?? 1), ...versions.map((v) => Number(v.version.match(/^v(\d+)/)?.[1] ?? 0)));
    // Majors can skip module paths (v2 and v3 shipped as +incompatible), so probe a window in parallel.
    const probes = await Promise.all(
      Array.from({ length: 6 }, (_, i) => cur + 1 + i).map(async (m) => ((await depsDevPackage("go", `${base}/v${Math.max(m, 2)}`, opts).catch(() => null)) ? `${base}/v${Math.max(m, 2)}` : null)),
    );
    const newer = [...new Set(probes.filter((p): p is string => !!p && p !== canonical))];
    if (newer.length) notes.push(`Newer major version${newer.length > 1 ? "s" : ""} of this module exist at a different import path: ${newer.join(", ")}. Run whats_new on that path.`);
  }

  const page =
    eco === "go" ? `https://pkg.go.dev/${canonical}` : eco === "maven" ? `https://central.sonatype.com/artifact/${canonical.replace(":", "/")}` : `https://www.nuget.org/packages/${canonical}`;
  return {
    ecosystem: eco,
    name: canonical,
    latest,
    versions,
    github: gh,
    pageUrl: page,
    sources: [api, vapi],
    notes,
    archiveFor(version) {
      if (eco === "go") return { url: `https://proxy.golang.org/${goEscape(canonical)}/@v/${goEscape(version)}.zip`, kind: "zip" };
      if (eco === "maven") {
        const [group, artifact] = canonical.split(":");
        return {
          url: `https://repo1.maven.org/maven2/${group.replace(/\./g, "/")}/${artifact}/${version}/${artifact}-${version}-sources.jar`,
          kind: "zip",
          note: "Maven Central ships compiled classes; DRIFT reads the published sources jar.",
        };
      }
      const id = canonical.toLowerCase();
      const v = version.toLowerCase();
      return {
        url: `https://api.nuget.org/v3-flatcontainer/${id}/${v}/${id}.${v}.nupkg`,
        kind: "zip",
        note: "NuGet packages ship compiled assemblies; DRIFT reads the XML API documentation inside the package.",
      };
    },
  };
}

// ---------------------------------------------------------------- dispatch

export async function getPackage(ecosystem: Ecosystem, name: string, opts: HttpOptions = {}): Promise<PackageInfo> {
  if (!ECOSYSTEMS.includes(ecosystem)) throw new DriftError(`Unsupported ecosystem "${ecosystem}". Use one of: ${ECOSYSTEMS.join(", ")}.`);
  const n = validatePackageName(ecosystem, name);
  switch (ecosystem) {
    case "npm":
      return npmInfo(n, opts);
    case "pypi":
      return pypiInfo(n, opts);
    case "cargo":
      return cargoInfo(n, opts);
    case "rubygems":
      return rubygemsInfo(n, opts);
    case "packagist":
      return packagistInfo(n.toLowerCase(), opts);
    case "pub":
      return pubInfo(n, opts);
    case "hex":
      return hexInfo(n, opts);
    default:
      return depsDevInfo(ecosystem, n, opts);
  }
}

/** Resolve "latest", an exact version, or a loose one like "4" / "4.1" / "v1.9" to a published version. */
export function resolveVersion(pkg: PackageInfo, requested?: string): string {
  if (!requested || requested === "latest") return pkg.latest;
  const want = requested.trim().replace(/^v/i, "").replace(/\.x$/i, "");
  const norm = (v: string) => v.replace(/^v/i, "");
  const exact = pkg.versions.find((v) => norm(v.version) === want || v.version === requested);
  if (exact) return exact.version;
  const candidates = pkg.versions.filter((v) => !v.prerelease && (norm(v.version) === want || norm(v.version).startsWith(want + ".")));
  if (candidates.length) return candidates.at(-1)!.version;
  throw new DriftError(`${pkg.name} has no published version matching "${requested}"`);
}
