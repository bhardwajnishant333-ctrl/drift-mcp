import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { HttpOptions } from "./core/http.js";
import { ECOSYSTEMS } from "./core/registry.js";
import { checkDependencies, migrate, verifySymbol, whatsNew, type ToolResult } from "./core/tools.js";

export const VERSION = "0.2.0";

const ecosystem = z
  .enum(ECOSYSTEMS)
  .default("npm")
  .describe(
    'Registry: "npm" (JS/TS), "pypi" (Python), "cargo" (Rust), "go" (Go modules), "rubygems" (Ruby), "maven" (Java/Kotlin/Scala), ' +
      '"nuget" (.NET), "packagist" (PHP), "pub" (Dart/Flutter), "hex" (Elixir/Erlang). Defaults to npm.',
  );
const pkgName = z
  .string()
  .min(1)
  .max(214)
  .describe(
    'Package name as published: "next", "@anthropic-ai/sdk", "pydantic", "serde", "github.com/gin-gonic/gin", "rails", ' +
      '"com.google.code.gson:gson", "Newtonsoft.Json", "laravel/framework", "http", "phoenix".',
  );

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true } as const;

async function run(fn: () => Promise<ToolResult>) {
  try {
    const r = await fn();
    return { content: [{ type: "text" as const, text: r.text }] };
  } catch (e) {
    return { isError: true, content: [{ type: "text" as const, text: `DRIFT error: ${(e as Error).message}` }] };
  }
}

export function buildServer(opts: HttpOptions = {}): McpServer {
  const server = new McpServer(
    { name: "drift", version: VERSION },
    {
      instructions:
        "DRIFT tells you what changed in a library after your training cutoff, using live data from npm, PyPI, crates.io, Go, RubyGems, Maven Central, NuGet, Packagist, pub.dev, Hex and GitHub. " +
        "Call whats_new before writing code against a library that moves fast, passing your training cutoff as `since`. " +
        "Call verify_symbol before using any function, class or method you are not certain exists in the current version. " +
        "Call migrate when upgrading across versions, and check_dependencies on a manifest to see what has drifted.",
    },
  );

  server.registerTool(
    "whats_new",
    {
      title: "What's new since my cutoff",
      description:
        "Releases, new major versions, and breaking / deprecated / removed / renamed APIs in a package since a date or version. " +
        "Pass your training cutoff as `since` (e.g. \"2025-01\") to learn what you don't know.",
      inputSchema: z.object({
        package: pkgName,
        ecosystem,
        since: z.string().max(40).optional().describe('A date ("2025-03" or "2025-03-15") or a version ("4.2.0"). Defaults to 12 months ago.'),
        include_prereleases: z.boolean().optional().describe("Include alpha/beta/rc/canary releases. Default false."),
      }),
      annotations: READ_ONLY,
    },
    async (a) => run(() => whatsNew(a, opts)),
  );

  server.registerTool(
    "verify_symbol",
    {
      title: "Verify a symbol exists",
      description:
        "Downloads the package's real published files and checks whether a function, class, method, constant or type exists in a given version " +
        "(default: latest). Also surfaces release notes that mention it being deprecated, removed or renamed. Use before writing code with an API you are unsure of.",
      inputSchema: z.object({
        package: pkgName,
        ecosystem,
        symbol: z.string().min(1).max(200).describe('Identifier to check, e.g. "useFormState", "BaseSettings", or a dotted path like "Client.chat.completions.create" (the last segment is checked).'),
        version: z.string().max(60).optional().describe('Version to check: exact ("5.0.0"), loose ("5" / "5.1"), or "latest" (default).'),
      }),
      annotations: READ_ONLY,
    },
    async (a) => run(() => verifySymbol(a, opts)),
  );

  server.registerTool(
    "migrate",
    {
      title: "Migration notes between versions",
      description: "Breaking changes, removals, deprecations and renames between two versions of a package, gathered from its release notes or changelog.",
      inputSchema: z.object({
        package: pkgName,
        ecosystem,
        from: z.string().min(1).max(60).describe('Version the code currently uses, e.g. "4.17.21" or "4".'),
        to: z.string().max(60).optional().describe('Target version. Defaults to latest.'),
        include_new_features: z.boolean().optional().describe("Also list new APIs added in the range. Default false."),
      }),
      annotations: READ_ONLY,
    },
    async (a) => run(() => migrate(a, opts)),
  );

  server.registerTool(
    "check_dependencies",
    {
      title: "Check dependency drift",
      description: "Given a list of dependencies (from package.json or requirements.txt), report the latest version of each, how many major versions behind it is, and deprecations. Up to 40 at once.",
      inputSchema: z.object({
        ecosystem,
        dependencies: z
          .array(z.object({ name: pkgName, version: z.string().max(60).optional().describe('Declared version or range, e.g. "^18.2.0" or ">=2.0".') }))
          .min(1)
          .max(100),
      }),
      annotations: READ_ONLY,
    },
    async (a) => run(() => checkDependencies(a, opts)),
  );

  return server;
}
