// Keeps server.json (MCP registry) in step with package.json.
// Runs from the npm "version" hook, so `npm version patch|minor|major` updates both.
import { readFileSync, writeFileSync } from "node:fs";

const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const server = JSON.parse(readFileSync("server.json", "utf8"));
server.version = version;
for (const pkg of server.packages ?? []) pkg.version = version;
writeFileSync("server.json", JSON.stringify(server, null, 2) + "\n");
console.log(`server.json -> ${version}`);
