import { createHash, timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Config } from "./config.js";

/**
 * Streamable HTTP endpoint for remote MCP clients (claude.ai custom
 * connectors, ChatGPT, n8n's MCP client, ...).
 *
 * Stateless: every POST gets a fresh server and transport, so any number of
 * replicas can sit behind a load balancer and a restart drops nothing.
 */

export interface HttpOptions {
  config: Config;
  /** Builds the MCP server for one request. */
  makeServer: () => McpServer;
  version: string;
  log?: (line: string) => void;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time check of an `Authorization: Bearer <token>` header against the configured tokens. */
export function isAuthorized(header: string | undefined, tokens: string[]): boolean {
  if (tokens.length === 0) return true;
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match?.[1]) return false;
  const given = digest(match[1].trim());
  // Compare against every token so the time taken does not reveal which one matched.
  let ok = false;
  for (const token of tokens) {
    if (timingSafeEqual(given, digest(token))) ok = true;
  }
  return ok;
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BodyTooLarge());
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function rpcError(res: ServerResponse, status: number, code: number, message: string, headers: Record<string, string> = {}): void {
  sendJson(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, headers);
}

/** For the access log: the JSON-RPC method, and the tool name for tools/call. Never arguments. */
function describeRpc(body: unknown): string {
  const one = (m: unknown): string => {
    if (!m || typeof m !== "object") return "?";
    const msg = m as { method?: unknown; params?: { name?: unknown } };
    const method = typeof msg.method === "string" ? msg.method : "?";
    return method === "tools/call" && typeof msg.params?.name === "string" ? `${method}:${msg.params.name}` : method;
  };
  return Array.isArray(body) ? body.map(one).join(",") : one(body);
}

export function createMcpHttpServer({ config, makeServer, version, log = (l) => console.error(l) }: HttpOptions): Server {
  return createHttpServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? "/", "http://localhost");
    let rpc = "-";
    res.on("finish", () => {
      log(`${req.method} ${url.pathname} ${res.statusCode} ${Date.now() - started}ms ${rpc}`);
    });

    try {
      if (url.pathname === "/health" && req.method === "GET") {
        sendJson(res, 200, { status: "ok", version });
        return;
      }

      if (url.pathname !== config.path) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      if (!isAuthorized(req.headers.authorization, config.authTokens)) {
        rpcError(res, 401, -32001, "Unauthorized", { "www-authenticate": 'Bearer realm="propstack-mcp"' });
        return;
      }

      // Stateless server: no SSE stream to resume (GET) and no session to end (DELETE).
      if (req.method !== "POST") {
        rpcError(res, 405, -32000, "Method not allowed", { allow: "POST" });
        return;
      }

      let body: unknown;
      try {
        const raw = await readBody(req, config.maxBodyBytes);
        body = JSON.parse(raw);
      } catch (err) {
        if (err instanceof BodyTooLarge) rpcError(res, 413, -32600, "Request too large");
        else rpcError(res, 400, -32700, "Parse error");
        return;
      }
      rpc = describeRpc(body);

      const server = makeServer();
      // No sessionIdGenerator: stateless mode.
      const transport = new StreamableHTTPServerTransport(
        config.allowedHosts.length
          ? { enableJsonResponse: true, enableDnsRebindingProtection: true, allowedHosts: config.allowedHosts }
          : { enableJsonResponse: true },
      );
      res.on("close", () => {
        void transport.close();
        void server.close();
      });
      // The SDK's own types disagree under exactOptionalPropertyTypes; the object is a Transport.
      await server.connect(transport as unknown as Transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      log(`Error handling ${req.method} ${url.pathname}: ${err instanceof Error ? err.message : String(err)}`);
      rpcError(res, 500, -32603, "Internal server error");
    }
  });
}
