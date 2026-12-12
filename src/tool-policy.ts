import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * Which tools a server exposes, and the MCP annotations each one carries.
 *
 * Tools are classified by name, so a new tool is classified the moment it is
 * registered. Anything that is not clearly a read is treated as a write: an
 * unknown verb never slips into read-only mode by accident.
 */

export type ToolKind = "read" | "write" | "destructive";

const READ_PREFIXES = ["search_", "get_", "list_", "match_"];
const READ_NAMES = new Set(["full_contact_360", "property_performance_report", "pipeline_summary"]);

/** Writes that cannot be taken back once they run, though their name is not delete_. */
const DESTRUCTIVE_NAMES = new Set(["send_email"]);

/** Writes that leave the same end state when repeated with the same arguments. */
const IDEMPOTENT_PREFIXES = ["update_", "delete_"];

export function toolKind(name: string): ToolKind {
  if (name.startsWith("delete_") || DESTRUCTIVE_NAMES.has(name)) return "destructive";
  if (READ_NAMES.has(name) || READ_PREFIXES.some((p) => name.startsWith(p))) return "read";
  return "write";
}

export interface ToolPolicy {
  /** Only read tools are registered. */
  readOnly: boolean;
  /** If set, only these tools are registered (before readOnly is applied). */
  allow: Set<string> | null;
  /** These tools are never registered. */
  deny: Set<string>;
}

export const OPEN_POLICY: ToolPolicy = { readOnly: false, allow: null, deny: new Set() };

/** "a, b ,c" -> Set{a,b,c}; empty or unset -> null. */
export function parseToolList(value: string | undefined): Set<string> | null {
  if (!value) return null;
  const names = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return names.length ? new Set(names) : null;
}

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

/**
 * PROPSTACK_READONLY=true        only read tools
 * PROPSTACK_TOOLS=a,b,c          only these tools
 * PROPSTACK_DISABLED_TOOLS=x,y   never these tools
 */
export function policyFromEnv(env: NodeJS.ProcessEnv): ToolPolicy {
  return {
    readOnly: truthy(env["PROPSTACK_READONLY"]),
    allow: parseToolList(env["PROPSTACK_TOOLS"]),
    deny: parseToolList(env["PROPSTACK_DISABLED_TOOLS"]) ?? new Set(),
  };
}

export function isToolEnabled(name: string, policy: ToolPolicy): boolean {
  if (policy.deny.has(name)) return false;
  if (policy.allow && !policy.allow.has(name)) return false;
  if (policy.readOnly && toolKind(name) !== "read") return false;
  return true;
}

function titleFor(name: string): string {
  const words = name.split("_");
  const text = words.join(" ").replace(/\b360\b/, "360°");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** MCP tool annotations; clients use them to decide when to ask before a call. */
export function annotationsFor(name: string): ToolAnnotations {
  const kind = toolKind(name);
  return {
    title: titleFor(name),
    readOnlyHint: kind === "read",
    destructiveHint: kind === "destructive",
    // Reads never change anything; updates and deletes repeated with the same
    // arguments change nothing more. Creates, uploads and sends add a new item each time.
    idempotentHint: kind === "read" || IDEMPOTENT_PREFIXES.some((p) => name.startsWith(p)),
    // Every tool talks to the Propstack API, an external system.
    openWorldHint: true,
  };
}

export interface PolicyResult {
  /** Names of the tools that were registered. */
  registered: string[];
  /** Names of the tools that the policy left out. */
  skipped: string[];
}

/**
 * Wrap a server so that `server.tool(...)` registers only the tools the
 * policy allows, and adds annotations to each. The tool modules stay
 * unchanged: they call `server.tool(name, description, schema, handler)`.
 */
export function withToolPolicy(server: McpServer, policy: ToolPolicy): { server: McpServer; result: PolicyResult } {
  const result: PolicyResult = { registered: [], skipped: [] };
  const original = server.tool.bind(server) as (...args: unknown[]) => unknown;

  const tool = (name: string, ...rest: unknown[]) => {
    if (!isToolEnabled(name, policy)) {
      result.skipped.push(name);
      return undefined;
    }
    result.registered.push(name);
    // Shape used by every tool module: (description, paramsShape, handler).
    // Insert the annotations before the handler; leave any other shape alone.
    if (rest.length === 3 && typeof rest[0] === "string" && typeof rest[2] === "function") {
      return original(name, rest[0], rest[1], annotationsFor(name), rest[2]);
    }
    return original(name, ...rest);
  };

  const wrapped = new Proxy(server, {
    get(target, prop, receiver) {
      if (prop === "tool") return tool;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { server: wrapped, result };
}
