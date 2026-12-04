// Every network call DRIFT makes goes through here: fixed hosts, timeouts, size caps, small cache.

export const ALLOWED_HOSTS = new Set([
  // npm, PyPI
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
  // crates.io, RubyGems, Packagist, pub.dev, Hex
  "crates.io",
  "static.crates.io",
  "rubygems.org",
  "index.rubygems.org",
  "repo.packagist.org",
  "pub.dev",
  "hex.pm",
  "repo.hex.pm",
  // Go, Maven, NuGet (metadata via deps.dev)
  "api.deps.dev",
  "proxy.golang.org",
  "repo1.maven.org",
  "api.nuget.org",
  // release notes and GitHub-hosted archives
  "api.github.com",
  "raw.githubusercontent.com",
  "codeload.github.com",
]);

/** Shared hosts allowed only under a specific path (CDN buckets registries redirect to). */
const ALLOWED_PREFIXES: [string, string][] = [["storage.googleapis.com", "/pub-packages/"]];

export interface HttpOptions {
  githubToken?: string;
  timeoutMs?: number;
}

export class DriftError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "DriftError";
  }
}

const USER_AGENT = "drift-mcp (+https://github.com/bhardwajnishant333-ctrl/drift-mcp)";
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;
const cache = new Map<string, { at: number; value: unknown }>();

function assertAllowed(url: string): URL {
  const u = new URL(url);
  const prefixed = ALLOWED_PREFIXES.some(([h, p]) => u.hostname === h && u.pathname.startsWith(p));
  if (u.protocol !== "https:" || u.username || u.password || u.port || (!ALLOWED_HOSTS.has(u.hostname) && !prefixed)) {
    throw new DriftError(`Refusing to fetch from ${u.hostname}: not an allowed registry host`);
  }
  return u;
}

async function rawFetch(url: string, opts: HttpOptions, accept: string): Promise<Response> {
  const u = assertAllowed(url);
  const headers: Record<string, string> = { "user-agent": USER_AGENT, accept };
  if (opts.githubToken && u.hostname === "api.github.com") {
    headers.authorization = `Bearer ${opts.githubToken}`;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15000);
  try {
    const res = await fetch(u.toString(), { headers, signal: controller.signal, redirect: "follow" });
    // A redirect must not take us off the allowlist.
    if (res.url) assertAllowed(res.url);
    return res;
  } catch (e) {
    if (e instanceof DriftError) throw e;
    const msg = (e as Error)?.name === "AbortError" ? "timed out" : (e as Error)?.message;
    throw new DriftError(`Request to ${u.hostname} failed: ${msg}`);
  } finally {
    clearTimeout(timer);
  }
}

function cacheGet<T>(key: string): T | undefined {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value as T;
  if (hit) cache.delete(key);
  return undefined;
}

function cacheSet(key: string, value: unknown) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value });
}

/** GET JSON. Returns null on 404 so callers can say "not found" cleanly. */
export async function getJson<T>(url: string, opts: HttpOptions = {}, accept = "application/json"): Promise<T | null> {
  const cached = cacheGet<T | null>(url);
  if (cached !== undefined) return cached;
  let res = await rawFetch(url, opts, accept);
  // A bad or expired GITHUB_TOKEN should degrade to anonymous access, not break the tool.
  if (res.status === 401 && opts.githubToken) res = await rawFetch(url, { ...opts, githubToken: undefined }, accept);
  if (res.status === 404) {
    cacheSet(url, null);
    return null;
  }
  if (res.status === 403 || res.status === 429) {
    throw new DriftError(
      `${new URL(url).hostname} rate-limited this request (HTTP ${res.status}). ` +
        `For GitHub, set a GITHUB_TOKEN to raise the limit.`,
      res.status,
    );
  }
  if (!res.ok) throw new DriftError(`HTTP ${res.status} from ${new URL(url).hostname}`, res.status);
  const data = (await res.json()) as T;
  cacheSet(url, data);
  return data;
}

/** GET text (changelogs). Null on 404. */
export async function getText(url: string, opts: HttpOptions = {}, maxBytes = 2_000_000): Promise<string | null> {
  const cached = cacheGet<string | null>(url);
  if (cached !== undefined) return cached;
  const res = await rawFetch(url, opts, "text/plain, */*");
  if (res.status === 404) {
    cacheSet(url, null);
    return null;
  }
  if (!res.ok) throw new DriftError(`HTTP ${res.status} from ${new URL(url).hostname}`, res.status);
  const bytes = await readCapped(res, maxBytes);
  const text = new TextDecoder().decode(bytes);
  cacheSet(url, text);
  return text;
}

/** GET binary with a hard byte cap (package archives). */
export async function getBytes(url: string, opts: HttpOptions = {}, maxBytes = 30_000_000): Promise<Uint8Array> {
  const res = await rawFetch(url, { ...opts, timeoutMs: opts.timeoutMs ?? 30000 }, "application/octet-stream");
  if (!res.ok) throw new DriftError(`HTTP ${res.status} downloading package archive`, res.status);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > maxBytes) throw new DriftError(`Package archive is ${(len / 1e6).toFixed(1)} MB, above DRIFT's ${maxBytes / 1e6} MB limit`);
  return readCapped(res, maxBytes);
}

export async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  return collectStream(res.body, maxBytes, "Download");
}

export async function collectStream(stream: ReadableStream<Uint8Array>, maxBytes: number, what: string): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new DriftError(`${what} exceeded ${(maxBytes / 1e6).toFixed(0)} MB limit`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

/** GET a body as a stream (npm tarballs are decompressed on the fly, never buffered whole). */
export async function getStream(url: string, opts: HttpOptions = {}, maxBytes = 120_000_000): Promise<ReadableStream<Uint8Array>> {
  const res = await rawFetch(url, { ...opts, timeoutMs: opts.timeoutMs ?? 45000 }, "application/octet-stream");
  if (!res.ok || !res.body) throw new DriftError(`HTTP ${res.status} downloading package archive`, res.status);
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > maxBytes) throw new DriftError(`Package archive is ${(len / 1e6).toFixed(1)} MB, above DRIFT's ${maxBytes / 1e6} MB limit`);
  let seen = 0;
  return res.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctrl) {
        seen += chunk.byteLength;
        if (seen > maxBytes) ctrl.error(new DriftError("Package archive exceeded size limit"));
        else ctrl.enqueue(chunk);
      },
    }),
  );
}
