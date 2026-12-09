import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PropstackClient } from "../propstack-client.js";
import type { PropstackActivity, PropstackEvent, PropstackPaginatedResponse, PropstackProperty } from "../types/propstack.js";
import { textResult, errorResult, fmt } from "./helpers.js";
import { unitLabel } from "./tasks.js";

// ── Response formatting ──────────────────────────────────────────────

/** Resolve activity type — Propstack API uses conversation_type (event, reminder, note, message, etc). */
function getActivityType(a: PropstackActivity): string {
  const t = fmt(a.conversation_type ?? a.type, "");
  if (t && t !== "none") return t;
  const rec = a as unknown as Record<string, unknown>;
  const uid = String(rec.unique_id ?? "");
  if (uid.startsWith("event-")) return "event";
  if (uid.startsWith("reminder-")) return "reminder";
  return "—";
}

function formatActivity(a: PropstackActivity): string {
  const lines: (string | null)[] = [
    `**${fmt(a.title, "Untitled")}** (ID: ${a.id})`,
    `Type: ${getActivityType(a)}`,
    fmt(a.body, "") ? `Body: ${fmt(a.body)}` : null,
    a.broker ? `Broker: ${fmt(a.broker.name)}` : (a.broker_id ? `Broker ID: ${a.broker_id}` : null),
  ];

  if (a.client) {
    const name = fmt(a.client.name) !== "none" ? fmt(a.client.name) : [fmt(a.client.first_name, ""), fmt(a.client.last_name, "")].filter(Boolean).join(" ") || "Unnamed";
    lines.push(`Contact: ${name} (ID: ${a.client.id})`);
  } else if (a.client_id) {
    lines.push(`Contact ID: ${a.client_id}`);
  }

  if (a.property) {
    lines.push(propertyLine(a.property));
  } else if (a.property_id) {
    lines.push(`Property ID: ${a.property_id}`);
  }

  if (a.project_id) lines.push(`Project ID: ${a.project_id}`);
  lines.push(`Date: ${fmt(a.created_at)}`);

  return lines.filter(Boolean).join("\n");
}

/** "Property: <title or address> (ID: n)", or just the ID when Propstack sent neither. */
function propertyLine(p: Partial<PropstackProperty> & { id: number }): string {
  const label = unitLabel({ ...p, title: fmt(p.title, "") || undefined } as Partial<PropstackProperty>);
  return label === "Untitled" ? `Property ID: ${p.id}` : `Property: ${label} (ID: ${p.id})`;
}

/**
 * Events come back with the linked property but without its title. Fill the
 * titles in with one property search by ID. Best effort: on failure the
 * events are returned as they were.
 */
export async function withEventPropertyTitles(client: PropstackClient, events: PropstackEvent[]): Promise<PropstackEvent[]> {
  const missing = [...new Set(
    events.filter((e) => e.property && !fmt(e.property.title, "")).map((e) => e.property!.id),
  )];
  if (missing.length === 0) return events;
  try {
    const res = await client.get<PropstackPaginatedResponse<PropstackProperty> | PropstackProperty[]>("/units", {
      params: { property_ids: missing, per_page: missing.length, with_meta: 1 },
    });
    const list = Array.isArray(res) ? res : (res?.data ?? []);
    const byId = new Map(list.map((p) => [p.id, p]));
    return events.map((e) => {
      const found = e.property ? byId.get(e.property.id) : undefined;
      return found && e.property && !fmt(e.property.title, "")
        ? { ...e, property: { ...e.property, ...found } }
        : e;
    });
  } catch {
    return events;
  }
}

function formatEvent(e: PropstackEvent): string {
  const lines: (string | null)[] = [
    `**${fmt(e.title, "Untitled")}** (ID: ${e.id})`,
    `Starts: ${fmt(e.starts_at)}`,
    `Ends: ${fmt(e.ends_at)}`,
    `State: ${fmt(e.state)}`,
    fmt(e.location, "") ? `Location: ${fmt(e.location)}` : null,
    e.all_day ? `All day: yes` : null,
    e.private ? `Private: yes` : null,
    e.recurring ? `Recurring: yes (${fmt(e.rrule)})` : null,
    e.broker_id ? `Broker ID: ${e.broker_id}` : null,
  ];

  if (e.client) {
    const name = fmt(e.client.name) !== "none" ? fmt(e.client.name) : [fmt(e.client.first_name, ""), fmt(e.client.last_name, "")].filter(Boolean).join(" ") || "Unnamed";
    lines.push(`Contact: ${name} (ID: ${e.client.id})`);
  }

  if (e.property) {
    lines.push(propertyLine(e.property));
  }

  if (fmt(e.body, "")) lines.push(`Notes: ${fmt(e.body)}`);

  return lines.filter(Boolean).join("\n");
}

// ── Tool registration ────────────────────────────────────────────────

export function registerActivityTools(server: McpServer, client: PropstackClient): void {
  // ── search_activities ───────────────────────────────────────────

  server.tool(
    "search_activities",
    `Search the activity feed/timeline in Propstack.

Activities are the read-only feed of everything that happened: emails
sent, notes logged, tasks created, events scheduled, cancellations,
GDPR policy changes, etc.

Use this tool to:
- View the full interaction history for a contact (client_id)
- See all activity on a property (property_id)
- Track what a broker has been doing (broker_id)
- Filter by activity type to find specific interactions
- Answer "what happened with this contact/property this week?"

Activity types:
- message: Emails sent/received
- note: Call notes, comments
- reminder: To-do items (Aufgaben)
- event: Appointments (Termine)
- policy: GDPR consent changes
- cancelation: Deal cancellations (Absagen)
- decision: Deal decisions
- sms: SMS messages
- letter: Letters (Briefe)

Use list_activity_types to see all valid types for this account.`,
    {
      type: z.enum(["message", "note", "reminder", "event", "policy", "cancelation", "decision", "sms", "letter"]).optional()
        .describe("Filter by activity type"),
      broker_id: z.number().optional()
        .describe("Filter by broker ID"),
      client_id: z.number().optional()
        .describe("Filter by contact ID — show all activity for this contact"),
      property_id: z.number().optional()
        .describe("Filter by property ID — show all activity for this property"),
      project_id: z.number().optional()
        .describe("Filter by project ID"),
      sort_by: z.string().optional()
        .describe("Field to sort by"),
      order: z.enum(["asc", "desc"]).optional()
        .describe("Sort order (default: desc)"),
      page: z.number().optional()
        .describe("Page number (default: 1)"),
      per: z.number().optional()
        .describe("Results per page (default: 20)"),
    },
    async (args) => {
      try {
        // Propstack filters the feed by `item_type`; a `type` parameter is
        // ignored and returned every kind of activity.
        const { type, ...rest } = args;
        const params: Record<string, string | number | boolean | undefined> = { ...rest };
        if (type) params["item_type"] = type;

        const res = await client.get<PropstackPaginatedResponse<PropstackActivity>>(
          "/activities",
          { params },
        );

        // Safety net: drop entries that clearly have another type.
        const data = (res.data ?? []).filter((a) => {
          if (!type) return true;
          const t = getActivityType(a);
          return t === "—" || t === type;
        });

        if (data.length === 0) {
          return textResult("No activities found matching your criteria.");
        }

        const header = res.meta?.total_count !== undefined && data.length === res.data.length
          ? `Found ${res.meta.total_count} activities (showing ${data.length}):\n\n`
          : `Found ${data.length} activities:\n\n`;

        const formatted = data.map(formatActivity).join("\n\n---\n\n");
        return textResult(header + formatted);
      } catch (err) {
        return errorResult("Activity", err);
      }
    },
  );

  // ── list_events ─────────────────────────────────────────────────

  server.tool(
    "list_events",
    `List calendar events (Termine) in Propstack.

Events are appointments like property viewings, client meetings,
notary appointments, etc.

Use this tool to:
- See what's scheduled this week (starts_at_after/starts_at_before)
- List upcoming viewings for a broker (broker=ID)
- Find cancelled appointments (state="cancelled")
- Check recurring events
- Filter by contact (client=ID) or property (property=ID)
- Answer "what viewings are scheduled this week?"

Event states:
- neutral: Scheduled, not yet happened
- took_place: Completed
- cancelled: Was cancelled`,
    {
      recurring: z.boolean().optional()
        .describe("Filter for recurring events only"),
      state: z.enum(["neutral", "took_place", "cancelled"]).optional()
        .describe("Event state: neutral (scheduled), took_place, cancelled"),
      tag: z.number().optional()
        .describe("Filter by tag/group ID (Merkmal)"),
      broker: z.number().optional()
        .describe("Filter by broker ID"),
      client: z.number().optional()
        .describe("Filter by contact ID"),
      property: z.number().optional()
        .describe("Filter by property ID"),
      project: z.number().optional()
        .describe("Filter by project ID"),
      note_type: z.number().optional()
        .describe("Filter by event category/type ID"),
      starts_at_after: z.string().optional()
        .describe("Events starting after this date/time (ISO 8601, e.g. '2025-01-01')"),
      starts_at_before: z.string().optional()
        .describe("Events starting before this date/time (ISO 8601, e.g. '2025-12-31')"),
      ends_at_after: z.string().optional()
        .describe("Events ending after this date/time (ISO 8601)"),
      ends_at_before: z.string().optional()
        .describe("Events ending before this date/time (ISO 8601)"),
      page: z.number().optional()
        .describe("Page number (default: 1)"),
      per_page: z.number().optional()
        .describe("Results per page (default: 25)"),
    },
    async (args) => {
      try {
        const raw = await client.get<{ events: PropstackEvent[]; meta?: { total_count: number } }>(
          "/events",
          { params: args as Record<string, string | number | boolean | undefined> },
        );
        const events = await withEventPropertyTitles(client, raw.events ?? []);

        if (events.length === 0) {
          return textResult("No events found matching your criteria.");
        }

        const header = raw.meta?.total_count !== undefined
          ? `Found ${raw.meta.total_count} events (showing ${events.length}):\n\n`
          : `Found ${events.length} events:\n\n`;

        const formatted = events.map(formatEvent).join("\n\n---\n\n");
        return textResult(header + formatted);
      } catch (err) {
        return errorResult("Event", err);
      }
    },
  );
}
