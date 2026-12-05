import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PropstackError, type PropstackClient } from "../src/propstack-client.js";
import { registerEmailTemplateTools } from "../src/tools/email-templates.js";
import { toolKind } from "../src/tool-policy.js";

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function harness(v2?: Record<string, unknown>) {
  const tools = new Map<string, { schema: Record<string, z.ZodType>; handler: Handler }>();
  const server = {
    tool(name: string, _d: string, schema: Record<string, z.ZodType>, handler: Handler) {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  registerEmailTemplateTools(server, v2 as unknown as PropstackClient | undefined);
  return (name: string, args: Record<string, unknown>) => {
    const t = tools.get(name)!;
    return t.handler(z.object(t.schema).parse(args));
  };
}

describe("list_email_templates", () => {
  it("reads GET /snippets on the V2 client with for_broker and shows snippet IDs", async () => {
    const get = vi.fn().mockResolvedValue({
      data: [{ id: 501, name: "Exposéversand", subject: "Ihr Exposé" }, { id: 502, name: "Privat", is_private: true, broker_id: 7 }],
      total: 2,
    });
    const res = await harness({ get })("list_email_templates", { for_broker: 7 });
    expect(get).toHaveBeenCalledWith("/snippets", { params: { for_broker: 7, page: undefined, per: 25, with_total: true } });
    const text = res.content[0].text;
    expect(text).toContain("snippet_id: 501");
    expect(text).toContain("Ihr Exposé");
    expect(text).toContain("Private: yes (owner broker 7)");
  });

  it("accepts a plain array reply", async () => {
    const get = vi.fn().mockResolvedValue([{ id: 9, name: "A" }]);
    const res = await harness({ get })("list_email_templates", {});
    expect(res.content[0].text).toContain("snippet_id: 9");
  });

  it("explains missing V2 rights", async () => {
    const get = vi.fn().mockRejectedValue(new PropstackError(403, "Forbidden", "", "/snippets"));
    const res = await harness({ get })("list_email_templates", {});
    expect(res.isError).toBe(true);
    expect(res.content[0].text).toContain("API V2");
  });

  it("fails cleanly without a V2 client", async () => {
    const res = await harness()("list_email_templates", {});
    expect(res.isError).toBe(true);
  });

  it("are read tools", () => {
    expect(toolKind("list_email_templates")).toBe("read");
    expect(toolKind("get_email_template")).toBe("read");
  });
});

describe("get_email_template", () => {
  it("reads GET /snippets/:id and converts the body to text", async () => {
    const get = vi.fn().mockResolvedValue({ id: 501, name: "Exposé", subject: "Hallo", body: "<p>{{ anrede }}</p><p>Text &amp; mehr</p>" });
    const res = await harness({ get })("get_email_template", { id: 501 });
    expect(get).toHaveBeenCalledWith("/snippets/501");
    const text = res.content[0].text;
    expect(text).toContain("{{ anrede }}");
    expect(text).toContain("Text & mehr");
  });
});
