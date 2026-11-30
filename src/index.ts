#!/usr/bin/env node

import "dotenv/config";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { assertHttpAuthConfigured, loadConfig } from "./config.js";
import { createMcpHttpServer } from "./http.js";
import { createServer, VERSION } from "./server.js";
import { policyFromEnv } from "./tool-policy.js";

// The key is optional at startup so the server can boot and advertise its
// tools even when no key is configured. This is required by MCP registry
// scanners (e.g. Glama), which launch the server and call `tools/list`
// without any secrets. A missing key only fails at request time, where it
// surfaces as a clear "Invalid API key" tool error instead of crashing the
// whole process on boot.
const PROPSTACK_API_KEY = process.env["PROPSTACK_API_KEY"] ?? "";

if (!PROPSTACK_API_KEY) {
  console.error(
    "Warning: PROPSTACK_API_KEY is not set. The server will start and expose " +
      "its tools, but every tool call will fail until you configure the key.",
  );
}

async function main() {
  const config = loadConfig(process.argv.slice(2), process.env);
  const policy = policyFromEnv(process.env);

  // Build once up front to report which tools the policy exposes, and to
  // catch names in PROPSTACK_TOOLS / PROPSTACK_DISABLED_TOOLS that match no tool.
  const first = createServer({ apiKey: PROPSTACK_API_KEY, policy });
  const known = new Set([...first.tools.registered, ...first.tools.skipped]);
  const unknown = [...(policy.allow ?? []), ...policy.deny].filter((n) => !known.has(n));
  if (unknown.length) console.error(`Warning: unknown tool names in the tool lists: ${unknown.join(", ")}`);
  if (policy.readOnly || policy.allow || policy.deny.size) {
    console.error(
      `Tool policy: ${first.tools.registered.length} tools enabled, ${first.tools.skipped.length} disabled` +
        (policy.readOnly ? " (read-only)" : ""),
    );
  }

  if (config.transport === "http") {
    assertHttpAuthConfigured(config);
    if (config.authTokens.length === 0) {
      console.error("Warning: MCP_ALLOW_NO_AUTH is set. The HTTP endpoint accepts requests without a token.");
    }
    const http = createMcpHttpServer({
      config,
      version: VERSION,
      makeServer: () => createServer({ apiKey: PROPSTACK_API_KEY, policy }).server,
    });
    http.listen(config.port, config.host, () => {
      console.error(`Propstack MCP server ${VERSION} on http://${config.host}:${config.port}${config.path}`);
    });
    const stop = () => http.close(() => process.exit(0));
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    return;
  }

  const transport = new StdioServerTransport();
  await first.server.connect(transport);
  console.error("Propstack MCP server running on stdio");
}

main().catch((err) => {
  console.error("Fatal:", err instanceof Error ? err.message : err);
  process.exit(1);
});
