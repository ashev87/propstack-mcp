import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PropstackClient } from "../src/propstack-client.js";
import { registerLookupTools } from "../src/tools/lookups.js";
import { registerContactTools } from "../src/tools/contacts.js";
import { registerActivityTools } from "../src/tools/activities.js";

type RegisteredTool = {
  schema: Record<string, z.ZodType>;
  handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

function harness(register: (s: McpServer, c: PropstackClient) => void, client: Record<string, unknown>) {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool(name: string, _description: string, schema: Record<string, z.ZodType>, handler: RegisteredTool["handler"]) {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  register(server, client as unknown as PropstackClient);
  return (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`tool ${name} not registered`);
    return tool.handler(z.object(tool.schema).parse(args));
  };
}

describe("list_teams", () => {
  it("reads the documented /departments endpoint", async () => {
    const get = vi.fn().mockResolvedValue([{ id: 1, name: "Geschäftsführung", broker_ids: [1, 2] }]);
    const call = harness(registerLookupTools, { get });
    const res = await call("list_teams", {});
    expect(get).toHaveBeenCalledWith("/departments");
    expect(res.content[0]!.text).toContain("Geschäftsführung");
    expect(res.content[0]!.text).toContain("Members: 1, 2");
  });
});

describe("get_contact", () => {
  it("shows owned properties, relationships, sub-contacts and documents when included", async () => {
    const get = vi.fn().mockResolvedValue({
      id: 38998878,
      first_name: "Thomas",
      last_name: "Becker",
      owned_properties: [{ id: 6608979, title: "[TEST] 3-Zimmer-Wohnung Lindenstraße 4" }],
      relationships: [{ id: 1, client_id: 38998878, property_id: 6608979, internal_name: "owner", name: "Eigentümer" }],
      children: [{ id: 38998880, first_name: "Sabine", last_name: "Becker" }],
      documents: [{ id: 7 }, { id: 8 }],
    });
    const call = harness(registerContactTools, { get });
    const res = await call("get_contact", { id: 38998878, include: "owned_properties,relationships,children,documents" });
    const text = res.content[0]!.text;
    expect(text).toContain("Owned properties: [TEST] 3-Zimmer-Wohnung Lindenstraße 4 (ID: 6608979)");
    expect(text).toContain("Relationships: Eigentümer → property 6608979");
    expect(text).toContain("Sub-contacts: Sabine Becker (ID: 38998880)");
    expect(text).toContain("Documents: 2 file(s)");
  });

  it("adds nothing when no related data was requested", async () => {
    const get = vi.fn().mockResolvedValue({ id: 1, first_name: "Anna", last_name: "Maier" });
    const call = harness(registerContactTools, { get });
    const text = (await call("get_contact", { id: 1 })).content[0]!.text;
    expect(text).not.toContain("Owned properties");
    expect(text).not.toContain("Relationships");
  });
});

describe("search_activities", () => {
  it("sends the type filter as item_type", async () => {
    const get = vi.fn().mockResolvedValue({ data: [], meta: { total_count: 0 } });
    const call = harness(registerActivityTools, { get });
    await call("search_activities", { type: "message", property_id: 5 });
    expect(get).toHaveBeenCalledWith("/activities", { params: { item_type: "message", property_id: 5 } });
  });

  it("drops entries of another type if Propstack returns them anyway", async () => {
    const get = vi.fn().mockResolvedValue({
      data: [
        { id: 1, title: "Mail", conversation_type: "message" },
        { id: 2, title: "Notiz", conversation_type: "note" },
      ],
      meta: { total_count: 2 },
    });
    const call = harness(registerActivityTools, { get });
    const text = (await call("search_activities", { type: "message" })).content[0]!.text;
    expect(text).toContain("Mail");
    expect(text).not.toContain("Notiz");
    expect(text).toContain("Found 1 activities");
  });

  it("sends no item_type when no type is given", async () => {
    const get = vi.fn().mockResolvedValue({ data: [], meta: { total_count: 0 } });
    const call = harness(registerActivityTools, { get });
    await call("search_activities", { client_id: 3 });
    expect(get).toHaveBeenCalledWith("/activities", { params: { client_id: 3 } });
  });
});
