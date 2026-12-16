import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PropstackUncertainError, type PropstackClient } from "../propstack-client.js";
import type {
  PropstackCustomFieldGroup,
  PropstackPaginatedResponse,
  PropstackProperty,
  PropstackPropertyStatus,
  PropstackTask,
} from "../types/propstack.js";
import { textResult, errorResult, formatError, fmtPrice, unwrapPropstackValue, applyCustomFilters, readBack } from "./helpers.js";
import { toPropertyWriteBody } from "./properties.js";

/**
 * create_acquisition_lead: a price-cut listing seen elsewhere (CASAFARI,
 * ImmoScout24, ...) becomes an acquisition lead in Propstack: property,
 * price-history note and an "Eigentümer kontaktieren" to-do, in one call.
 *
 * Duplicates are recognised by the listing's URL, stored in a property
 * custom field. Propstack filters custom fields with cf_<name>=<value>, and
 * exact=1 makes that an exact, case-sensitive match on the whole value of a
 * String/Text field, "z.B. für URLs" (docs.propstack.de/reference/objekte).
 * The API cannot create custom field definitions, so an admin creates the
 * field once in Propstack; its name defaults to `source_url` and can be
 * changed with PROPSTACK_SOURCE_URL_FIELD.
 */

export const DEFAULT_SOURCE_URL_FIELD = "source_url";

/** Words that mark a property status as the acquisition phase. */
const ACQUISITION_STATUS = /akquise|akquisition|acquisition/i;

// ── Pure helpers ─────────────────────────────────────────────────────

/**
 * The form a listing URL is stored and looked up in: trimmed, without
 * #fragment and without utm_* tracking parameters. Everything else stays as
 * it is, because the match in Propstack is exact and case-sensitive.
 */
export function normalizeSourceUrl(raw: string): string {
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return trimmed;
  }
  url.hash = "";
  for (const key of [...url.searchParams.keys()]) {
    if (/^utm_/i.test(key)) url.searchParams.delete(key);
  }
  return url.toString();
}

export function isHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export interface PriceCut {
  old_price: number;
  new_price: number;
  /** old − new, in EUR. */
  euro: number;
  /** Cut as a share of the old price, rounded to one decimal. */
  percent: number;
}

export function computePriceCut(oldPrice: number, newPrice: number): PriceCut {
  const euro = Math.round((oldPrice - newPrice) * 100) / 100;
  const percent = Math.round(((oldPrice - newPrice) / oldPrice) * 1000) / 10;
  return { old_price: oldPrice, new_price: newPrice, euro, percent };
}

/** 6.7 -> "6,7" */
export function fmtPercentDe(percent: number): string {
  return percent.toLocaleString("de-DE", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
}

/** "2026-12-14" -> "14.12.2026", without a detour through time zones. */
export function fmtDateDe(isoDate: string): string {
  const [y, m, d] = isoDate.slice(0, 10).split("-");
  return `${d}.${m}.${y}`;
}

export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function acquisitionTitle(address: { street: string; house_number: string; city: string }, cut: PriceCut): string {
  return `Akquise: ${address.street} ${address.house_number}, ${address.city} (−${fmtPercentDe(cut.percent)} %)`;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** The German price-history note (HTML; Propstack task bodies accept HTML). */
export function buildPriceNote(args: {
  cut: PriceCut;
  price_cut_date?: string | undefined;
  source_url: string;
  source_name?: string | undefined;
  note?: string | undefined;
}): { title: string; body: string } {
  const { cut } = args;
  const source = args.source_name?.trim() || "Quelle";
  const url = escapeHtml(args.source_url);
  const lines = [
    `<li>Alter Preis: ${fmtPrice(cut.old_price)}</li>`,
    `<li>Neuer Preis: ${fmtPrice(cut.new_price)}</li>`,
    `<li>Abschlag: ${fmtPrice(cut.euro)} (${fmtPercentDe(cut.percent)} %)</li>`,
    `<li>Datum der Preissenkung: ${args.price_cut_date ? fmtDateDe(args.price_cut_date) : "nicht angegeben"}</li>`,
    `<li>Quelle: ${escapeHtml(source)} – <a href="${url}">${url}</a></li>`,
  ];
  const parts = [`<p><strong>Preishistorie</strong></p>`, `<ul>${lines.join("")}</ul>`];
  if (args.note?.trim()) parts.push(`<p>Notiz: ${escapeHtml(args.note.trim())}</p>`);
  return {
    title: `Preissenkung: ${fmtPrice(cut.old_price)} → ${fmtPrice(cut.new_price)} (−${fmtPercentDe(cut.percent)} %)`,
    body: parts.join(""),
  };
}

/** Due date `days` from `now`, at 09:00 server time (same as smart_lead_intake). */
export function dueDate(days: number, now: Date = new Date()): Date {
  const d = new Date(now);
  d.setDate(d.getDate() + days);
  d.setHours(9, 0, 0, 0);
  return d;
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const stripCf = (name: string) => (name.startsWith("cf_") ? name.slice(3) : name);

// ── Propstack lookups ────────────────────────────────────────────────

type Lookup<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * The property custom field that holds the listing URL. Matched by its API
 * name, or by its label turned into a name ("Source URL" -> source_url).
 * Must be a String or Text field: Propstack's exact match only covers those.
 */
export async function resolveSourceUrlField(
  client: PropstackClient,
  configured: string,
): Promise<Lookup<string>> {
  const wanted = stripCf(configured.trim());
  const raw = await client.get<{ data: PropstackCustomFieldGroup[] } | PropstackCustomFieldGroup[]>(
    "/custom_field_groups",
    { params: { entity: "for_properties" } },
  );
  const groups = Array.isArray(raw) ? raw : raw?.data ?? [];
  const fields = groups.flatMap((g) => g.custom_fields ?? []);
  const field = fields.find((f) => f.name && stripCf(f.name) === wanted)
    ?? fields.find((f) => f.pretty_name && slug(f.pretty_name) === wanted);

  if (!field || !field.name) {
    return {
      ok: false,
      error:
        `No property custom field "${wanted}" found, so duplicates cannot be checked. Nothing was created.\n` +
        `Create it once in Propstack (Verwaltung → Custom Felder → Objekte), type Text/String, ` +
        `name "${wanted}" (or set PROPSTACK_SOURCE_URL_FIELD to the name of an existing field).`,
    };
  }
  const type = String(field.field_type ?? "");
  if (!/^(string|text)$/i.test(type)) {
    return {
      ok: false,
      error:
        `Property custom field "${field.name}" has type ${type || "unknown"}; it must be String/Text ` +
        `for an exact URL match. Nothing was created.`,
    };
  }
  return { ok: true, value: stripCf(field.name) };
}

function customFieldValue(p: PropstackProperty, field: string): unknown {
  const cf = (p.custom_fields ?? {}) as Record<string, unknown>;
  const raw = field in cf ? cf[field] : cf[`cf_${field}`];
  return unwrapPropstackValue(raw);
}

/**
 * The ID of a property (archived ones included) whose source-URL field holds
 * exactly `url`, or null. Every hit is checked against the value it carries:
 * if Propstack returns properties without that value, the filter was not
 * applied and the check cannot be trusted, so this throws instead of
 * guessing.
 */
export async function findPropertyBySourceUrl(
  client: PropstackClient,
  field: string,
  url: string,
): Promise<number | null> {
  const params = applyCustomFilters(
    { with_meta: 1, archived: "-1", exact: 1, expand: 1, per_page: 10 },
    { [field]: url },
  );
  const res = await client.get<PropstackPaginatedResponse<PropstackProperty> | PropstackProperty[]>("/units", { params });
  const list = Array.isArray(res) ? res : res?.data ?? [];
  if (list.length === 0) return null;
  const hit = list.find((p) => customFieldValue(p, field) === url);
  if (hit) return hit.id;
  throw new Error(
    `Duplicate check failed: Propstack returned ${list.length} properties for cf_${field}, ` +
    `but none carries this URL. The filter seems not to be applied. Nothing was created.`,
  );
}

/**
 * The property status to give an acquisition lead. With `override`, that ID
 * (checked against the account's statuses). Without it, the one status whose
 * name says Akquise/Acquisition; none or several is an error, so the lead is
 * never filed under a wrong status.
 */
export async function resolveAcquisitionStatus(
  client: PropstackClient,
  override?: number,
): Promise<Lookup<PropstackPropertyStatus>> {
  const res = await client.get<{ data?: PropstackPropertyStatus[] } | PropstackPropertyStatus[]>("/property_statuses");
  const statuses = Array.isArray(res) ? res : res?.data ?? [];
  const all = statuses.map((s) => `${s.name ?? "?"} (ID: ${s.id})`).join(", ") || "none";

  if (override !== undefined) {
    const s = statuses.find((x) => x.id === override);
    return s
      ? { ok: true, value: s }
      : { ok: false, error: `Property status ${override} does not exist. Statuses: ${all}. Nothing was created.` };
  }
  const matches = statuses.filter((s) => ACQUISITION_STATUS.test(s.name ?? ""));
  if (matches.length === 1) return { ok: true, value: matches[0]! };
  if (matches.length === 0) {
    return {
      ok: false,
      error:
        `No property status named "Akquise" found. Statuses: ${all}. ` +
        `Pass status_id with the one to use. Nothing was created.`,
    };
  }
  return {
    ok: false,
    error:
      `Several statuses look like acquisition: ${matches.map((s) => `${s.name} (ID: ${s.id})`).join(", ")}. ` +
      `Pass status_id with the one to use. Nothing was created.`,
  };
}

// ── Result shapes ────────────────────────────────────────────────────

type Step = "note" | "task";

function jsonResult(summary: string, payload: Record<string, unknown>, isError = false) {
  const text = `${summary}\n\n\`\`\`json\n${JSON.stringify(payload, null, 2)}\n\`\`\``;
  return isError ? { ...textResult(text), isError: true as const } : textResult(text);
}

const PROPERTY_TYPES = {
  apartment: { rs_type: "APARTMENT", object_type: "LIVING" },
  house: { rs_type: "HOUSE", object_type: "LIVING" },
  // No guess for "other": the type is left for the broker to set.
  other: {},
} as const;

// ── Tool registration ────────────────────────────────────────────────

export function registerAcquisitionTools(
  server: McpServer,
  client: PropstackClient,
  env: NodeJS.ProcessEnv = process.env,
): void {
  server.tool(
    "create_acquisition_lead",
    `Turn a price-cut listing found elsewhere (CASAFARI, ImmoScout24, ...) into an
acquisition lead in Propstack, in one call:

1. Duplicate check FIRST by source_url (stored in a property custom field,
   default name "source_url", exact match, archived properties included).
   Already there → nothing is created; returns status "skipped_duplicate"
   with existing_id.
2. Creates the property: marketing type BUY, the account's "Akquise" status
   (or status_id), price = new_price, title "Akquise: <Straße Nr>, <Ort> (−X %)".
3. Adds a German note with the price history (alt, neu, Abschlag € und %,
   Datum, Quelle mit Link).
4. Creates the to-do "Eigentümer kontaktieren", due in task_due_in_days
   (default 2), assigned to task_assignee if given.

Returns the IDs of property, note and task and the price cut in € and %.
If the note or the to-do fails after the property was created, the result
has status "partial_failure" and names what exists and what is missing.

For a list of listings, call this once per listing. Running the same list
again is safe: known URLs are skipped.`,
    {
      street: z.string().trim().min(1).describe("Street name"),
      house_number: z.string().trim().min(1).describe("House number"),
      zip_code: z.string().trim().min(1).describe("Postal code"),
      city: z.string().trim().min(1).describe("City"),
      property_type: z.enum(["apartment", "house", "other"])
        .describe("apartment → rs_type APARTMENT, house → HOUSE, other → type left empty"),
      old_price: z.number().positive().describe("Asking price before the cut (EUR)"),
      new_price: z.number().positive().describe("Asking price after the cut (EUR); must be below old_price"),
      price_cut_date: z.string().refine(isIsoDate, "price_cut_date must be an ISO date (YYYY-MM-DD)").optional()
        .describe("Date of the price cut, ISO (YYYY-MM-DD)"),
      source_url: z.string().trim().refine(isHttpUrl, "source_url must be an http(s) URL")
        .describe("URL of the listing; used for the duplicate check"),
      source_name: z.string().trim().optional()
        .describe('Where the listing was found, e.g. "CASAFARI", "ImmoScout24"'),
      living_space_sqm: z.number().positive().optional().describe("Living space (m²)"),
      rooms: z.number().positive().optional().describe("Number of rooms"),
      task_due_in_days: z.number().int().min(0).max(365).optional()
        .describe("Days until the 'Eigentümer kontaktieren' to-do is due (default 2)"),
      task_assignee: z.number().int().positive().optional()
        .describe("Broker ID to assign the to-do to (use list_users)"),
      note: z.string().optional().describe("Free text added to the price-history note"),
      status_id: z.number().int().positive().optional()
        .describe("Property status ID to use instead of the account's 'Akquise' status (use get_property_statuses)"),
    },
    async (args) => {
      // ── Validate (nothing touches Propstack before this passes) ──
      if (args.new_price >= args.old_price) {
        return {
          ...textResult(
            `Invalid input: new_price (${fmtPrice(args.new_price)}) must be lower than old_price ` +
            `(${fmtPrice(args.old_price)}). Nothing was created.`,
          ),
          isError: true as const,
        };
      }

      const sourceUrl = normalizeSourceUrl(args.source_url);
      const cut = computePriceCut(args.old_price, args.new_price);
      const daysUntilDue = args.task_due_in_days ?? 2;

      // ── Lookups and duplicate check ──
      let fieldName: string;
      let status: PropstackPropertyStatus;
      try {
        const field = await resolveSourceUrlField(client, env["PROPSTACK_SOURCE_URL_FIELD"] || DEFAULT_SOURCE_URL_FIELD);
        if (!field.ok) return { ...textResult(field.error), isError: true as const };
        fieldName = field.value;

        const existingId = await findPropertyBySourceUrl(client, fieldName, sourceUrl);
        if (existingId !== null) {
          return jsonResult(
            `Skipped: a property with this source URL already exists (ID: ${existingId}). Nothing was created.`,
            { status: "skipped_duplicate", existing_id: existingId, source_url: sourceUrl },
          );
        }

        const st = await resolveAcquisitionStatus(client, args.status_id);
        if (!st.ok) return { ...textResult(st.error), isError: true as const };
        status = st.value;
      } catch (err) {
        return errorResult("Acquisition lead", err);
      }

      // ── Step 1: property ──
      const address = { street: args.street, house_number: args.house_number, city: args.city };
      const title = acquisitionTitle(address, cut);
      let propertyId: number;
      try {
        const res = await client.post<PropstackProperty>("/units", {
          body: {
            property: toPropertyWriteBody({
              title,
              marketing_type: "BUY",
              ...PROPERTY_TYPES[args.property_type],
              street: args.street,
              house_number: args.house_number,
              zip_code: args.zip_code,
              city: args.city,
              price: args.new_price,
              living_space: args.living_space_sqm,
              number_of_rooms: args.rooms,
              status: status.id,
              partial_custom_fields: { [fieldName]: sourceUrl },
            }),
          },
          // A retried create could make the property twice.
          retryOnNetworkError: false,
        });
        const id = (res as { id?: unknown } | undefined)?.id;
        if (typeof id !== "number") throw new Error("Propstack did not return an ID for the new property.");
        propertyId = id;
      } catch (err) {
        if (err instanceof PropstackUncertainError) {
          return {
            ...textResult(
              `No answer from Propstack while creating the property; it may or may not exist. ` +
              `Run the same call again: if it was saved, the duplicate check finds it and nothing is created twice.`,
            ),
            isError: true as const,
          };
        }
        return errorResult("Property", err);
      }

      // ── Verify what was stored (best effort) ──
      const warnings: string[] = [];
      const { record } = await readBack<PropstackProperty>(
        undefined, "title",
        (pid) => client.get<PropstackProperty>(`/units/${pid}`, { params: { new: 1, expand: 1 } }),
        propertyId,
      );
      if (!record) {
        warnings.push("Could not read the new property back to verify the source URL and status.");
      } else {
        if (customFieldValue(record, fieldName) !== sourceUrl) {
          warnings.push(
            `The source URL was not found in custom field "${fieldName}" after saving; ` +
            `the duplicate check will not recognise this listing. Check the field in Propstack.`,
          );
        }
        const savedStatus = (record.property_status as { id?: unknown } | null | undefined)?.id;
        if (typeof savedStatus === "number" && savedStatus !== status.id) {
          warnings.push(`Status ${status.id} was sent, but Propstack reports status ${savedStatus}.`);
        }
      }

      // ── Steps 2 and 3: note and to-do (each on its own; one failing does not stop the other) ──
      const noteContent = buildPriceNote({
        cut,
        price_cut_date: args.price_cut_date,
        source_url: sourceUrl,
        source_name: args.source_name,
        note: args.note,
      });
      const due = dueDate(daysUntilDue);
      const sourceLabel = args.source_name?.trim() || "Quelle";

      const [noteRes, taskRes] = await Promise.allSettled([
        client.post<PropstackTask>("/tasks", {
          body: { task: { title: noteContent.title, body: noteContent.body, property_ids: [propertyId] } },
          retryOnNetworkError: false,
        }),
        client.post<PropstackTask>("/tasks", {
          body: {
            task: {
              title: "Eigentümer kontaktieren",
              body:
                `<p>Preissenkung um ${fmtPercentDe(cut.percent)} % (${fmtPrice(cut.euro)}) bei ` +
                `${escapeHtml(`${args.street} ${args.house_number}, ${args.zip_code} ${args.city}`)}. ` +
                `Quelle: ${escapeHtml(sourceLabel)} – <a href="${escapeHtml(sourceUrl)}">${escapeHtml(sourceUrl)}</a></p>`,
              is_reminder: true,
              due_date: due.toISOString(),
              remind_at: due.toISOString(),
              done: false,
              property_ids: [propertyId],
              ...(args.task_assignee !== undefined ? { broker_id: args.task_assignee } : {}),
            },
          },
          retryOnNetworkError: false,
        }),
      ]);

      const idOf = (r: PromiseSettledResult<PropstackTask>): number | null =>
        r.status === "fulfilled" && typeof r.value?.id === "number" ? r.value.id : null;
      const failure = (r: PromiseSettledResult<PropstackTask>): string =>
        r.status === "rejected"
          ? (r.reason instanceof PropstackUncertainError
              ? `no answer from Propstack; it may or may not exist (${r.reason.message})`
              : formatError(r.reason))
          : "Propstack did not return an ID";

      const noteId = idOf(noteRes);
      const taskId = idOf(taskRes);
      const failed: { step: Step; error: string }[] = [];
      if (noteId === null) failed.push({ step: "note", error: failure(noteRes) });
      if (taskId === null) failed.push({ step: "task", error: failure(taskRes) });

      const base = {
        property_id: propertyId,
        note_id: noteId,
        task_id: taskId,
        title,
        status_id: status.id,
        status_name: status.name,
        source_url: sourceUrl,
        price_cut: { old_price: cut.old_price, new_price: cut.new_price, euro: cut.euro, percent: cut.percent },
        task_due_date: due.toISOString(),
        ...(warnings.length ? { warnings } : {}),
      };

      if (failed.length > 0) {
        const missing = failed.map((f) => (f.step === "note" ? "price-history note" : "'Eigentümer kontaktieren' to-do")).join(" and ");
        return jsonResult(
          `PARTIAL FAILURE: property ${propertyId} was created, but the ${missing} could not be created. ` +
          `Add what is missing with create_task (property_ids: [${propertyId}]). ` +
          `Running this call again will skip the listing as a duplicate.`,
          {
            status: "partial_failure",
            ...base,
            created: ["property", ...(noteId !== null ? ["note"] : []), ...(taskId !== null ? ["task"] : [])],
            not_created: failed,
          },
          true,
        );
      }

      return jsonResult(
        `Acquisition lead created: "${title}" — property ${propertyId}, note ${noteId}, to-do ${taskId} ` +
        `(due ${due.toLocaleDateString("de-DE")}). Price cut ${fmtPrice(cut.euro)} (${fmtPercentDe(cut.percent)} %).` +
        (warnings.length ? `\n\nWarnings:\n- ${warnings.join("\n- ")}` : ""),
        { status: "created", ...base },
      );
    },
  );
}
