// Minimal, dependency-free readers for .tgz (npm, sdist) and .zip (wheels).
// Uses DecompressionStream, which exists in Cloudflare Workers and Node 20+.

import { collectStream, DriftError } from "./http.js";

export interface ArchiveFile {
  path: string;
  text: string;
}

export interface ReadLimits {
  maxUnpackedBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  include: (path: string) => boolean;
  /** Optional content filter: files that fail it are counted as scanned but not kept in memory. */
  keep?: (text: string) => boolean;
  /** Incremented for every file that passed `include`. */
  stats?: { scanned: number };
}

const decoder = new TextDecoder("utf-8", { fatal: false });

async function decompress(data: Uint8Array, format: "gzip" | "deflate-raw", maxBytes: number): Promise<Uint8Array> {
  const stream = new Blob([data as BlobPart]).stream().pipeThrough(new DecompressionStream(format) as unknown as TransformStream<Uint8Array, Uint8Array>);
  return collectStream(stream, maxBytes, "Unpacked archive");
}

function str(buf: Uint8Array, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return decoder.decode(nul === -1 ? slice : slice.subarray(0, nul));
}

function octal(buf: Uint8Array, start: number, len: number): number {
  const s = str(buf, start, len).trim();
  return s ? parseInt(s, 8) : 0;
}

/**
 * Streams a .tgz: decompresses chunk by chunk and keeps only the files `include` accepts,
 * so a 150 MB package never has to sit in memory at once (Workers isolates have 128 MB).
 */
export async function readTgz(source: Uint8Array | ReadableStream<Uint8Array>, limits: ReadLimits): Promise<ArchiveFile[]> {
  const input = source instanceof Uint8Array ? new Blob([source as BlobPart]).stream() : source;
  const stream = input.pipeThrough(new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>);
  const reader = stream.getReader();
  const files: ArchiveFile[] = [];
  let buf = new Uint8Array(0);
  let seen = 0;
  let kept = 0;
  let longName: string | null = null;
  let paxPath: string | null = null;
  // state for the entry currently being read
  let entry: { path: string; type: string; size: number; keep: boolean } | null = null;
  let remaining = 0; // body bytes (incl. padding) still to consume for `entry`
  let body: Uint8Array[] = [];

  const append = (chunk: Uint8Array) => {
    const next = new Uint8Array(buf.length + chunk.length);
    next.set(buf);
    next.set(chunk, buf.length);
    buf = next;
  };

  const finishEntry = () => {
    if (!entry) return;
    const all = concat(body).subarray(0, entry.size);
    if (entry.type === "L") longName = str(all, 0, all.length);
    else if (entry.type === "x") {
      const m = decoder.decode(all).match(/\d+ path=([^\n]+)\n/);
      paxPath = m ? m[1] : null;
    } else if (entry.keep) {
      const text = decoder.decode(all);
      if (limits.stats) limits.stats.scanned++;
      if (!limits.keep || limits.keep(text)) {
        files.push({ path: entry.path, text });
        kept += all.length;
      }
    }
    entry = null;
    body = [];
  };

  outer: for (;;) {
    // consume as much of the buffer as possible
    for (;;) {
      if (entry) {
        if (!buf.length) break;
        const take = Math.min(remaining, buf.length);
        if (entry.keep || entry.type === "L" || entry.type === "x") body.push(buf.slice(0, take));
        buf = buf.subarray(take);
        remaining -= take;
        if (remaining === 0) {
          finishEntry();
          if (files.length >= limits.maxFiles || kept > limits.maxUnpackedBytes) break outer;
        } else break;
        continue;
      }
      if (buf.length < 512) break;
      const header = buf.subarray(0, 512);
      buf = buf.subarray(512);
      if (header.every((b) => b === 0)) break outer;
      const size = octal(header, 124, 12);
      const type = String.fromCharCode(header[156] || 48);
      const prefix = str(header, 345, 155);
      let name = str(header, 0, 100);
      if (prefix) name = `${prefix}/${name}`;
      let path = name;
      if (type !== "L" && type !== "x" && type !== "g") {
        path = paxPath ?? longName ?? name;
        longName = paxPath = null;
      }
      const regular = type === "0" || type === "\0" || type === "7";
      const keep = regular && size <= limits.maxFileBytes && limits.include(path);
      entry = { path, type, size, keep };
      remaining = Math.ceil(size / 512) * 512;
      if (remaining === 0) finishEntry();
    }
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > limits.maxUnpackedBytes * 4) throw new DriftError("Unpacked archive exceeded size limit");
    append(value);
  }
  await reader.cancel().catch(() => {});
  return files;
}

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export async function readZip(data: Uint8Array, limits: ReadLimits): Promise<ArchiveFile[]> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // Find End Of Central Directory record.
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new DriftError("Not a valid zip archive");
  const count = view.getUint16(eocd + 10, true);
  let cd = view.getUint32(eocd + 16, true);
  const files: ArchiveFile[] = [];
  let unpacked = 0;
  for (let i = 0; i < count && cd + 46 <= data.length; i++) {
    if (view.getUint32(cd, true) !== 0x02014b50) break;
    const method = view.getUint16(cd + 10, true);
    const compSize = view.getUint32(cd + 20, true);
    const size = view.getUint32(cd + 24, true);
    const nameLen = view.getUint16(cd + 28, true);
    const extraLen = view.getUint16(cd + 30, true);
    const commentLen = view.getUint16(cd + 32, true);
    const localOff = view.getUint32(cd + 42, true);
    const path = decoder.decode(data.subarray(cd + 46, cd + 46 + nameLen));
    cd += 46 + nameLen + extraLen + commentLen;
    if (path.endsWith("/") || !limits.include(path) || size > limits.maxFileBytes) continue;
    if (localOff + 30 > data.length) continue;
    const lNameLen = view.getUint16(localOff + 26, true);
    const lExtraLen = view.getUint16(localOff + 28, true);
    const start = localOff + 30 + lNameLen + lExtraLen;
    const raw = data.subarray(start, start + compSize);
    let bytes: Uint8Array;
    if (method === 0) bytes = raw;
    else if (method === 8) bytes = await decompress(raw, "deflate-raw", limits.maxFileBytes + 1024);
    else continue;
    unpacked += bytes.length;
    if (unpacked > limits.maxUnpackedBytes * 4) throw new DriftError("Unpacked archive exceeded size limit");
    const text = decoder.decode(bytes);
    if (limits.stats) limits.stats.scanned++;
    if (limits.keep && !limits.keep(text)) continue;
    files.push({ path, text });
    if (files.length >= limits.maxFiles) break;
  }
  return files;
}

/** Pull one member out of an uncompressed tar (the outer layer of .gem and Hex packages). */
export function tarMember(tar: Uint8Array, wanted: (name: string) => boolean): Uint8Array | null {
  let off = 0;
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const name = str(header, 0, 100);
    const size = octal(header, 124, 12);
    const start = off + 512;
    if (wanted(name)) return tar.subarray(start, start + size);
    off = start + Math.ceil(size / 512) * 512;
  }
  return null;
}
