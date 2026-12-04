# DRIFT

**What changed since your model's training cutoff.**

AI models write code against the libraries they saw in training. Libraries keep moving. A model trained on Zod 3 will happily write Zod 3 code into a Zod 4 project, call hooks that were renamed, and import classes that moved to another package. DRIFT is an MCP server that closes that gap with live registry data, so the model checks before it guesses.

```
whats_new("zod", since: "2025-01")
  Latest 4.6.7 · last release before the cutoff 3.24.1
  136 releases since 2025-01-01, crossing major version 4: expect breaking API changes.

verify_symbol("typescript", "createProgram")
  ❌ createProgram does not appear anywhere in the published files of typescript@7.0.2. Do not use it.

verify_symbol("openai", "OpenAI.responses.create", ecosystem: "pypi")
  ✅ create is defined in openai@3.63.0
  Matches narrowed to files under `responses` → openai/resources/beta/responses/responses.py:121
```

## Tools

1. **`whats_new`**: releases since a date or version, new major versions, and the breaking, removed, deprecated, renamed and new APIs pulled from release notes. Pass the model's training cutoff as `since`.
2. **`verify_symbol`**: downloads the package's real published files (npm tarball or PyPI wheel) and checks whether a function, class, method, constant or type exists in a given version. Dotted paths such as `Client.chat.completions.create` are narrowed to the right module. Also surfaces release notes that mention the symbol.
3. **`migrate`**: breaking changes, removals, deprecations and renames between two versions, with links to the notes that mention a migration guide.
4. **`check_dependencies`**: give it a `package.json` or `requirements.txt` worth of dependencies and get the latest version of each, how many majors behind it is, and deprecation notices.

Ecosystems: **npm** and **PyPI**. Release notes come from GitHub Releases, with `CHANGELOG.md`, `HISTORY.md`, `CHANGES.md` and similar files as fallback.

## Use it

### Local (stdio), any MCP client

```json
{
  "mcpServers": {
    "drift": {
      "command": "npx",
      "args": ["-y", "@pivyon/drift"],
      "env": { "GITHUB_TOKEN": "optional, raises GitHub rate limits" }
    }
  }
}
```

Claude Code:

```bash
claude mcp add drift -- npx -y @pivyon/drift
```

### Remote (Streamable HTTP)

Deploy your own copy to Cloudflare Workers:

```bash
npm install
npx wrangler secret put GITHUB_TOKEN   # a fine-grained token with no scopes is enough
npm run deploy
```

Then add `https://<your-worker>/mcp` as a remote MCP connector in Claude, ChatGPT or any client that supports Streamable HTTP. `verify_symbol` unpacks archives, so it needs the CPU time of the Workers Paid plan; the other tools run comfortably on the free plan.

## How it stays safe

1. **Read-only.** Every tool is annotated read-only and idempotent. Nothing is written anywhere.
2. **Fixed hosts.** Requests go only to `registry.npmjs.org`, `pypi.org`, `files.pythonhosted.org`, `api.github.com` and `raw.githubusercontent.com`. Redirects that leave that list are refused.
3. **Validated input.** Package names are checked against npm and PyPI naming rules, and symbols must be plain identifiers, before anything is fetched.
4. **Bounded work.** Downloads, unpacked size, file count and per-file size are capped. Tarballs are decompressed as a stream, and only files that mention the symbol are kept in memory.
5. **No secrets in the code.** The optional `GITHUB_TOKEN` is read from the environment, sent only to `api.github.com`, and dropped automatically if GitHub rejects it.

## Develop

```bash
npm install
npm run typecheck
npm test          # live smoke tests against npm, PyPI and GitHub
npm run dev       # local Worker at http://localhost:8787/mcp
npm run build     # stdio build in dist/
```

Issues and pull requests are welcome, especially release-note parsing for projects whose changelogs DRIFT reads poorly. Please include the package name.

## License

MIT. Built by [Pivyon](https://pivyon.com).
