import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PropstackClient } from "../src/propstack-client.js";
import { registerLookupTools } from "../src/tools/lookups.js";
import { registerContactTools } from "../src/tools/contacts.js";
import { registerActivityTools, toPropstackTime } from "../src/tools/activities.js";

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

describe("search_activities: periods and counting", () => {
  it("turns plain dates into German-time timestamps and passes the filters on", async () => {
    const get = vi.fn().mockResolvedValue({ data: [], meta: { total_count: 0 } });
    const call = harness(registerActivityTools, { get });
    await call("search_activities", {
      type: "note",
      original_created_at_from: "2026-11-01",
      original_created_at_to: "2026-11-30",
      creator_id: 7,
    });
    expect(get).toHaveBeenCalledWith("/activities", { params: {
      item_type: "note",
      creator_id: 7,
      original_created_at_from: "2026-11-01T00:00:00+01:00",
      original_created_at_to: "2026-11-30T23:59:59+01:00",
    } });
  });

  it("uses the summer offset in summer and keeps full timestamps as given", () => {
    expect(toPropstackTime("2026-07-15", false)).toBe("2026-07-15T00:00:00+02:00");
    expect(toPropstackTime("2026-07-15", true)).toBe("2026-07-15T23:59:59+02:00");
    expect(toPropstackTime("2026-12-07T10:00:00+01:00", false)).toBe("2026-12-07T10:00:00+01:00");
    expect(toPropstackTime("2026-12-07T10:00:00Z", true)).toBe("2026-12-07T10:00:00Z");
    // Clock-change days: the morning still has the old offset, the evening the new one.
    expect(toPropstackTime("2026-03-29", false)).toBe("2026-03-29T00:00:00+01:00");
    expect(toPropstackTime("2026-03-29", true)).toBe("2026-03-29T23:59:59+02:00");
    expect(toPropstackTime("2026-10-25", false)).toBe("2026-10-25T00:00:00+02:00");
    expect(toPropstackTime("2026-10-25", true)).toBe("2026-10-25T23:59:59+01:00");
    expect(toPropstackTime("November", false)).toBeNull();
    expect(toPropstackTime("01.11.2026", false)).toBeNull();
    expect(toPropstackTime("2026-13-45", false)).toBeNull();
  });

  it("rejects a date it cannot read, without calling Propstack", async () => {
    const get = vi.fn();
    const call = harness(registerActivityTools, { get });
    const res = await call("search_activities", { starts_at_from: "letzten Monat" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("starts_at_from");
    expect(get).not.toHaveBeenCalled();
  });

  it("count_only asks for one entry and returns only the total", async () => {
    const get = vi.fn().mockResolvedValue({
      data: [{ id: 1, title: "Telefonat mit Frau Hartmann", body: "vertraulich", conversation_type: "note" }],
      meta: { total_count: 299 },
    });
    const call = harness(registerActivityTools, { get });
    const res = await call("search_activities", {
      type: "note", count_only: true, page: 4, per: 100,
      starts_at_from: "2026-11-01", starts_at_to: "2026-11-30",
    });
    const text = res.content[0]!.text;
    expect(get).toHaveBeenCalledWith("/activities", { params: {
      item_type: "note", per: 1,
      starts_at_from: "2026-11-01T00:00:00+01:00",
      starts_at_to: "2026-11-30T23:59:59+01:00",
    } });
    expect(text).toContain("299 activities match");
    expect(text).toContain("type note");
    expect(text).not.toContain("Hartmann");
    expect(text).not.toContain("vertraulich");
    expect(text).not.toContain("mailbox");
  });

  it("count_only warns that emails can count more than once", async () => {
    const get = vi.fn().mockResolvedValue({ data: [], meta: { total_count: 8257 } });
    const call = harness(registerActivityTools, { get });
    const text = (await call("search_activities", { type: "message", count_only: true })).content[0]!.text;
    expect(text).toContain("8257 activities match");
    expect(text).toContain("more than once");
  });

  it("count_only says so when Propstack sends no total", async () => {
    const get = vi.fn().mockResolvedValue({ data: [] });
    const call = harness(registerActivityTools, { get });
    const res = await call("search_activities", { count_only: true });
    expect(res.isError).toBe(true);
  });

  it("shows the linked contacts and properties of each entry", async () => {
    const get = vi.fn().mockResolvedValue({
      data: [{
        id: 5, title: "Besichtigung", conversation_type: "event", broker_id: 2, creator_id: 9,
        client_ids: [11], client_names: ["Julia Hartmann"],
        property_ids: [6748162, 6748163], property_names: ["Stargarder Straße 14", "Rigaer Straße 41"],
        created_at: "2026-12-11T10:30:00+01:00",
      }],
      meta: { total_count: 1 },
    });
    const call = harness(registerActivityTools, { get });
    const text = (await call("search_activities", {})).content[0]!.text;
    expect(text).toContain("Contact: Julia Hartmann (ID: 11)");
    expect(text).toContain("Property: Stargarder Straße 14 (ID: 6748162), Rigaer Straße 41 (ID: 6748163)");
    expect(text).toContain("Created by user ID: 9");
  });

  it("says when a list is longer than Propstack lets you page", async () => {
    const get = vi.fn().mockResolvedValue({
      data: [{ id: 1, title: "Mail", conversation_type: "message" }],
      meta: { total_count: 435000 },
    });
    const call = harness(registerActivityTools, { get });
    const text = (await call("search_activities", { type: "message" })).content[0]!.text;
    expect(text).toContain("first 10,000");
    expect(text).toContain("count_only");
  });
});
