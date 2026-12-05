import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  PropstackClient, PropstackError, PropstackUncertainError,
} from "../src/propstack-client.js";
import { registerEmailTools, textToHtml } from "../src/tools/emails.js";
import { toolKind, isToolEnabled } from "../src/tool-policy.js";

type RegisteredTool = {
  description: string;
  schema: Record<string, z.ZodType>;
  handler: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

function emailHarness(c: Record<string, unknown>) {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool(name: string, description: string, schema: Record<string, z.ZodType>, handler: RegisteredTool["handler"]) {
      tools.set(name, { description, schema, handler });
    },
  } as unknown as McpServer;
  registerEmailTools(server, c as unknown as PropstackClient);
  const call = (name: string, args: Record<string, unknown>) => {
    const tool = tools.get(name)!;
    return tool.handler(z.object(tool.schema).parse(args));
  };
  const parse = (name: string, args: Record<string, unknown>) =>
    z.object(tools.get(name)!.schema).safeParse(args);
  return { tools, call, parse };
}

describe("create_email_draft", () => {
  it("posts to /messages/drafts, never /messages, without retrying on network errors", async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, id: 789 });
    const { call } = emailHarness({ post });
    const res = await call("create_email_draft", {
      broker_id: 12,
      to: ["prospect@example.org"],
      subject: "Viewing on Friday",
      body: "Hello,\nwould Friday suit you?\n\nBest",
      client_ids: [34],
      property_ids: [56],
    });

    expect(post).toHaveBeenCalledTimes(1);
    const [path, opts] = post.mock.calls[0];
    expect(path).toBe("/messages/drafts");
    expect(opts.retryOnNetworkError).toBe(false);
    expect(opts.body.message).toEqual({
      broker_id: 12,
      to: ["prospect@example.org"],
      subject: "Viewing on Friday",
      body: "<p>Hello,<br>would Friday suit you?</p><p>Best</p>",
      client_ids: [34],
      property_ids: [56],
    });
    expect(opts.body.message).not.toHaveProperty("snippet_id");
    expect(opts.body.message).not.toHaveProperty("is_draft");
    expect(res.isError).toBeUndefined();
    expect(res.content[0].text).toContain("Draft created (ID: 789)");
    expect(res.content[0].text).toContain("NOT sent");
  });

  it("requires broker_id and offers no snippet_id", () => {
    const { parse, tools } = emailHarness({});
    expect(parse("create_email_draft", { to: ["a@example.org"] }).success).toBe(false);
    expect(tools.get("create_email_draft")!.schema).not.toHaveProperty("snippet_id");
  });

  it("rejects invalid recipient addresses before calling the API", () => {
    const { parse } = emailHarness({});
    expect(parse("create_email_draft", { broker_id: 1, to: ["not-an-address"] }).success).toBe(false);
  });

  it("treats a reply without a draft ID as failure", async () => {
    const post = vi.fn().mockResolvedValue({ ok: true, id: null });
    const res = await emailHarness({ post }).call("create_email_draft", { broker_id: 12 });
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("did not create a draft");
  });

  it("says the outcome is unknown after a timeout instead of retrying", async () => {
    const post = vi.fn().mockRejectedValue(
      new PropstackUncertainError("/messages/drafts", new Error("timeout")),
    );
    const res = await emailHarness({ post }).call("create_email_draft", { broker_id: 12 });
    expect(post).toHaveBeenCalledTimes(1);
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("Drafts folder");
  });

  it("explains 404 as an unknown broker and 401 as the missing right", async () => {
    const notFound = vi.fn().mockRejectedValue(new PropstackError(404, "Not Found", "", "/messages/drafts"));
    const r404 = await emailHarness({ post: notFound }).call("create_email_draft", { broker_id: 99 });
    expect(r404.content[0].text).toContain("broker_id 99");

    const unauth = vi.fn().mockRejectedValue(new PropstackError(401, "Unauthorized", "", "/messages/drafts"));
    const r401 = await emailHarness({ post: unauth }).call("create_email_draft", { broker_id: 12 });
    expect(r401.content[0].text).toContain("Entwurf erstellen");
  });

  it("is a write tool and is not registered in read-only mode", () => {
    expect(toolKind("create_email_draft")).toBe("write");
    expect(isToolEnabled("create_email_draft", { readOnly: true, allow: null, deny: new Set() })).toBe(false);
  });
});

describe("send_email", () => {
  it("does not retry after a network error and points to drafts", async () => {
    const post = vi.fn().mockRejectedValue(new PropstackUncertainError("/messages", new Error("timeout")));
    const { call, tools } = emailHarness({ post });
    const res = await call("send_email", { broker_id: 1, to: ["a@example.org"], snippet_id: 2 });
    expect(post.mock.calls[0][1].retryOnNetworkError).toBe(false);
    expect(res.content[0].text).toContain("unknown whether the email was sent");
    expect(tools.get("send_email")!.description).toContain("create_email_draft");
  });
});

describe("textToHtml", () => {
  it("escapes HTML and builds paragraphs", () => {
    expect(textToHtml("a <b> & c\r\n\r\nnext")).toBe("<p>a &lt;b&gt; &amp; c</p><p>next</p>");
  });
});

describe("PropstackClient retryOnNetworkError", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("throws PropstackUncertainError after one failed attempt when retries are off", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("socket hang up"));
    vi.stubGlobal("fetch", fetchMock);
    const client = new PropstackClient("key");
    await expect(
      client.post("/messages/drafts", { body: {}, retryOnNetworkError: false }),
    ).rejects.toBeInstanceOf(PropstackUncertainError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("send_email Textbaustein and mailbox errors", () => {
  it("explains an invalid Textbaustein and a missing mailbox", async () => {
    const detail = '{"errors":["Es wurde ein fehlerhafter Textbaustein ausgewählt.","Der Benutzer hat kein angeschlossenes Postfach"]}';
    const post = vi.fn().mockRejectedValue(new PropstackError(400, "Bad Request", detail, "/messages"));
    const res = await emailHarness({ post }).call("send_email", { broker_id: 7, to: ["a@example.org"], snippet_id: 311379 });
    expect(res.isError).toBe(true);
    const text = res.content[0].text;
    expect(text).toContain("Nothing was sent");
    expect(text).toContain("snippet_id 311379 is not a valid Textbaustein");
    expect(text).toContain("Broker 7 has no connected mailbox");
  });

  it("rejects invalid or missing recipients before calling the API", () => {
    const { parse } = emailHarness({});
    expect(parse("send_email", { broker_id: 1, to: ["nope"], snippet_id: 2 }).success).toBe(false);
    expect(parse("send_email", { broker_id: 1, to: [], snippet_id: 2 }).success).toBe(false);
  });

  it("no longer tells callers to use activity types as snippet_id", async () => {
    const { registerLookupTools } = await import("../src/tools/lookups.js");
    const tools = new Map<string, string>();
    const server = { tool: (name: string, description: string) => { tools.set(name, description); } } as unknown as McpServer;
    registerLookupTools(server, {} as unknown as PropstackClient);
    const d = tools.get("list_activity_types")!;
    expect(d).not.toMatch(/→ snippet_id/);
    expect(d).toContain("NOT email templates");
  });
});
