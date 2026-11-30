/**
 * Runtime configuration from command-line flags and environment variables.
 * Flags win over environment variables.
 *
 *   --http / MCP_TRANSPORT=http     serve Streamable HTTP instead of stdio
 *   --port / PORT                   HTTP port (default 3000)
 *   --host / HOST                   bind address (default 127.0.0.1)
 *   MCP_PATH                        endpoint path (default /mcp)
 *   MCP_AUTH_TOKEN                  bearer token(s), comma-separated for rotation
 *   MCP_ALLOW_NO_AUTH=true          run HTTP without a token (only behind your own auth)
 *   MCP_ALLOWED_HOSTS               Host header allowlist, comma-separated (DNS-rebinding protection)
 *   MCP_MAX_BODY_MB                 max request size in MB (default 25, for image/document uploads)
 */

export type Transport = "stdio" | "http";

export interface Config {
  transport: Transport;
  port: number;
  host: string;
  path: string;
  authTokens: string[];
  allowNoAuth: boolean;
  allowedHosts: string[];
  maxBodyBytes: number;
}

function flagValue(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i !== -1) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function truthy(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

export function loadConfig(argv: string[], env: NodeJS.ProcessEnv): Config {
  const transport: Transport =
    argv.includes("--http") || (env["MCP_TRANSPORT"] ?? "").toLowerCase() === "http" ? "http" : "stdio";

  const portRaw = flagValue(argv, "--port") ?? env["PORT"] ?? "3000";
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${portRaw}`);
  }

  let path = env["MCP_PATH"] ?? "/mcp";
  if (!path.startsWith("/")) path = `/${path}`;

  const maxMb = Number(env["MCP_MAX_BODY_MB"] ?? "25");
  if (!Number.isFinite(maxMb) || maxMb <= 0) throw new Error(`Invalid MCP_MAX_BODY_MB: ${env["MCP_MAX_BODY_MB"]}`);

  return {
    transport,
    port,
    host: flagValue(argv, "--host") ?? env["HOST"] ?? "127.0.0.1",
    path,
    authTokens: list(env["MCP_AUTH_TOKEN"]),
    allowNoAuth: truthy(env["MCP_ALLOW_NO_AUTH"]),
    allowedHosts: list(env["MCP_ALLOWED_HOSTS"]),
    maxBodyBytes: Math.round(maxMb * 1024 * 1024),
  };
}

/** Refuse to serve an unauthenticated HTTP endpoint unless that was asked for. */
export function assertHttpAuthConfigured(config: Config): void {
  if (config.transport !== "http") return;
  if (config.authTokens.length === 0 && !config.allowNoAuth) {
    throw new Error(
      "HTTP mode needs MCP_AUTH_TOKEN. Anyone who can reach the URL would otherwise get full access " +
        "to your Propstack CRM. Generate one with `openssl rand -hex 32`. If the server sits behind your " +
        "own authentication, set MCP_ALLOW_NO_AUTH=true instead.",
    );
  }
  const short = config.authTokens.find((t) => t.length < 24);
  if (short) {
    throw new Error("MCP_AUTH_TOKEN is too short: use at least 24 characters (e.g. `openssl rand -hex 32`).");
  }
}
