import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PropstackError, type PropstackClient } from "../src/propstack-client.js";
import {
  registerAcquisitionTools,
  normalizeSourceUrl,
  computePriceCut,
  acquisitionTitle,
  buildPriceNote,
  dueDate,
} from "../src/tools/acquisition.js";
import { toolKind } from "../src/tool-policy.js";

type Result = { content: { text: string }[]; isError?: boolean };
type RegisteredTool = {
  schema: Record<string, z.ZodType>;
  handler: (args: Record<string, unknown>) => Promise<Result>;
};

function harness(client: unknown, env: NodeJS.ProcessEnv = {}) {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool(name: string, _d: string, schema: Record<string, z.ZodType>, handler: RegisteredTool["handler"]) {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  registerAcquisitionTools(server, client as PropstackClient, env);
  const tool = tools.get("create_acquisition_lead")!;
  return {
    parse: (args: Record<string, unknown>) => z.object(tool.schema).parse(args),
    call: async (args: Record<string, unknown>) => tool.handler(z.object(tool.schema).parse(args)),
  };
}

/** The JSON block at the end of a result. */
function payload(res: Result): Record<string, unknown> {
  const m = /```json\n([\s\S]*?)\n```/.exec(res.content[0]!.text);
  if (!m) throw new Error(`no JSON block in: ${res.content[0]!.text}`);
  return JSON.parse(m[1]!);
}

const URL_ = "https://www.casafari.com/listing/12345";

/** Intl puts a no-break space before "€" and "%"; compare with plain spaces. */
const plain = (s: unknown) => String(s).replace(/\u00a0/g, " ");

const INPUT = {
  street: "Teststraße",
  house_number: "1",
  zip_code: "10115",
  city: "Berlin",
  property_type: "apartment",
  old_price: 450000,
  new_price: 420000,
  price_cut_date: "2026-12-14",
  source_url: URL_,
  source_name: "CASAFARI",
  living_space_sqm: 78,
  rooms: 3,
  task_assignee: 42,
};

const FIELD_GROUPS = {
  data: [{ id: 1, name: "Akquise", entity: "for_properties", custom_fields: [
    { id: 9, name: "source_url", pretty_name: "Source URL", field_type: "String", position: 1, unit: null, custom_options: [] },
  ] }],
};
const STATUSES = {
  data: [
    { id: 274, name: "Verfügbar", position: 1, color: null, nonpublic: false },
    { id: 280, name: "Akquise", position: 0, color: null, nonpublic: true },
    { id: 278, name: "Verkauft", position: 5, color: null, nonpublic: true },
  ],
};

/** A client whose GETs answer like a Propstack account with the field and an Akquise status. */
function fakeClient(opts: {
  existing?: { id: number; custom_fields: Record<string, unknown> }[];
  statuses?: unknown;
  groups?: unknown;
  post?: (path: string, body: unknown) => Promise<unknown>;
} = {}) {
  const get = vi.fn(async (path: string, _o?: { params?: Record<string, unknown> }) => {
    if (path === "/custom_field_groups") return opts.groups ?? FIELD_GROUPS;
    if (path === "/property_statuses") return opts.statuses ?? STATUSES;
    if (path === "/units") return { data: opts.existing ?? [], meta: { total_count: (opts.existing ?? []).length } };
    if (path === "/units/900") {
      return { id: 900, title: "x", property_status: { id: 280, name: "Akquise" }, custom_fields: { source_url: URL_ } };
    }
    throw new Error(`unexpected GET ${path}`);
  });
  let taskId = 500;
  const post = vi.fn(async (path: string, o?: { body?: unknown }) => {
    if (opts.post) return opts.post(path, o?.body);
    if (path === "/units") return { ok: true, id: 900 };
    if (path === "/tasks") return { id: ++taskId };
    throw new Error(`unexpected POST ${path}`);
  });
  return { get, post, delete: vi.fn() };
}

describe("pure helpers", () => {
  it("computes the cut in € and % (one decimal)", () => {
    expect(computePriceCut(450000, 420000)).toEqual({ old_price: 450000, new_price: 420000, euro: 30000, percent: 6.7 });
  });

  it("normalises the URL: trims, drops fragment and utm_* only", () => {
    expect(normalizeSourceUrl("  https://x.de/a?id=7&utm_source=nl#top ")).toBe("https://x.de/a?id=7");
    expect(normalizeSourceUrl("https://x.de/A/B")).toBe("https://x.de/A/B");
  });

  it("builds the title and the German note", () => {
    const cut = computePriceCut(450000, 420000);
    expect(acquisitionTitle({ street: "Teststraße", house_number: "1", city: "Berlin" }, cut))
      .toBe("Akquise: Teststraße 1, Berlin (−6,7 %)");
    const note = buildPriceNote({ cut, price_cut_date: "2026-12-14", source_url: URL_, source_name: "CASAFARI", note: "<b>x</b>" });
    expect(plain(note.body)).toContain("Alter Preis: 450.000 €");
    expect(plain(note.body)).toContain("Neuer Preis: 420.000 €");
    expect(plain(note.body)).toContain("Abschlag: 30.000 € (6,7 %)");
    expect(plain(note.body)).toContain("Datum der Preissenkung: 14.12.2026");
    expect(plain(note.body)).toContain(`CASAFARI – <a href="${URL_}">`);
    expect(plain(note.body)).toContain("&lt;b&gt;x&lt;/b&gt;");
  });

  it("puts the due date N days ahead at 09:00", () => {
    const d = dueDate(2, new Date(2026, 11, 16, 15, 30));
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours()]).toEqual([2026, 11, 18, 9]);
  });

  it("is classified as a write tool", () => {
    expect(toolKind("create_acquisition_lead")).toBe("write");
  });
});

describe("create_acquisition_lead", () => {
  it("happy path: checks duplicates, then creates property, note and to-do", async () => {
    const client = fakeClient();
    const res = await harness(client).call(INPUT);
    const out = payload(res);

    expect(res.isError).toBeUndefined();
    expect(out).toMatchObject({
      status: "created",
      property_id: 900,
      note_id: 501,
      task_id: 502,
      title: "Akquise: Teststraße 1, Berlin (−6,7 %)",
      status_id: 280,
      price_cut: { euro: 30000, percent: 6.7 },
    });
    expect(out["warnings"]).toBeUndefined();

    // Duplicate check: exact custom-field match, archived included.
    const dupCall = client.get.mock.calls.find(([p]) => p === "/units")!;
    expect(dupCall[1]!.params).toMatchObject({ cf_source_url: URL_, exact: 1, archived: "-1" });

    // Order: duplicate check before any write.
    const firstPost = client.post.mock.invocationCallOrder[0]!;
    const dupOrder = client.get.mock.invocationCallOrder[client.get.mock.calls.indexOf(dupCall)]!;
    expect(dupOrder).toBeLessThan(firstPost);

    const [unitPath, unitOpts] = client.post.mock.calls[0]! as [string, { body: { property: Record<string, unknown> }; retryOnNetworkError: boolean }];
    expect(unitPath).toBe("/units");
    expect(unitOpts.retryOnNetworkError).toBe(false);
    expect(unitOpts.body.property).toMatchObject({
      title: "Akquise: Teststraße 1, Berlin (−6,7 %)",
      marketing_type: "BUY",
      rs_type: "APARTMENT",
      object_type: "LIVING",
      street: "Teststraße",
      house_number: "1",
      zip_code: "10115",
      city: "Berlin",
      price: 420000,
      living_space: 78,
      number_of_rooms: 3,
      property_status_id: 280,
      partial_custom_fields: { source_url: URL_ },
    });
    expect(unitOpts.body.property).not.toHaveProperty("status");

    const tasks = client.post.mock.calls.filter(([p]) => p === "/tasks").map(([, o]) => (o as { body: { task: Record<string, unknown> } }).body.task);
    const note = tasks.find((t) => !t["is_reminder"])!;
    const todo = tasks.find((t) => t["is_reminder"])!;
    expect(note).toMatchObject({ property_ids: [900] });
    expect(plain(note["body"])).toContain("Abschlag: 30.000 € (6,7 %)");
    expect(todo).toMatchObject({ title: "Eigentümer kontaktieren", property_ids: [900], broker_id: 42, done: false });
  });

  it("leaves the type empty for 'other' and omits the assignee when not given", async () => {
    const client = fakeClient();
    const { task_assignee: _omit, ...rest } = INPUT;
    await harness(client).call({ ...rest, property_type: "other" });
    const property = (client.post.mock.calls[0]![1] as { body: { property: Record<string, unknown> } }).body.property;
    expect(property).not.toHaveProperty("rs_type");
    expect(property).not.toHaveProperty("object_type");
    const todo = client.post.mock.calls.map(([, o]) => (o as { body: { task?: Record<string, unknown> } }).body.task)
      .find((t) => t?.["is_reminder"])!;
    expect(todo).not.toHaveProperty("broker_id");
  });

  it("duplicate: an existing source_url creates nothing", async () => {
    const client = fakeClient({ existing: [{ id: 777, custom_fields: { source_url: URL_ } }] });
    const res = await harness(client).call(INPUT);
    expect(payload(res)).toEqual({ status: "skipped_duplicate", existing_id: 777, source_url: URL_ });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("duplicate: matches after normalising the incoming URL (fragment, utm_*)", async () => {
    const client = fakeClient({ existing: [{ id: 777, custom_fields: { source_url: { value: URL_ } } }] });
    const res = await harness(client).call({ ...INPUT, source_url: `${URL_}?utm_source=mail#photos` });
    expect(payload(res)).toMatchObject({ status: "skipped_duplicate", existing_id: 777 });
    expect(client.post).not.toHaveBeenCalled();
  });

  it("refuses to create when Propstack returns hits that do not carry the URL (filter not applied)", async () => {
    const client = fakeClient({ existing: [{ id: 1, custom_fields: { source_url: "https://other" } }] });
    const res = await harness(client).call(INPUT);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/Duplicate check failed/);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("partial failure: property exists, the note fails, the to-do is created", async () => {
    let n = 0;
    const client = fakeClient({
      post: async (path, body) => {
        if (path === "/units") return { ok: true, id: 900 };
        const task = (body as { task: Record<string, unknown> }).task;
        if (!task["is_reminder"]) throw new PropstackError(422, "Unprocessable", '{"errors":{"body":["ist ungültig"]}}', "/tasks");
        return { id: 600 + ++n };
      },
    });
    const res = await harness(client).call(INPUT);
    const out = payload(res);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/^PARTIAL FAILURE: property 900 was created/);
    expect(out).toMatchObject({
      status: "partial_failure",
      property_id: 900,
      note_id: null,
      task_id: 601,
      created: ["property", "task"],
    });
    expect(out["not_created"]).toEqual([{ step: "note", error: expect.stringContaining("body: ist ungültig") }]);
  });

  it("partial failure: both note and to-do fail", async () => {
    const client = fakeClient({
      post: async (path) => {
        if (path === "/units") return { ok: true, id: 900 };
        throw new PropstackError(500, "Server Error", "boom", "/tasks");
      },
    });
    const out = payload(await harness(client).call(INPUT));
    expect(out).toMatchObject({ status: "partial_failure", property_id: 900, note_id: null, task_id: null, created: ["property"] });
    expect((out["not_created"] as unknown[]).length).toBe(2);
  });

  it("invalid input: new_price >= old_price is rejected before any API call", async () => {
    const client = fakeClient();
    for (const new_price of [450000, 460000]) {
      const res = await harness(client).call({ ...INPUT, new_price });
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch(/new_price .* must be lower than old_price/);
    }
    expect(client.get).not.toHaveBeenCalled();
    expect(client.post).not.toHaveBeenCalled();
  });

  it("invalid input: missing or non-http source_url fails validation", () => {
    const h = harness(fakeClient());
    const { source_url: _omit, ...noUrl } = INPUT;
    expect(() => h.parse(noUrl)).toThrow();
    expect(() => h.parse({ ...INPUT, source_url: "not a url" })).toThrow();
    expect(() => h.parse({ ...INPUT, source_url: "ftp://x.de/1" })).toThrow();
  });

  it("invalid input: bad date, missing address part, unknown type", () => {
    const h = harness(fakeClient());
    expect(() => h.parse({ ...INPUT, price_cut_date: "14.12.2026" })).toThrow();
    expect(() => h.parse({ ...INPUT, price_cut_date: "2026-02-30" })).toThrow();
    expect(() => h.parse({ ...INPUT, city: "  " })).toThrow();
    expect(() => h.parse({ ...INPUT, property_type: "castle" })).toThrow();
  });

  it("stops before creating when the source-URL custom field does not exist", async () => {
    const client = fakeClient({ groups: { data: [] } });
    const res = await harness(client).call(INPUT);
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/No property custom field "source_url"/);
    expect(client.post).not.toHaveBeenCalled();
  });

  it("uses PROPSTACK_SOURCE_URL_FIELD and matches a field by its label", async () => {
    const groups = { data: [{ id: 1, name: "A", entity: "for_properties", custom_fields: [
      { id: 3, name: "cf_quelle_link", pretty_name: "Quelle URL", field_type: "Text", position: 1, unit: null, custom_options: [] },
    ] }] };
    const client = fakeClient({ groups });
    await harness(client, { PROPSTACK_SOURCE_URL_FIELD: "quelle_url" }).call(INPUT);
    const dupCall = client.get.mock.calls.find(([p]) => p === "/units")!;
    expect(dupCall[1]!.params).toHaveProperty("cf_quelle_link", URL_);
  });

  it("stops when no status is named Akquise, or several are", async () => {
    for (const statuses of [
      { data: [{ id: 1, name: "Verfügbar" }] },
      { data: [{ id: 1, name: "Akquise" }, { id: 2, name: "Akquise abgeschlossen" }] },
    ]) {
      const client = fakeClient({ statuses });
      const res = await harness(client).call(INPUT);
      expect(res.isError).toBe(true);
      expect(res.content[0]!.text).toMatch(/status_id/);
      expect(client.post).not.toHaveBeenCalled();
    }
  });

  it("accepts an explicit status_id only if it exists", async () => {
    const ok = fakeClient();
    await harness(ok).call({ ...INPUT, status_id: 274 });
    expect((ok.post.mock.calls[0]![1] as { body: { property: Record<string, unknown> } }).body.property)
      .toHaveProperty("property_status_id", 274);

    const bad = fakeClient();
    const res = await harness(bad).call({ ...INPUT, status_id: 9999 });
    expect(res.isError).toBe(true);
    expect(bad.post).not.toHaveBeenCalled();
  });

  it("warns when the URL did not stick to the new property", async () => {
    const client = fakeClient();
    client.get.mockImplementation(async (path: string) => {
      if (path === "/custom_field_groups") return FIELD_GROUPS;
      if (path === "/property_statuses") return STATUSES;
      if (path === "/units") return { data: [] };
      return { id: 900, title: "x", property_status: { id: 280 }, custom_fields: {} };
    });
    const out = payload(await harness(client).call(INPUT));
    expect(out["status"]).toBe("created");
    expect(String((out["warnings"] as string[])[0])).toMatch(/duplicate check will not recognise/);
  });
});
