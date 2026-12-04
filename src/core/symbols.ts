// Look for a symbol in a package's real published files.

import type { ArchiveFile } from "./archive.js";
import type { Ecosystem } from "./registry.js";

export type SymbolStatus = "exported" | "defined" | "referenced" | "absent";

export interface SymbolHit {
  file: string;
  line: number;
  code: string;
  strength: Exclude<SymbolStatus, "absent">;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function fileFilter(ecosystem: Ecosystem): { include: (p: string) => boolean; typesFirst: boolean } {
  if (ecosystem === "npm") {
    return {
      include: (p) => /\.(d\.ts|d\.mts|d\.cts|ts|mts|cts|js|mjs|cjs)$/.test(p) && !/(^|\/)(test|tests|__tests__|examples?|benchmarks?)\//.test(p),
      typesFirst: true,
    };
  }
  return {
    include: (p) => /\.(pyi?|pyx)$/.test(p) && !/(^|\/)(tests?|testing|examples?|benchmarks?|docs)\//.test(p),
    typesFirst: false,
  };
}

function patterns(ecosystem: Ecosystem, name: string): [RegExp, SymbolHit["strength"]][] {
  const n = escape(name);
  if (ecosystem === "npm") {
    return [
      [new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:default\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|class|const|let|var|interface|type|enum|namespace)\\s+${n}\\b`), "exported"],
      [new RegExp(`\\bexport\\s*\\{[^}]*\\b${n}\\b[^}]*\\}`), "exported"],
      [new RegExp(`\\bexports\\.${n}\\s*=|module\\.exports\\.${n}\\s*=|Object\\.defineProperty\\(exports,\\s*["']${n}["']`), "exported"],
      [new RegExp(`^\\s*(?:(?:public|protected|private|static|readonly|abstract|declare|async|get|set)\\s+)*${n}\\s*[?!]?\\s*[(<:=]`), "defined"],
      [new RegExp(`\\b(?:function|class|interface|type|enum|const|let|var)\\s+${n}\\b`), "defined"],
      [new RegExp(`["']${n}["']\\s*:|\\.${n}\\b|\\b${n}\\s*\\(`), "referenced"],
    ];
  }
  return [
    [new RegExp(`__all__[^\\]]*["']${n}["']`), "exported"],
    [new RegExp(`^\\s*from\\s+\\S+\\s+import\\s+.*\\b${n}\\b`), "exported"],
    [new RegExp(`^\\s*(?:async\\s+)?def\\s+${n}\\s*\\(`), "defined"],
    [new RegExp(`^\\s*class\\s+${n}\\b`), "defined"],
    [new RegExp(`^\\s*${n}\\s*(?::[^=]+)?=`), "defined"],
    [new RegExp(`\\.${n}\\b|\\b${n}\\s*\\(`), "referenced"],
  ];
}

const ORDER: SymbolHit["strength"][] = ["exported", "defined", "referenced"];

export function findSymbol(files: ArchiveFile[], ecosystem: Ecosystem, symbol: string, typesFirst = true) {
  // "Client.chat.completions.create" -> check every segment, report on the last.
  const segments = symbol.split(/[.#:]+/).filter(Boolean);
  const target = segments.at(-1) ?? symbol;
  const pats = patterns(ecosystem, target);
  const sorted = [...files].sort((a, b) => {
    const at = /\.d\.[mc]?ts$|\.pyi$/.test(a.path) ? 0 : 1;
    const bt = /\.d\.[mc]?ts$|\.pyi$/.test(b.path) ? 0 : 1;
    return typesFirst ? at - bt : 0;
  });
  const hits: SymbolHit[] = [];
  for (const f of sorted) {
    if (!f.text.includes(target)) continue;
    const lines = f.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes(target) || line.length > 2000) continue;
      for (const [re, strength] of pats) {
        if (re.test(line)) {
          hits.push({ file: stripRoot(f.path), line: i + 1, code: line.trim().slice(0, 220), strength });
          break;
        }
      }
    }
  }
  hits.sort((a, b) => ORDER.indexOf(a.strength) - ORDER.indexOf(b.strength));
  // "Client.responses.create": a generic last segment like `create` matches everywhere, so prefer
  // hits in files named after the immediate parent (resources/responses/...) when there are any.
  let scopedTo: string | null = null;
  if (segments.length > 1) {
    const parent = segments[segments.length - 2].toLowerCase();
    const scoped = hits.filter((h) => h.file.toLowerCase().split(/[/._-]/).includes(parent));
    if (scoped.length) {
      hits.splice(0, hits.length, ...scoped);
      scopedTo = parent;
    }
  }
  const status: SymbolStatus = hits[0]?.strength ?? "absent";
  // For dotted paths, confirm the parent segments exist too (cheap sanity check).
  const parentsMissing = segments.slice(0, -1).filter((s) => !files.some((f) => new RegExp(`\\b${escape(s)}\\b`).test(f.text)));
  return { target, status: status as SymbolStatus, hits: dedupe(hits).slice(0, 8), totalHits: hits.length, parentsMissing, scopedTo };
}

function stripRoot(p: string): string {
  return p.replace(/^package\//, "").replace(/^[^/]+-\d[^/]*\//, "");
}

function dedupe(hits: SymbolHit[]): SymbolHit[] {
  const seen = new Set<string>();
  return hits.filter((h) => {
    const k = `${h.strength}:${h.code}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
