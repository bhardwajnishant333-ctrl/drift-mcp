// Live checks across all ten ecosystems: one real symbol (must be found) and one fake (must be absent).
import { whatsNew, verifySymbol } from "../src/core/tools.js";
import type { Ecosystem } from "../src/core/registry.js";

const cases: [Ecosystem, string, string, string][] = [
  ["npm", "react", "useActionState", "useTotallyFakeHook"],
  ["pypi", "requests", "Session", "TotallyFakeSession"],
  ["cargo", "serde", "Deserialize", "TotallyFakeTrait"],
  ["go", "github.com/gin-gonic/gin", "Context.JSON", "Context.TotallyFake"],
  ["rubygems", "rack", "Request", "TotallyFakeRequest"],
  ["maven", "com.google.code.gson:gson", "Gson.toJson", "Gson.totallyFake"],
  ["nuget", "Newtonsoft.Json", "JsonConvert.SerializeObject", "JsonConvert.TotallyFake"],
  ["packagist", "monolog/monolog", "Logger", "TotallyFakeLogger"],
  ["pub", "http", "Client", "TotallyFakeClient"],
  ["hex", "jason", "Jason.encode", "Jason.totally_fake"],
];

const opts = { githubToken: process.env.GITHUB_TOKEN };
let failed = 0;
for (const [eco, pkg, real, fake] of cases) {
  const t0 = Date.now();
  try {
    const w = await whatsNew({ package: pkg, ecosystem: eco, since: "2025-06" }, opts);
    const r = await verifySymbol({ package: pkg, ecosystem: eco, symbol: real }, opts);
    const f = await verifySymbol({ package: pkg, ecosystem: eco, symbol: fake }, opts);
    const ok = r.data.status !== "absent" && f.data.status === "absent" && !!w.data.latest;
    if (!ok) failed++;
    console.log(`${ok ? "PASS" : "FAIL"} ${eco.padEnd(9)} ${pkg} latest=${w.data.latest} releases=${(w.data.releasesSince as unknown[]).length} real=${r.data.status} fake=${f.data.status} files=${r.data.filesScanned} ${Date.now() - t0}ms`);
    if (!ok || process.env.VERBOSE) console.log(r.text.split("\n").slice(0, 6).join("\n") + "\n");
    for (const n of (w.data.notes as string[]) ?? []) console.log("   note:", n);
  } catch (e) {
    failed++;
    console.log(`FAIL ${eco} ${pkg}: ${(e as Error).message}`);
  }
}
console.log(failed ? `${failed} FAILED` : "ALL 10 ECOSYSTEMS PASSED");
process.exit(failed ? 1 : 0);
