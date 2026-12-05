import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PropstackError, type PropstackClient } from "../propstack-client.js";
import { textResult, errorResult, fmt } from "./helpers.js";
import { htmlToText } from "./emails.js";

// ── Email templates (Textbausteine) ──────────────────────────────────
//
// The V1 API sends emails with a snippet_id but documents no way to list
// snippets. The V2 API (beta) does: GET /v2/snippets and GET /v2/snippets/{id}
// (swagger: https://api.propstack.de/v2/swagger_doc). Same API key.

/** SnippetEntity from the V2 swagger. */
interface Snippet {
  id: number;
  name?: string | null;
  subject?: string | null;
  body?: string | null;
  broker_id?: number | null;
  snippet_category_id?: number | null;
  is_private?: boolean | null;
  message_category_id?: number | null;
  message_template_id?: number | null;
  broker_ids?: number[] | null;
  department_ids?: number[] | null;
}

const toolError = (text: string) => ({ ...textResult(text), isError: true as const });

const NO_V2_CLIENT =
  "Listing email templates needs the Propstack API V2, which is not configured on this server.";

/** Longest template body returned by get_email_template, in characters. */
const MAX_BODY_CHARS = 8000;

function rightsHint(err: unknown): ReturnType<typeof toolError> | null {
  if (err instanceof PropstackError && (err.status === 401 || err.status === 403)) {
    return toolError(
      `Propstack refused the request (${err.status}). Email templates are read through ` +
      "the API V2: the API key needs read access to Textbausteine under \"API V2\" " +
      "in Propstack's API key settings.",
    );
  }
  return null;
}

function formatListItem(s: Snippet): string {
  const lines: (string | null)[] = [
    `**${fmt(s.name, "Unnamed")}** (snippet_id: ${s.id})`,
    `Subject: ${fmt(s.subject, "none")}`,
    s.is_private ? `Private: yes (owner broker ${fmt(s.broker_id)})` : null,
    s.snippet_category_id ? `Category ID: ${s.snippet_category_id}` : null,
  ];
  return lines.filter(Boolean).join("\n");
}

export function registerEmailTemplateTools(
  server: McpServer,
  v2Client?: PropstackClient,
): void {
  // ── list_email_templates ────────────────────────────────────────

  server.tool(
    "list_email_templates",
    `List email templates (Propstack "Textbausteine").

Their IDs are the snippet_id that send_email needs. Use for_broker with the
sender's broker_id to get only the templates that broker may use (includes
their private ones).

Returns name, subject and ID; use get_email_template to read a template's
text. Read through the Propstack API V2: the API key needs read access to
Textbausteine under "API V2".`,
    {
      for_broker: z.number().int().positive().optional()
        .describe("Only templates available to this broker (sender's broker_id)"),
      page: z.number().int().positive().optional()
        .describe("Page number (default: 1)"),
      per: z.number().int().positive().max(100).optional()
        .describe("Templates per page (default: 25)"),
    },
    async (args) => {
      if (!v2Client) return toolError(NO_V2_CLIENT);
      try {
        const res = await v2Client.get<{ data?: Snippet[]; total?: number } | Snippet[]>(
          "/snippets",
          {
            params: {
              for_broker: args.for_broker,
              page: args.page,
              per: args.per ?? 25,
              with_total: true,
            },
          },
        );
        const list = Array.isArray(res) ? res : (res?.data ?? []);
        const total = Array.isArray(res) ? undefined : res?.total;
        const page = args.page ?? 1;

        if (list.length === 0) {
          return textResult(page > 1 ? `No more email templates (page ${page} is empty).` : "No email templates found.");
        }

        const head = total !== undefined
          ? `${list.length} of ${total} email templates (page ${page}):`
          : `${list.length} email templates (page ${page}):`;
        const more = total !== undefined && page * (args.per ?? 25) < total
          ? `\n\nMore templates follow: request page ${page + 1}.`
          : "";
        return textResult(`${head}\n\n${list.map(formatListItem).join("\n\n---\n\n")}${more}`);
      } catch (err) {
        return rightsHint(err) ?? errorResult("Email template", err);
      }
    },
  );

  // ── get_email_template ──────────────────────────────────────────

  server.tool(
    "get_email_template",
    `Read one email template (Propstack "Textbaustein") by its ID.

Shows name, subject and the text (HTML converted to plain text, cut off after
${MAX_BODY_CHARS} characters). Placeholders like {{ anrede }} are filled by
Propstack when the email is sent with send_email. Read through the Propstack
API V2.`,
    {
      id: z.number().int().positive()
        .describe("Template ID (snippet_id) from list_email_templates"),
    },
    async (args) => {
      if (!v2Client) return toolError(NO_V2_CLIENT);
      try {
        const s = await v2Client.get<Snippet>(`/snippets/${args.id}`);
        let body = typeof s.body === "string" && s.body.trim() !== "" ? htmlToText(s.body) : "(no text)";
        if (body.length > MAX_BODY_CHARS) {
          body = `${body.slice(0, MAX_BODY_CHARS)}\n[… truncated, ${body.length - MAX_BODY_CHARS} more characters]`;
        }
        const lines: (string | null)[] = [
          `**${fmt(s.name, "Unnamed")}** (snippet_id: ${s.id})`,
          `Subject: ${fmt(s.subject, "none")}`,
          s.is_private ? `Private: yes (owner broker ${fmt(s.broker_id)})` : null,
          s.broker_ids?.length ? `Available to brokers: ${s.broker_ids.join(", ")}` : null,
          s.department_ids?.length ? `Available to teams: ${s.department_ids.join(", ")}` : null,
          s.message_template_id ? `HTML layout (E-Mail-Vorlage) ID: ${s.message_template_id}` : null,
          `\n${body}`,
        ];
        return textResult(lines.filter(Boolean).join("\n"));
      } catch (err) {
        return rightsHint(err) ?? errorResult("Email template", err);
      }
    },
  );
}
