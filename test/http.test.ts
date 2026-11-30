import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertHttpAuthConfigured, loadConfig } from "../src/config.js";
import { createMcpHttpServer, isAuthorized } from "../src/http.js";
import { createServer } from "../src/server.js";
import { policyFromEnv } from "../src/tool-policy.js";

const TOKEN = "t".repeat(40);

describe("loadConfig", () => {
  it("defaults to stdio", () => {
    expect(loadConfig([], {}).transport).toBe("stdio");
  });

  it("reads flags before environment variables", () => {
    const c = loadConfig(["--http", "--port", "4000"], { PORT: "5000", MCP_AUTH_TOKEN: "a,b" });
    expect(c).toMatchObject({ transport: "http", port: 4000, host: "127.0.0.1", path: "/mcp", authTokens: ["a", "b"] });
  });

  it("refuses HTTP without a token, or with a short one", () => {
    expect(() => assertHttpAuthConfigured(loadConfig(["--http"], {}))).toThrow(/MCP_AUTH_TOKEN/);
    expect(() => assertHttpAuthConfigured(loadConfig(["--http"], { MCP_AUTH_TOKEN: "short" }))).toThrow(/too short/);
    expect(() => assertHttpAuthConfigured(loadConfig(["--http"], { MCP_ALLOW_NO_AUTH: "true" }))).not.toThrow();
    expect(() => assertHttpAuthConfigured(loadConfig(["--http"], { MCP_AUTH_TOKEN: TOKEN }))).not.toThrow();
  });
});

describe("isAuthorized", () => {
  it("checks the bearer token", () => {
    expect(isAuthorized(`Bearer ${TOKEN}`, [TOKEN])).toBe(true);
    expect(isAuthorized(`bearer ${TOKEN}`, ["other-token", TOKEN])).toBe(true);
    expect(isAuthorized("Bearer wrong", [TOKEN])).toBe(false);
    expect(isAuthorized(undefined, [TOKEN])).toBe(false);
    expect(isAuthorized(TOKEN, [TOKEN])).toBe(false);
  });
});

describe("HTTP endpoint", () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const config = loadConfig(["--http", "--port", "0"], { MCP_AUTH_TOKEN: TOKEN });
    server = createMcpHttpServer({
      config,
      version: "test",
      log: () => {},
      makeServer: () => createServer({ apiKey: "", policy: policyFromEnv({ PROPSTACK_READONLY: "true" }) }).server,
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const rpc = (body: unknown, token: string | null = TOKEN) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    });

  it("answers /health without a token", async () => {
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", version: "test" });
  });

  it("rejects requests without a valid token", async () => {
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, null)).status).toBe(401);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "nope")).status).toBe(401);
  });

  it("rejects GET on the endpoint and unknown paths", async () => {
    const get = await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(get.status).toBe(405);
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });

  it("returns 400 for invalid JSON", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
      body: "{not json",
    });
    expect(res.status).toBe(400);
  });

  it("initializes and lists only the policy's tools, with annotations", async () => {
    const init = await rpc({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    expect(init.status).toBe(200);
    const initBody = (await init.json()) as { result: { serverInfo: { name: string } } };
    expect(initBody.result.serverInfo.name).toBe("propstack-mcp-server");

    const list = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const body = (await list.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } };
    const names = body.result.tools.map((t) => t.name);
    expect(names).toContain("search_contacts");
    expect(names).not.toContain("create_contact");
    expect(body.result.tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
  });
});
