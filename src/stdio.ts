#!/usr/bin/env node
// Local MCP server over stdio: `npx @pivyon/drift`.

import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { buildServer } from "./server.js";

const server = buildServer({ githubToken: process.env.GITHUB_TOKEN });
await server.connect(new StdioServerTransport());
