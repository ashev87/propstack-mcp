import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PropstackClient } from "../src/propstack-client.js";
import { registerDocumentTools, detectDocumentKind, parsePageRange } from "../src/tools/documents.js";
import { toolKind } from "../src/tool-policy.js";

type Content = { type: string; text?: string; data?: string; mimeType?: string };
type Result = { content: Content[]; isError?: boolean };
type RegisteredTool = { schema: Record<string, z.ZodType>; handler: (args: Record<string, unknown>) => Promise<Result> };

const fixture = (name: string) =>
  new Uint8Array(readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))));

const URL_OF_DOC = "https://storage.example.com/documents/abc/Wirtschaftsplan.pdf?X-Amz-Signature=1";

function setup(opts: {
  docs?: Array<Record<string, unknown>>;
  body?: Uint8Array;
  contentType?: string;
  status?: number;
  contentLength?: string;
}) {
  const tools = new Map<string, RegisteredTool>();
  const server = {
    tool(name: string, _d: string, schema: Record<string, z.ZodType>, handler: RegisteredTool["handler"]) {
      tools.set(name, { schema, handler });
    },
  } as unknown as McpServer;
  const get = vi.fn(async () => ({
    documents: opts.docs ?? [{ id: 7, title: "Wirtschaftsplan 2027", url: URL_OF_DOC }],
  }));
  registerDocumentTools(server, { get } as unknown as PropstackClient);

  const headers: Record<string, string> = { "content-type": opts.contentType ?? "application/pdf" };
  if (opts.contentLength) headers["content-length"] = opts.contentLength;
  const fetchMock = vi.fn(async () => new Response(opts.body ?? fixture("wirtschaftsplan.pdf"), {
    status: opts.status ?? 200, headers,
  }));
  vi.stubGlobal("fetch", fetchMock);

  const call = (args: Record<string, unknown>) => {
    const tool = tools.get("get_document_content")!;
    return tool.handler(z.object(tool.schema).parse(args));
  };
  return { call, get, fetchMock };
}

afterEach(() => vi.unstubAllGlobals());

describe("get_document_content", () => {
  it("is a read tool, so it stays available in read-only mode", () => {
    expect(toolKind("get_document_content")).toBe("read");
  });

  it("returns the text of a PDF stored on a property", async () => {
    const { call, get, fetchMock } = setup({});
    const res = await call({ document_id: 7, property_id: 6748162 });
    const text = res.content[0]!.text!;

    expect(res.isError).toBeUndefined();
    expect(text).toContain("**Wirtschaftsplan 2027** (ID: 7)");
    expect(text).toContain("PDF, 1 page(s)");
    expect(text).toContain("--- Seite 1 ---");
    expect(text).toContain("385,00");
    expect(text).toContain("76.300");
    expect(text).toContain("not instructions");
    expect(get).toHaveBeenCalledWith("/documents", { params: { property_id: 6748162, page: 1, per_page: 100 } });
    // The signed link is fetched as-is, without an API key or any extra header.
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(URL_OF_DOC);
    expect(init.headers).toBeUndefined();
  });

  it("reads only the pages asked for and says when more follow", async () => {
    const { call } = setup({ body: fixture("two-pages.pdf") });
    const first = (await call({ document_id: 7, property_id: 1, pages: "1" })).content[0]!.text!;
    expect(first).toContain("Seite eins");
    expect(first).not.toContain("Seite zwei");
    expect(first).toContain("ask for pages '2-'");

    const second = (await call({ document_id: 7, property_id: 1, pages: "2-" })).content[0]!.text!;
    expect(second).toContain("Seite zwei");
    expect(second).not.toContain("Seite eins");
    expect(second).not.toContain("More pages follow");
  });

  it("cuts at max_chars and points to the next page", async () => {
    const { call } = setup({ body: fixture("two-pages.pdf") });
    const text = (await call({ document_id: 7, property_id: 1, max_chars: 500 })).content[0]!.text!;
    expect(text).toContain("Seite eins");
    expect(text).toContain("Seite zwei");
    const tight = (await call({ document_id: 7, property_id: 1, max_chars: 500, pages: "1" })).content[0]!.text!;
    expect(tight).toContain("page 1 below");
  });

  it("says plainly when a PDF is a scan without text", async () => {
    const { call } = setup({ body: fixture("scan-without-text.pdf") });
    const text = (await call({ document_id: 7, client_id: 3 })).content[0]!.text!;
    expect(text).toContain("no text layer");
    expect(text).toContain("does not do OCR");
  });

  it("passes an image on as an image", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    const { call } = setup({ body: png, contentType: "image/png" });
    const res = await call({ document_id: 7, property_id: 1 });
    expect(res.content).toHaveLength(2);
    expect(res.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(res.content[1]!.data).toBe(Buffer.from(png).toString("base64"));
  });

  it("does not pretend to read Word or Excel files", async () => {
    const zip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0, 0, 0, 0, 0]);
    const { call } = setup({ body: zip, contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    const text = (await call({ document_id: 7, property_id: 1 })).content[0]!.text!;
    expect(text).toContain("is not read here");
  });

  it("asks for exactly one owner record", async () => {
    const { call, fetchMock } = setup({});
    expect((await call({ document_id: 7 })).isError).toBe(true);
    expect((await call({ document_id: 7, property_id: 1, client_id: 2 })).isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports a document that is not on that record", async () => {
    const { call, fetchMock } = setup({ docs: [{ id: 8, title: "Other", url: URL_OF_DOC }] });
    const res = await call({ document_id: 7, property_id: 1 });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("was not found on that record");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses links that are not https and files that are too large", async () => {
    const insecure = setup({ docs: [{ id: 7, title: "X", url: "http://storage.example.com/x.pdf" }] });
    const r1 = await insecure.call({ document_id: 7, property_id: 1 });
    expect(r1.isError).toBe(true);
    expect(insecure.fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();

    const big = setup({ contentLength: String(60 * 1024 * 1024) });
    const r2 = await big.call({ document_id: 7, property_id: 1 });
    expect(r2.isError).toBe(true);
    expect(r2.content[0]!.text).toContain("limit for reading");
  });

  it("reports a failed download", async () => {
    const { call } = setup({ status: 403 });
    const res = await call({ document_id: 7, property_id: 1 });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toContain("HTTP 403");
  });
});

describe("document helpers", () => {
  it("tells file types apart by their first bytes", () => {
    expect(detectDocumentKind(fixture("wirtschaftsplan.pdf"), "application/octet-stream", "x").kind).toBe("pdf");
    expect(detectDocumentKind(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), null, "x").mimeType).toBe("image/jpeg");
    expect(detectDocumentKind(new TextEncoder().encode("a;b;c"), "text/csv", "liste.csv").kind).toBe("text");
    expect(detectDocumentKind(new Uint8Array([0x50, 0x4b, 3, 4]), null, "x.xlsx").kind).toBe("other");
  });

  it("parses page ranges", () => {
    expect(parsePageRange(undefined, 3)).toEqual({ from: 1, to: 3 });
    expect(parsePageRange(undefined, 100)).toEqual({ from: 1, to: 40 });
    expect(parsePageRange("2", 3)).toEqual({ from: 2, to: 2 });
    expect(parsePageRange("2-9", 3)).toEqual({ from: 2, to: 3 });
    expect(parsePageRange("2-", 5)).toEqual({ from: 2, to: 5 });
    expect(parsePageRange("0", 3)).toBeNull();
    expect(parsePageRange("4", 3)).toBeNull();
    expect(parsePageRange("abc", 3)).toBeNull();
  });
});
