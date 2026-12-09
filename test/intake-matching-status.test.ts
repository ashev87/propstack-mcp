import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PropstackError, type PropstackClient } from "../src/propstack-client.js";
import type {
  PropstackContact,
  PropstackDealPipeline,
  PropstackProperty,
  PropstackSearchProfile,
} from "../src/types/propstack.js";
import {
  registerCompositeTools,
  scoreProfileAgainstProperty,
  toBool,
  pickLeadPipeline,
  planContactFill,
  findExistingLead,
} from "../src/tools/composites.js";
import { registerPropertyTools, toPropertyWriteBody } from "../src/tools/properties.js";
import { registerActivityTools } from "../src/tools/activities.js";
import { registerDealTools } from "../src/tools/deals.js";
import { registerSearchProfileTools } from "../src/tools/search-profiles.js";

type Result = { content: { text: string }[]; isError?: boolean };
type RegisteredTool = {
  schema: Record<string, z.ZodType>;
  handler: (args: Record<string, unknown>) => Promise<Result>;
};

function harness(register: (s: McpServer, c: PropstackClient) => void, client: Partial<PropstackClient>) {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool(name: string, _d: string, schema: Record<string, z.ZodType>, handler: RegisteredTool["handler"]) {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  register(server, client as PropstackClient);
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`tool ${name} not registered`);
    const res = await tool.handler(z.object(tool.schema).parse(args));
    return res.content[0]!.text;
  };
  return { call };
}

// The pipelines of a standard Propstack account, owner pipeline first.
const PIPELINES: PropstackDealPipeline[] = [
  { id: 1, name: "100 Eigentümer", broker_ids: null, deal_stages: [
    { id: 10, name: "Neuer Eigentümer-Lead", position: 0, color: null, chance: 0.1 },
  ] },
  { id: 2, name: "200 Käufer", broker_ids: null, deal_stages: [
    { id: 21, name: "Exposé versendet Verkauf", position: 0, color: null, chance: 0.2 },
    { id: 20, name: "Neuer Kaufinteressent", position: 0, color: null, chance: 0.1 },
  ] },
  { id: 3, name: "300 Mieter", broker_ids: null, deal_stages: [
    { id: 30, name: "Neuer Mietinteressent", position: 0, color: null, chance: 0.1 },
  ] },
];

const profile = (over: Record<string, unknown> = {}) => ({
  id: 7, client_id: 99, active: true, marketing_type: "BUY", cities: ["Berlin"],
  rs_types: ["APARTMENT"], price: null, price_to: 560000, base_rent: null, base_rent_to: null,
  number_of_rooms: 3, number_of_rooms_to: 3, living_space: null, living_space_to: null,
  ...over,
} as unknown as PropstackSearchProfile);

const flat = (over: Record<string, unknown> = {}) => ({
  id: 1, title: "3-Zi. Prenzlauer Berg", marketing_type: "BUY", rs_type: "APARTMENT",
  city: "Berlin", price: 549000, base_rent: null, number_of_rooms: 3, living_space: 84,
  ...over,
} as unknown as PropstackProperty);

describe("toBool", () => {
  it("reads every yes/no shape Propstack uses", () => {
    expect(toBool(true)).toBe(true);
    expect(toBool("false")).toBe(false);
    expect(toBool({ label: "Aufzug", value: false, pretty_value: "Nein" })).toBe(false);
    expect(toBool({ value: null, pretty_value: "Ja" })).toBe(true);
    expect(toBool("Nein")).toBe(false);
    expect(toBool(null)).toBeNull();
    expect(toBool(undefined)).toBeNull();
    expect(toBool("vielleicht")).toBeNull();
  });
});

describe("matching: feature criteria", () => {
  it("does not rate a flat without a lift at 100% for a profile that requires one", () => {
    const r = scoreProfileAgainstProperty(profile({ lift: "true" }), flat({ lift: false }));
    expect(r.score).toBeLessThan(r.maxScore);
    expect(r.mismatches).toContain("Lift: wants yes, is no");
  });

  it("reads a lift flag wrapped as { value, pretty_value }", () => {
    const r = scoreProfileAgainstProperty(
      profile({ lift: true }),
      flat({ lift: { label: "Aufzug", value: false, pretty_value: "Nein" } }),
    );
    expect(r.mismatches).toContain("Lift: wants yes, is no");
  });

  it("counts a required feature the property doesn't record, and says so", () => {
    const r = scoreProfileAgainstProperty(profile({ lift: "true" }), flat());
    expect(r.score).toBeLessThan(r.maxScore);
    expect(r.mismatches).toContain("Lift: required, not recorded on the property");
  });

  it("ignores an excluded feature the property doesn't record", () => {
    const r = scoreProfileAgainstProperty(profile({ rented: "false" }), flat());
    expect(r.score).toBe(r.maxScore);
  });

  it("compares marketing type when the property wraps it as { label, value }", () => {
    const r = scoreProfileAgainstProperty(profile(), flat({ marketing_type: { label: "Vermarktungsart", value: "BUY" } }));
    expect(r.matches).toContain("Type: BUY");
  });
});

describe("match_contacts_to_property", () => {
  it("fetches the property with new=1 and names the contacts", async () => {
    const get = vi.fn(async (path: string) => {
      if (path === "/units/1") return flat({ lift: false, balcony: true });
      if (path === "/saved_queries") return { data: [profile({ lift: "true" })], meta: { total_count: 1 } };
      if (path === "/contacts/99") return { id: 99, name: null, first_name: "Markus", last_name: "Vogel" };
      throw new Error(`unexpected ${path}`);
    });
    const { call } = harness(registerCompositeTools, { get } as unknown as Partial<PropstackClient>);
    const text = await call("match_contacts_to_property", { property_id: 1 });

    expect(get).toHaveBeenCalledWith("/units/1", { params: { new: 1 } });
    expect(text).toContain("Markus Vogel (Contact #99)");
    expect(text).toContain("Lift: wants yes, is no");
    expect(text).not.toContain("(100%)");
  });
});

describe("match_properties_to_contact", () => {
  it("asks the property list for expanded records so features are present", async () => {
    const get = vi.fn(async (path: string) => {
      if (path === "/saved_queries") return { data: [profile({ lift: "true" })] };
      if (path === "/units") return { data: [flat({ lift: false })], meta: { total_count: 1 } };
      throw new Error(`unexpected ${path}`);
    });
    const { call } = harness(registerCompositeTools, { get } as unknown as Partial<PropstackClient>);
    const text = await call("match_properties_to_contact", { contact_id: 99 });

    const unitsCall = get.mock.calls.find((c) => c[0] === "/units") as unknown as [string, { params: Record<string, unknown> }];
    expect(unitsCall[1].params["expand"]).toBe(1);
    expect(text).toContain("Lift: wants yes, is no");
  });
});

describe("pickLeadPipeline", () => {
  it("puts a sale lead in the buyer pipeline, not the first (owner) pipeline", () => {
    expect(pickLeadPipeline(PIPELINES, "BUY")?.id).toBe(2);
  });
  it("puts a rental lead in the tenant pipeline", () => {
    expect(pickLeadPipeline(PIPELINES, "RENT")?.id).toBe(3);
  });
  it("uses the only pipeline when there is just one", () => {
    expect(pickLeadPipeline([PIPELINES[0]!], "BUY")?.id).toBe(1);
  });
  it("gives up instead of guessing", () => {
    expect(pickLeadPipeline(PIPELINES, null)).toBeNull();
    const twoBuyer = [PIPELINES[1]!, { ...PIPELINES[1]!, id: 9, name: "Käufer Neubau" }];
    expect(pickLeadPipeline(twoBuyer, "BUY")).toBeNull();
  });
  it("falls back to stage names when no pipeline name says it", () => {
    const unnamed = [
      { ...PIPELINES[0]!, name: "Pipeline A" },
      { ...PIPELINES[1]!, name: "Pipeline B" },
    ];
    expect(pickLeadPipeline(unnamed, "BUY")?.id).toBe(2);
  });
});

const winkler = {
  id: 500, name: null, first_name: "Paul", last_name: "Winkler",
  email: "paul.winkler@example.com", phone: "0171 3920012", home_cell: "0171 3920012",
  home_phone: null, office_phone: null, broker_id: 7, broker: null,
  client_source_id: 3, client_source: null,
} as unknown as PropstackContact;

describe("findExistingLead", () => {
  it("searches email and phone separately and finds a known phone behind a new email", async () => {
    const get = vi.fn(async (_path: string, opts: { params: Record<string, string> }) => {
      if (opts.params["email"]) return { data: [] };
      if (opts.params["phone_number"] === "01713920012") return { data: [winkler] };
      return { data: [] };
    });
    const found = await findExistingLead(
      { get } as unknown as PropstackClient, "p.winkler.muc@example.org", "+49 171 3920012",
    );

    expect(found?.contact.id).toBe(500);
    expect(found?.matchedBy).toBe("phone");
    for (const [, opts] of get.mock.calls) {
      const params = (opts as { params: Record<string, string> }).params;
      expect("email" in params && "phone_number" in params).toBe(false);
    }
  });

  it("returns null when neither matches", async () => {
    const get = vi.fn(async () => ({ data: [] }));
    expect(await findExistingLead({ get } as unknown as PropstackClient, "x@example.com", "030 1234567")).toBeNull();
  });
});

describe("planContactFill", () => {
  it("keeps what the contact already has and reports a different email", () => {
    const { fill, kept } = planContactFill(winkler, {
      first_name: "Paul", last_name: "Winkler", email: "p.winkler.muc@example.org", phone: "+49 171 3920012",
      source_id: 9, broker_id: 8,
    });
    expect(fill).toEqual({});
    expect(kept.join(" ")).toContain("p.winkler.muc@example.org");
  });

  it("fills only empty fields", () => {
    const bare = { ...winkler, email: null, broker_id: null, client_source_id: null } as unknown as PropstackContact;
    const { fill } = planContactFill(bare, {
      first_name: "Paul", last_name: "Winkler", email: "paul@example.com", source_id: 9, broker_id: 8,
    });
    expect(fill).toEqual({ email: "paul@example.com", client_source_id: 9, broker_id: 8 });
  });
});

function intakeClient(opts: { existing?: PropstackContact; dealError?: Error; marketing?: string } = {}) {
  const order: string[] = [];
  const get = vi.fn(async (path: string, o?: { params?: Record<string, unknown> }) => {
    if (path === "/contacts") {
      if (o?.params?.["phone_number"] && opts.existing) return { data: [opts.existing] };
      return { data: [] };
    }
    if (path === "/deal_pipelines") return { data: PIPELINES };
    if (path.startsWith("/units/")) return flat({ marketing_type: opts.marketing ?? "BUY" });
    throw new Error(`unexpected GET ${path}`);
  });
  const post = vi.fn(async (path: string, o: { body: Record<string, Record<string, unknown>> }) => {
    if (path === "/contacts") { order.push("contact"); return { id: 900 }; }
    if (path === "/client_properties") {
      order.push("deal");
      if (opts.dealError) throw opts.dealError;
      return { id: 77 };
    }
    if (path === "/tasks") { order.push(o.body["task"]!["is_reminder"] ? "reminder" : "note"); return { id: 55 }; }
    throw new Error(`unexpected POST ${path}`);
  });
  const put = vi.fn(async () => ({ id: 500 }));
  return { client: { get, post, put } as unknown as Partial<PropstackClient>, get, post, put, order };
}

describe("smart_lead_intake", () => {
  const lead = {
    first_name: "Paul", last_name: "Winkler", email: "p.winkler.muc@example.org",
    phone: "+49 171 3920012", property_id: 1, notes: "Möchte am Samstag besichtigen.",
  };

  it("reuses a contact known by phone instead of creating a duplicate", async () => {
    const c = intakeClient({ existing: winkler });
    const { call } = harness(registerCompositeTools, c.client);
    const text = await call("smart_lead_intake", lead);

    expect(c.post.mock.calls.some((x) => x[0] === "/contacts")).toBe(false);
    expect(c.put).not.toHaveBeenCalled();
    expect(text).toContain("Contact **reused**");
    expect(text).toContain("(ID: 500)");
    expect(text).toContain("Matched by phone");
    expect(text).toContain("Not changed");
  });

  it("creates the deal in the buyer pipeline, before any task", async () => {
    const c = intakeClient();
    const { call } = harness(registerCompositeTools, c.client);
    const text = await call("smart_lead_intake", lead);

    expect(c.order.indexOf("deal")).toBeLessThan(c.order.indexOf("note"));
    expect(c.order.indexOf("deal")).toBeLessThan(c.order.indexOf("reminder"));
    const dealCall = c.post.mock.calls.find((x) => x[0] === "/client_properties")!;
    expect((dealCall[1] as { body: { client_property: Record<string, unknown> } }).body.client_property)
      .toMatchObject({ client_id: 900, property_id: 1, deal_stage_id: 20, deal_pipeline_id: 2 });
    expect(text).toContain('"Neuer Kaufinteressent" (200 Käufer)');
  });

  it("uses the tenant pipeline for a rental", async () => {
    const c = intakeClient({ marketing: "RENT" });
    const { call } = harness(registerCompositeTools, c.client);
    await call("smart_lead_intake", lead);
    const dealCall = c.post.mock.calls.find((x) => x[0] === "/client_properties")!;
    expect((dealCall[1] as { body: { client_property: Record<string, unknown> } }).body.client_property)
      .toMatchObject({ deal_stage_id: 30, deal_pipeline_id: 3 });
  });

  it("uses an explicit deal_stage_id without looking at pipelines", async () => {
    const c = intakeClient();
    const { call } = harness(registerCompositeTools, c.client);
    await call("smart_lead_intake", { ...lead, deal_stage_id: 21 });
    expect(c.get.mock.calls.some((x) => x[0] === "/deal_pipelines")).toBe(false);
    const dealCall = c.post.mock.calls.find((x) => x[0] === "/client_properties")!;
    expect((dealCall[1] as { body: { client_property: Record<string, unknown> } }).body.client_property["deal_stage_id"]).toBe(21);
  });

  it("treats an existing deal as kept, not as a failure", async () => {
    const c = intakeClient({
      dealError: new PropstackError(400, "Bad Request", '{"errors":["Dieser Deal existiert bereits"]}', "/client_properties"),
    });
    const { call } = harness(registerCompositeTools, c.client);
    const text = await call("smart_lead_intake", lead);
    expect(text).toContain("existing deal was kept");
    expect(text).not.toContain("failed to create");
    expect(c.order).toContain("reminder");
  });

  it("creates no deal when the pipeline can't be told apart, and says why", async () => {
    const c = intakeClient({ marketing: "" });
    const { call } = harness(registerCompositeTools, c.client);
    const text = await call("smart_lead_intake", lead);
    expect(c.post.mock.calls.some((x) => x[0] === "/client_properties")).toBe(false);
    expect(text).toContain("Deal: not created");
    expect(text).toContain("200 Käufer (ID: 2)");
  });
});

describe("property status", () => {
  it("sends status as property_status_id", () => {
    expect(toPropertyWriteBody({ title: "X", status: 240828, price: undefined }))
      .toEqual({ title: "X", property_status_id: 240828 });
    expect(toPropertyWriteBody({ title: "X" })).toEqual({ title: "X" });
  });

  it("create_property and update_property no longer send 'status'", async () => {
    const post = vi.fn(async () => ({ id: 1, title: "X", property_status: { id: 240828, name: "Vermarktung" } }));
    const put = vi.fn(async () => ({ id: 1, title: "X", property_status: { id: 5, name: "Akquise" } }));
    const { call } = harness(registerPropertyTools, { post, put } as unknown as Partial<PropstackClient>);

    const created = await call("create_property", { title: "X", status: 240828 });
    expect(post).toHaveBeenCalledWith("/units", { body: { property: { title: "X", property_status_id: 240828 } } });
    expect(created).not.toContain("Note: status");

    const updated = await call("update_property", { id: 1, status: 240828 });
    expect(put).toHaveBeenCalledWith("/units/1", { body: { property: { property_status_id: 240828 } } });
    expect(updated).toContain("Note: status 240828 was sent, but Propstack reports status 5");
  });
});

describe("list_events", () => {
  it("shows the property title instead of 'Untitled'", async () => {
    const get = vi.fn(async (path: string) => {
      if (path === "/events") {
        return { events: [{ id: 1, title: "Besichtigung", starts_at: "2026-12-11T10:30:00+01:00", ends_at: null, state: "neutral", property: { id: 6748162 } }] };
      }
      if (path === "/units") return { data: [{ id: 6748162, title: "3-Zimmer-Altbauwohnung" }] };
      throw new Error(`unexpected ${path}`);
    });
    const { call } = harness(registerActivityTools, { get } as unknown as Partial<PropstackClient>);
    const text = await call("list_events", {});
    expect(text).toContain("Property: 3-Zimmer-Altbauwohnung (ID: 6748162)");
    expect(text).not.toContain("Untitled (ID");
  });

  it("falls back to the ID when the title lookup fails", async () => {
    const get = vi.fn(async (path: string) => {
      if (path === "/events") return { events: [{ id: 1, title: "Besichtigung", property: { id: 5 } }] };
      throw new Error("boom");
    });
    const { call } = harness(registerActivityTools, { get } as unknown as Partial<PropstackClient>);
    const text = await call("list_events", {});
    expect(text).toContain("Property ID: 5");
  });
});

describe("create replies show what was sent", () => {
  it("create_deal names contact, property and stage", async () => {
    const post = vi.fn(async () => ({ id: 77 }));
    const get = vi.fn(async () => ({ data: PIPELINES }));
    const { call } = harness(registerDealTools, { post, get } as unknown as Partial<PropstackClient>);
    const text = await call("create_deal", { client_id: 900, property_id: 1, deal_stage_id: 20 });
    expect(text).toContain("Contact #900 → Property #1");
    expect(text).toContain("Neuer Kaufinteressent");
    expect(text).not.toContain("#?");
  });

  it("create_search_profile names the contact and reports it active", async () => {
    const post = vi.fn(async () => ({ id: 14 }));
    const { call } = harness(registerSearchProfileTools, { post } as unknown as Partial<PropstackClient>);
    const text = await call("create_search_profile", { client_id: 900, marketing_type: "BUY", lift: "true" });
    expect(text).toContain("(Contact: 900)");
    expect(text).toContain("Active: yes");
    expect(text).toContain("Type: BUY");
    expect(text).toContain("Lift: yes");
  });
});
