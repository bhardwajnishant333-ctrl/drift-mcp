// Remote MCP server on Cloudflare Workers. Endpoint: /mcp (Streamable HTTP, stateless).

import { createMcpHandler } from "agents/mcp/server";
import { buildServer, VERSION } from "./server.js";

interface Env {
  GITHUB_TOKEN?: string;
}

const LANDING = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DRIFT · what changed since your model's cutoff</title>
<style>body{font:16px/1.6 ui-sans-serif,system-ui,sans-serif;max-width:640px;margin:12vh auto;padding:0 24px;background:#0b0c0e;color:#e8e6e1}
code{background:#1a1c20;padding:2px 6px;border-radius:4px}a{color:#9ecbff}h1{letter-spacing:.2em;font-weight:600}</style>
<h1>DRIFT</h1>
<p>An MCP server that tells AI models what changed in a library since their training cutoff, using live data from npm, PyPI, crates.io, Go, RubyGems, Maven Central, NuGet, Packagist, pub.dev and Hex.</p>
<p>Add this URL as a remote MCP connector: <code>{{URL}}</code></p>
<p>Tools: <code>whats_new</code> · <code>verify_symbol</code> · <code>migrate</code> · <code>check_dependencies</code></p>
<p><a href="https://github.com/bhardwajnishant333-ctrl/drift-mcp">Source on GitHub</a> · MIT · v${VERSION}</p>`;

export default {
  async fetch(request: Request, env: Env, ctx: { waitUntil(p: Promise<unknown>): void; passThroughOnException(): void }) {
    const url = new URL(request.url);
    if (url.pathname === "/" && request.method === "GET") {
      const page = LANDING.replace("{{URL}}", `${url.origin}/mcp`);
      return new Response(page, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    if (url.pathname === "/health") return Response.json({ ok: true, version: VERSION });
    const handler = createMcpHandler(() => buildServer({ githubToken: env.GITHUB_TOKEN }), { route: "/mcp" });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return handler(request, env, ctx as any);
  },
};
