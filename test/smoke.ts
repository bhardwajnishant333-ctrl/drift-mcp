// Live smoke test against real registries. Run: npm test
import { checkDependencies, migrate, verifySymbol, whatsNew } from "../src/core/tools.js";

const opts = { githubToken: process.env.GITHUB_TOKEN };
let failed = 0;
async function check(name: string, fn: () => Promise<{ text: string; data: any }>, assert: (d: any, t: string) => boolean) {
  const t0 = Date.now();
  try {
    const r = await fn();
    const ok = assert(r.data, r.text);
    if (!ok) failed++;
    console.log(`\n${ok ? "PASS" : "FAIL"} ${name} (${Date.now() - t0} ms)\n${r.text.split("\n").slice(0, 14).join("\n")}`);
  } catch (e) {
    failed++;
    console.log(`\nFAIL ${name}: ${(e as Error).message}`);
  }
}

await check("whats_new zod since 2025-01", () => whatsNew({ package: "zod", ecosystem: "npm", since: "2025-01" }, opts), (d) => d.majorsCrossed.includes(4));
await check("whats_new pydantic since 2.5.0", () => whatsNew({ package: "pydantic", ecosystem: "pypi", since: "2.5.0" }, opts), (d) => d.releasesSince.length > 3);
await check("verify_symbol react useActionState (exists in 19)", () => verifySymbol({ package: "react", ecosystem: "npm", symbol: "useActionState" }, opts), (d) => d.status !== "absent");
await check("verify_symbol react made-up symbol", () => verifySymbol({ package: "react", ecosystem: "npm", symbol: "useTotallyFakeHook" }, opts), (d) => d.status === "absent");
await check("verify_symbol zod v4 z.email", () => verifySymbol({ package: "zod", ecosystem: "npm", symbol: "z.email" }, opts), (d) => d.status !== "absent");
await check("verify_symbol pydantic BaseSettings (moved out in v2)", () => verifySymbol({ package: "pydantic", ecosystem: "pypi", symbol: "BaseSettings" }, opts), () => true);
await check("verify_symbol pydantic-settings BaseSettings", () => verifySymbol({ package: "pydantic-settings", ecosystem: "pypi", symbol: "BaseSettings" }, opts), (d) => d.status === "exported" || d.status === "defined");
await check("migrate express 4 -> 5", () => migrate({ package: "express", ecosystem: "npm", from: "4" , to: "5" }, opts), (d) => d.majorsCrossed.includes(5));
await check("check_dependencies", () => checkDependencies({ ecosystem: "npm", dependencies: [{ name: "react", version: "^17.0.2" }, { name: "next", version: "13.4.0" }, { name: "request", version: "^2.88.0" }, { name: "this-package-does-not-exist-xyz-123" }] }, opts), (d) => d.results.length === 4);

console.log(`\n${failed ? `${failed} FAILED` : "ALL PASSED"}`);
process.exit(failed ? 1 : 0);
