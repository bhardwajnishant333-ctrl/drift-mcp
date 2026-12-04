// Look for a symbol in a package's real published files, with per-language rules.

import type { ArchiveFile } from "./archive.js";
import type { Ecosystem } from "./registry.js";

export type SymbolStatus = "exported" | "defined" | "referenced" | "absent";

export interface SymbolHit {
  file: string;
  line: number;
  code: string;
  strength: Exclude<SymbolStatus, "absent">;
}

type Strength = SymbolHit["strength"];
type Rule = [RegExp, Strength];

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SKIP_DIRS = /(^|\/)(tests?|__tests__|testing|testdata|spec|examples?|benchmarks?|benches|fixtures|vendor|docs?)\//i;

/** Which files to read, and which count as API declarations (sorted first). */
export function fileFilter(ecosystem: Ecosystem): { include: (p: string) => boolean; isDeclaration: (p: string) => boolean } {
  const notSkipped = (p: string) => !SKIP_DIRS.test(p.replace(/^[^/]+\//, ""));
  switch (ecosystem) {
    case "npm":
      return { include: (p) => /\.(d\.ts|d\.mts|d\.cts|ts|mts|cts|js|mjs|cjs)$/.test(p) && notSkipped(p), isDeclaration: (p) => /\.d\.[mc]?ts$/.test(p) };
    case "pypi":
      return { include: (p) => /\.(pyi?|pyx)$/.test(p) && notSkipped(p), isDeclaration: (p) => p.endsWith(".pyi") };
    case "cargo":
      return { include: (p) => p.endsWith(".rs") && notSkipped(p), isDeclaration: (p) => /\/(lib|mod)\.rs$/.test(p) };
    case "go":
      return { include: (p) => p.endsWith(".go") && !p.endsWith("_test.go") && notSkipped(p), isDeclaration: () => false };
    case "rubygems":
      return { include: (p) => /\.(rb|rbs|rbi)$/.test(p) && notSkipped(p), isDeclaration: (p) => /\.(rbs|rbi)$/.test(p) };
    case "maven":
      return { include: (p) => /\.(java|kt|scala)$/.test(p), isDeclaration: () => false };
    case "nuget":
      return { include: (p) => /^lib\/.*\.xml$|\.cs$/i.test(p), isDeclaration: (p) => p.endsWith(".xml") };
    case "packagist":
      return { include: (p) => p.endsWith(".php") && notSkipped(p), isDeclaration: () => false };
    case "pub":
      return { include: (p) => p.endsWith(".dart") && /(^|\/)lib\//.test(p), isDeclaration: (p) => !/\/src\//.test(p) };
    case "hex":
      return { include: (p) => /\.(ex|erl|hrl)$/.test(p) && notSkipped(p), isDeclaration: () => false };
  }
}

function rules(ecosystem: Ecosystem, name: string): Rule[] {
  const n = escape(name);
  const ref: Rule = [new RegExp(`\\.${n}\\b|\\b${n}\\s*[(<]|::${n}\\b`), "referenced"];
  switch (ecosystem) {
    case "npm":
      return [
        [new RegExp(`\\bexport\\s+(?:declare\\s+)?(?:default\\s+)?(?:async\\s+)?(?:abstract\\s+)?(?:function\\*?|class|const|let|var|interface|type|enum|namespace)\\s+${n}\\b`), "exported"],
        [new RegExp(`\\bexport\\s*\\{[^}]*\\b${n}\\b[^}]*\\}`), "exported"],
        [new RegExp(`\\bexports\\.${n}\\s*=|module\\.exports\\.${n}\\s*=|Object\\.defineProperty\\(exports,\\s*["']${n}["']`), "exported"],
        [new RegExp(`^\\s*(?:(?:public|protected|static|readonly|abstract|declare|async|get|set)\\s+)*${n}\\s*[?!]?\\s*[(<:=]`), "defined"],
        [new RegExp(`\\b(?:function|class|interface|type|enum|const|let|var)\\s+${n}\\b`), "defined"],
        [new RegExp(`["']${n}["']\\s*:|\\.${n}\\b|\\b${n}\\s*\\(`), "referenced"],
      ];
    case "pypi":
      return [
        [new RegExp(`__all__[^\\]]*["']${n}["']`), "exported"],
        [new RegExp(`^\\s*from\\s+\\S+\\s+import\\s+.*\\b${n}\\b`), "exported"],
        [new RegExp(`^\\s*(?:async\\s+)?def\\s+${n}\\s*[(\\[]`), "defined"],
        [new RegExp(`^\\s*class\\s+${n}\\b`), "defined"],
        [new RegExp(`^\\s*${n}\\s*(?::[^=]+)?=`), "defined"],
        ref,
      ];
    case "cargo":
      return [
        [new RegExp(`\\bpub(?:\\([^)]*\\))?\\s+(?:(?:async|const|unsafe|extern\\s+"[^"]*")\\s+)*(?:fn|struct|enum|trait|type|const|static|mod|union)\\s+${n}\\b`), "exported"],
        [new RegExp(`\\bpub\\s+use\\s+.*\\b${n}\\b`), "exported"],
        [new RegExp(`macro_rules!\\s*${n}\\b`), "exported"],
        [new RegExp(`\\b(?:fn|struct|enum|trait|type|const|static|mod)\\s+${n}\\b`), "defined"],
        [new RegExp(`${n}!\\s*[({\\[]`), "referenced"],
        ref,
      ];
    case "go": {
      const exported: Strength = /^[A-Z]/.test(name) ? "exported" : "defined";
      return [
        [new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?${n}\\s*[\\[(]`), exported],
        [new RegExp(`^type\\s+${n}\\b`), exported],
        [new RegExp(`^(?:const|var)\\s+${n}\\b`), exported],
        [new RegExp(`^\\s+${n}(?:\\s*,\\s*\\w+)*\\s+[\\w.*\\[\\]]+.*=|^\\s+${n}\\s*=`), exported], // inside const/var blocks
        [new RegExp(`^\\s+${n}\\s*\\(`), "defined"], // interface method
        [new RegExp(`^\\s+${n}\\s+[\\w.*\\[\\]]+(?:\\s+\`.*\`)?\\s*$`), "defined"], // struct field
        ref,
      ];
    }
    case "rubygems":
      return [
        [new RegExp(`^\\s*(?:class|module)\\s+(?:[\\w:]+::)?${n}\\b`), "exported"],
        [new RegExp(`^\\s*def\\s+(?:self\\.)?${n}[\\s(?!=]|^\\s*def\\s+(?:self\\.)?${n}$`), "exported"],
        [new RegExp(`\\battr_(?:reader|writer|accessor)\\b.*:${n}\\b`), "exported"],
        [new RegExp(`\\b(?:alias_method\\s+:|alias\\s+:?)${n}\\b|define_method\\(?\\s*:${n}\\b`), "defined"],
        [new RegExp(`^\\s*${n}\\s*=`), "defined"],
        ref,
      ];
    case "maven":
      return [
        [new RegExp(`\\bpublic\\b[^;=]*\\b(?:class|interface|enum|record|@interface)\\s+${n}\\b`), "exported"],
        [new RegExp(`\\bpublic\\b[^;=(]*\\b${n}\\s*\\(`), "exported"],
        [new RegExp(`\\bpublic\\b[^;(]*\\b${n}\\s*[=;]`), "exported"],
        [new RegExp(`^(?!.*\\b(?:private|internal|protected)\\b).*\\b(?:fun|class|interface|object|typealias|val|var)\\s+(?:<[^>]*>\\s*)?(?:[\\w.]+\\.)?${n}\\b`), "exported"], // Kotlin: public by default
        [new RegExp(`\\b(?:def|class|object|trait|case class)\\s+${n}\\b`), "exported"], // Scala
        [new RegExp(`\\b(?:class|interface|enum|record)\\s+${n}\\b|\\b[\\w<>\\[\\],?\\s]+\\s+${n}\\s*\\([^;]*\\)\\s*(?:throws[^{]*)?\\{`), "defined"],
        ref,
      ];
    case "nuget":
      return [
        [new RegExp(`<member name="[TMPFE]:[\\w.\`]*\\b${n}(?:\`\\d+)?(?:[(".]|$)`), "exported"],
        [new RegExp(`\\bpublic\\b[^;=]*\\b(?:class|interface|struct|enum|record|delegate)\\s+${n}\\b|\\bpublic\\b[^;=(]*\\b${n}\\s*[(<{]`), "exported"],
        ref,
      ];
    case "packagist":
      return [
        [new RegExp(`^\\s*(?:(?:abstract|final|readonly)\\s+)*(?:class|interface|trait|enum)\\s+${n}\\b`), "exported"],
        [new RegExp(`\\bpublic\\s+(?:static\\s+)?function\\s+&?${n}\\s*\\(`), "exported"],
        [new RegExp(`^function\\s+&?${n}\\s*\\(|^\\s*function\\s+&?${n}\\s*\\(`), "exported"],
        [new RegExp(`\\b(?:public\\s+)?const\\s+(?:\\w+\\s+)?${n}\\b`), "exported"],
        [new RegExp(`\\bfunction\\s+&?${n}\\s*\\(`), "defined"],
        [new RegExp(`@method\\s+.*\\b${n}\\s*\\(`), "defined"], // Laravel facades
        [new RegExp(`->${n}\\s*\\(|::${n}\\s*\\(`), "referenced"],
      ];
    case "pub":
      return [
        [new RegExp(`^\\s*(?:(?:abstract|sealed|base|final|interface|mixin)\\s+)*(?:class|mixin|enum|extension(?:\\s+type)?|typedef)\\s+${n}\\b`), "exported"],
        [new RegExp(`^\\s*export\\s+.*\\bshow\\b.*\\b${n}\\b`), "exported"],
        [new RegExp(`^\\s*(?:(?:static|external|factory|const|final|late|abstract|@override)\\s+)*(?:[\\w<>?,\\s.]+\\s+)?(?:get\\s+|set\\s+)?${n}\\s*(?:[(<]|=>|;|=)`), "defined"],
        [new RegExp(`^\\s*${n}\\s*\\(`), "defined"], // constructors
        ref,
      ];
    case "hex":
      return [
        [new RegExp(`^\\s*defmodule\\s+(?:[\\w.]+\\.)?${n}\\b`), "exported"],
        [new RegExp(`^\\s*(?:def|defmacro|defdelegate|defguard)\\s+${n}\\b`), "exported"],
        [new RegExp(`^-export\\(\\[.*\\b${n}/\\d`), "exported"],
        [new RegExp(`^\\s*(?:defp|defmacrop|defguardp)\\s+${n}\\b|^${n}\\(.*\\)\\s*->`), "defined"],
        [new RegExp(`^\\s*(?:@callback|@type|@typep|@opaque)\\s+${n}\\b`), "defined"],
        ref,
      ];
  }
}

const ORDER: Strength[] = ["exported", "defined", "referenced"];
const PARENT_DEF = (p: string) =>
  new RegExp(`\\b(?:class|struct|interface|trait|type|module|enum|object|impl(?:<[^>]*>)?|defmodule|mixin|extension|record)\\s+(?:[\\w.:]+[.:])?${escape(p)}\\b`);

export function findSymbol(files: ArchiveFile[], ecosystem: Ecosystem, symbol: string) {
  // "Client.chat.completions.create" -> check every segment, report on the last.
  const segments = symbol.split(/[.#:]+/).filter(Boolean);
  const target = segments.at(-1) ?? symbol;
  const parent = segments.length > 1 ? segments[segments.length - 2] : null;
  const pats = rules(ecosystem, target);
  const { isDeclaration } = fileFilter(ecosystem);
  // Bundled JS puts exports on very long lines; elsewhere long lines are data, and short caps keep regex cost flat.
  const maxLine = ecosystem === "npm" ? 2000 : 800;
  const sorted = [...files].sort((a, b) => Number(!isDeclaration(a.path)) - Number(!isDeclaration(b.path)));

  type Scored = SymbolHit & { scoped: boolean };
  const hits: Scored[] = [];
  for (const f of sorted) {
    if (!f.text.includes(target)) continue;
    const path = stripRoot(f.path);
    const pathTokens = path.toLowerCase().split(/[/._-]/);
    const fileScoped = !!parent && (pathTokens.includes(parent.toLowerCase()) || PARENT_DEF(parent).test(f.text));
    const lines = f.text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.includes(target) || line.length > maxLine) continue;
      for (const [re, strength] of pats) {
        if (re.test(line)) {
          const lineScoped = !!parent && new RegExp(`\\b${escape(parent)}(?:\`\\d+)?[.:#]+${escape(target)}\\b|\\(\\s*\\w*\\s*\\*?${escape(parent)}\\s*\\)\\s*${escape(target)}\\b`).test(line);
          hits.push({ file: path, line: i + 1, code: line.trim().slice(0, 220), strength, scoped: fileScoped || lineScoped });
          break;
        }
      }
    }
  }
  const rank = (h: Scored) => ORDER.indexOf(h.strength) * 2 + (h.scoped ? 0 : 1);
  hits.sort((a, b) => rank(a) - rank(b));

  // A generic last segment like `create` matches everywhere; when the parent is known, keep the hits under it.
  let scopedTo: string | null = null;
  if (parent) {
    const scoped = hits.filter((h) => h.scoped);
    if (scoped.length) {
      hits.splice(0, hits.length, ...scoped);
      scopedTo = parent;
    }
  }
  const status: SymbolStatus = hits[0]?.strength ?? "absent";
  const parentsMissing = segments.slice(0, -1).filter((s) => !files.some((f) => new RegExp(`\\b${escape(s)}\\b`).test(f.text)));
  const clean: SymbolHit[] = hits.map(({ scoped: _s, ...h }) => h);
  return { target, status: status as SymbolStatus, hits: dedupe(clean).slice(0, 8), totalHits: hits.length, parentsMissing, scopedTo };
}

function stripRoot(p: string): string {
  return p
    .replace(/^package\//, "")
    .replace(/^[^/]+@v[^/]+\//, "") // go: module@version/
    .replace(/^(?:github\.com|golang\.org|gopkg\.in|go\.[\w.]+)\/[^@]+@[^/]+\//, "")
    .replace(/^[^/]+-\d[^/]*\//, "");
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
