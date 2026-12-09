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

/** "Name (ID: n), Name (ID: n)" from the list endpoint's parallel arrays. */
function linkedLine(label: string, ids?: number[] | null, names?: string[] | null): string | null {
  const idList = ids ?? [];
  const nameList = (names ?? []).map((n) => fmt(n, "")).filter(Boolean);
  if (idList.length === 0 && nameList.length === 0) return null;
  if (nameList.length === idList.length) {
    return `${label}: ${idList.map((id, i) => `${nameList[i]} (ID: ${id})`).join(", ")}`;
  }
  if (nameList.length > 0) return `${label}: ${nameList.join(", ")}`;
  return `${label} ID: ${idList.join(", ")}`;
}

/** Hours between UTC and German time at the given UTC hour of that day (1 in winter, 2 in summer). */
function germanOffsetHours(date: string, utcHour: number): number {
  const at = new Date(`${date}T${String(utcHour).padStart(2, "0")}:00:00Z`);
  const hour = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", hour: "2-digit", hourCycle: "h23" })
    .formatToParts(at).find((part) => part.type === "hour")?.value;
  return (Number(hour) - utcHour + 24) % 24;
}

/**
 * Propstack wants "2026-11-01T00:00:00+01:00". A plain date is read as German
 * time: start of the day for a "from" value, end of the day for a "to" value.
 * A full timestamp is passed on as it is. Returns null for anything else.
 */
export function toPropstackTime(value: string, endOfDay: boolean): string | null {
  const v = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) {
    if (Number.isNaN(new Date(`${v}T12:00:00Z`).getTime())) return null;
    // Sampled near the start or the end of the day, so the two days the clocks change come out right.
    const offset = germanOffsetHours(v, endOfDay ? 21 : 0);
    return `${v}T${endOfDay ? "23:59:59" : "00:00:00"}+0${offset}:00`;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) {
    return Number.isNaN(new Date(v).getTime()) ? null : v;
  }
  return null;
}

const DATE_FILTERS = [
  ["starts_at_from", false],
  ["starts_at_to", true],
  ["original_created_at_from", false],
  ["original_created_at_to", true],
] as const;

/** Propstack answers with an error when a list is paged past this many entries. */
const PAGING_LIMIT = 10_000;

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
  } else {
    lines.push(linkedLine("Contact", a.client_ids, a.client_names));
  }

  if (a.property) {
    lines.push(propertyLine(a.property));
  } else if (a.property_id) {
    lines.push(`Property ID: ${a.property_id}`);
  } else {
    lines.push(linkedLine("Property", a.property_ids, a.property_names));
  }

  if (a.project_id) lines.push(`Project ID: ${a.project_id}`);
  else lines.push(linkedLine("Project", a.project_ids, a.project_names));
  if (a.creator_id && a.creator_id !== a.broker_id) lines.push(`Created by user ID: ${a.creator_id}`);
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

Use list_activity_types to see all valid types for this account.

Counting and periods:
- To answer "how many", set count_only: true. The reply is the number of
  matching activities and no entries, so one count is one call. Count per
  month, type or user by calling once per combination.
- starts_at_from / starts_at_to: activities whose own date is in the period
  (start of an appointment, due date of a task).
- original_created_at_from / original_created_at_to: activities that were
  entered in the period, whatever date they carry.
- A plain date (2026-11-01) is read as German time, a "to" date to the end
  of that day.
- An email can appear once per user mailbox, so an email to several users
  can count more than once.
- Propstack cannot group. "Top properties by activity" needs one count per
  property_id, or a script against the API for a whole account.`,
    {
      type: z.enum(["message", "note", "reminder", "event", "policy", "cancelation", "decision", "sms", "letter"]).optional()
        .describe("Filter by activity type"),
      broker_id: z.number().optional()
        .describe("Filter by the user the activity belongs to or is assigned to"),
      creator_id: z.number().optional()
        .describe("Filter by the user who created the activity"),
      starts_at_from: z.string().optional()
        .describe("Own date of the activity from: '2026-11-01' or '2026-11-01T00:00:00+01:00'"),
      starts_at_to: z.string().optional()
        .describe("Own date of the activity to: '2026-11-30' (end of day) or a full timestamp"),
      original_created_at_from: z.string().optional()
        .describe("Entered in Propstack from: '2026-11-01' or a full timestamp"),
      original_created_at_to: z.string().optional()
        .describe("Entered in Propstack to: '2026-11-30' (end of day) or a full timestamp"),
      count_only: z.boolean().optional()
        .describe("Return only the number of matching activities, no entries"),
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
        const { type, count_only, ...rest } = args;
        const params: Record<string, string | number | boolean | undefined> = { ...rest };
        if (type) params["item_type"] = type;

        const period: string[] = [];
        for (const [name, endOfDay] of DATE_FILTERS) {
          const given = args[name];
          if (given === undefined) continue;
          const time = toPropstackTime(given, endOfDay);
          if (!time) {
            return { ...textResult(`${name}: "${given}" is not a date. Use 2026-11-01 or 2026-11-01T00:00:00+01:00.`), isError: true as const };
          }
          params[name] = time;
          period.push(`${name} ${time}`);
        }

        if (count_only) {
          params["per"] = 1;
          delete params["page"];
          const counted = await client.get<PropstackPaginatedResponse<PropstackActivity>>("/activities", { params });
          const total = counted.meta?.total_count;
          if (total === undefined) {
            return { ...textResult("Propstack returned no total for this query, so there is no count."), isError: true as const };
          }
          const filters = [
            type ? `type ${type}` : null,
            ...period,
            ...(["broker_id", "creator_id", "client_id", "property_id", "project_id"] as const)
              .map((key) => (args[key] !== undefined ? `${key} ${args[key]}` : null)),
          ].filter(Boolean);
          return textResult(
            `${total} activities match` + (filters.length ? ` (${filters.join(", ")}).` : " (no filter: the whole account).") +
            (type === "message" || !type ? "\nAn email can appear once per user mailbox, so an email to several users can count more than once." : ""),
          );
        }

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
        const total = res.meta?.total_count ?? 0;
        const tail = total > PAGING_LIMIT
          ? `\n\nPropstack only pages through the first ${PAGING_LIMIT.toLocaleString("en-US")} of these. Narrow the search with the date filters, or use count_only for totals.`
          : "";
        return textResult(header + formatted + tail);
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
