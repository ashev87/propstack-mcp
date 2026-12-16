import { createRequire } from "node:module";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PropstackClient, V2_BASE } from "./propstack-client.js";
import { type PolicyResult, type ToolPolicy, OPEN_POLICY, withToolPolicy } from "./tool-policy.js";
import { registerContactTools } from "./tools/contacts.js";
import { registerPropertyTools } from "./tools/properties.js";
import { registerTaskTools } from "./tools/tasks.js";
import { registerDealTools } from "./tools/deals.js";
import { registerSearchProfileTools } from "./tools/search-profiles.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerActivityTools } from "./tools/activities.js";
import { registerEmailTools } from "./tools/emails.js";
import { registerEmailTemplateTools } from "./tools/email-templates.js";
import { registerDocumentTools } from "./tools/documents.js";
import { registerRelationshipTools } from "./tools/relationships.js";
import { registerLookupTools } from "./tools/lookups.js";
import { registerCompositeTools } from "./tools/composites.js";
import { registerImageTools } from "./tools/images.js";
import { registerAdminTools } from "./tools/admin.js";
import { registerAcquisitionTools } from "./tools/acquisition.js";

// Single source of truth for the version advertised to MCP clients.
const require = createRequire(import.meta.url);
export const { version: VERSION } = require("../package.json") as { version: string };

export interface ServerOptions {
  apiKey: string;
  policy?: ToolPolicy;
}

/** Build a Propstack MCP server with the tools the policy allows. */
export function createServer({ apiKey, policy = OPEN_POLICY }: ServerOptions): { server: McpServer; tools: PolicyResult } {
  const client = new PropstackClient(apiKey);
  // A few operations (deleting images, image position / floor-plan flag) are
  // only documented in the Propstack API V2 (beta). V2 accepts the same key.
  const v2Client = new PropstackClient(apiKey, V2_BASE);

  const base = new McpServer(
    { name: "propstack-mcp-server", version: VERSION },
    { capabilities: { tools: {} } },
  );
  const { server, result } = withToolPolicy(base, policy);

  registerContactTools(server, client);
  registerPropertyTools(server, client);
  registerTaskTools(server, client);
  registerDealTools(server, client);
  registerSearchProfileTools(server, client);
  registerProjectTools(server, client);
  registerActivityTools(server, client);
  registerEmailTools(server, client);
  registerEmailTemplateTools(server, v2Client);
  registerDocumentTools(server, client);
  registerImageTools(server, client, v2Client);
  registerRelationshipTools(server, client);
  registerLookupTools(server, client);
  registerCompositeTools(server, client);
  registerAcquisitionTools(server, client);
  registerAdminTools(server, client);

  return { server: base, tools: result };
}
