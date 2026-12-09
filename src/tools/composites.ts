import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PropstackClient } from "../propstack-client.js";
import type {
  PropstackContact,
  PropstackProperty,
  PropstackDeal,
  PropstackActivity,
  PropstackSearchProfile,
  PropstackDealPipeline,
  PropstackTask,
  PropstackPaginatedResponse,
} from "../types/propstack.js";
import { textResult, errorResult, fmt, fmtPrice, fmtArea, formatError, stripUndefined, unwrapNumber, unwrapPropstackValue, validateFields, renderFieldValue, CONTACT_FIELDS, isGermanMobile } from "./helpers.js";
import { enrichDealsWithStageNames, fetchPipelines } from "./deals.js";
import { phoneSearchVariants, normalizeContactsResponse } from "./contacts.js";

function daysBetween(from: string, to: Date): number {
  return Math.floor((to.getTime() - new Date(from).getTime()) / (1000 * 60 * 60 * 24));
}

function contactName(c: PropstackContact): string {
  return fmt(c.name) !== "none" ? fmt(c.name) : ([fmt(c.first_name, ""), fmt(c.last_name, "")].filter(Boolean).join(" ") || "Unknown");
}

// ── Lead intake helpers ─────────────────────────────────────────────

interface ExistingLead {
  contact: PropstackContact;
  matchedBy: "email" | "phone";
  /** Further contacts that matched the same email or phone. */
  others: number;
}

/**
 * Find a contact for an incoming lead: by email first, then by phone in each
 * format Propstack might hold it in. The two are searched separately; one
 * request with both filters only finds contacts that match both, which
 * misses the usual case of a known person writing from a new address.
 */
export async function findExistingLead(
  client: PropstackClient,
  email?: string,
  phone?: string,
): Promise<ExistingLead | null> {
  if (email && email.trim()) {
    const raw = await client.get<PropstackPaginatedResponse<PropstackContact> | PropstackContact[]>(
      "/contacts",
      { params: { email: email.trim() } },
    );
    const data = normalizeContactsResponse(raw).data ?? [];
    if (data.length > 0) return { contact: data[0]!, matchedBy: "email", others: data.length - 1 };
  }
  if (phone && phone.trim()) {
    for (const variant of phoneSearchVariants(phone.trim())) {
      const raw = await client.get<PropstackPaginatedResponse<PropstackContact> | PropstackContact[]>(
        "/contacts",
        { params: { phone_number: variant } },
      );
      const data = normalizeContactsResponse(raw).data ?? [];
      if (data.length > 0) return { contact: data[0]!, matchedBy: "phone", others: data.length - 1 };
    }
  }
  return null;
}

/**
 * What to write to a contact that already exists: only fields it leaves
 * empty. Anything it already holds stays, and a differing name or email is
 * returned in `kept` so the caller can report it.
 */
export function planContactFill(
  existing: PropstackContact,
  lead: { first_name: string; last_name: string; phone?: string | undefined; email?: string | undefined; source_id?: number | undefined; broker_id?: number | undefined },
): { fill: Record<string, unknown>; kept: string[] } {
  const fill: Record<string, unknown> = {};
  const kept: string[] = [];
  const has = (v: unknown) => fmt(v, "") !== "";
  const same = (a: unknown, b: string) => fmt(a, "").trim().toLowerCase() === b.trim().toLowerCase();

  if (!has(existing.first_name) && !has(existing.last_name) && !has(existing.name)) {
    fill["first_name"] = lead.first_name;
    fill["last_name"] = lead.last_name;
  } else {
    const current = contactName(existing);
    const incoming = `${lead.first_name} ${lead.last_name}`.trim();
    if (current !== "Unknown" && !same(current, incoming)) {
      kept.push(`Name on file is "${current}"; the lead gave "${incoming}". Not changed.`);
    }
  }

  if (lead.email) {
    if (!has(existing.email)) fill["email"] = lead.email;
    else if (!same(existing.email, lead.email)) {
      kept.push(`Email on file is ${fmt(existing.email)}; the lead wrote from ${lead.email}. Not changed — add it by hand if it should be kept.`);
    }
  }

  if (lead.phone) {
    const anyPhone = has(existing.phone) || has(existing.home_cell) || has(existing.home_phone) || has(existing.office_phone);
    if (!anyPhone) fill[isGermanMobile(lead.phone) ? "home_cell" : "home_phone"] = lead.phone;
  }

  if (lead.source_id && !existing.client_source_id && !existing.client_source) fill["client_source_id"] = lead.source_id;
  if (lead.broker_id && !existing.broker_id && !existing.broker) fill["broker_id"] = lead.broker_id;

  return { fill, kept };
}

const OWNER_PIPELINE = /eigent[üu]mer|eigentuemer|owner|akquise|acquisition|verk[äa]ufer|verkaeufer|seller|vermieter|landlord/i;
const BUYER_PIPELINE = /k[äa]ufer|kaeufer|kaufinteress|buyer|\bkauf|verkauf/i;
const TENANT_PIPELINE = /mieter|mietinteress|tenant|\bmiet|vermietung|rental/i;

/**
 * The pipeline an incoming lead for a property belongs in: buyers for a
 * sale, tenants for a rental. Owner/acquisition pipelines are never used.
 * Returns null when it can't be told apart — the caller then creates no
 * deal instead of filing the lead in the wrong pipeline.
 */
export function pickLeadPipeline(
  pipelines: PropstackDealPipeline[],
  marketingType: string | null,
): PropstackDealPipeline | null {
  const usable = pipelines.filter((p) => (p.deal_stages?.length ?? 0) > 0);
  if (usable.length === 0) return null;
  if (usable.length === 1) return usable[0]!;

  const pattern = marketingType === "BUY" ? BUYER_PIPELINE : marketingType === "RENT" ? TENANT_PIPELINE : null;
  if (!pattern) return null;

  const notOwner = usable.filter((p) => !OWNER_PIPELINE.test(p.name ?? ""));
  const byName = notOwner.filter((p) => pattern.test(p.name ?? ""));
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) return null;

  // No pipeline name says it; look at the stage names instead.
  const byStage = notOwner.filter((p) => (p.deal_stages ?? []).some((st) => pattern.test(st.name ?? "")));
  return byStage.length === 1 ? byStage[0]! : null;
}

async function resolveLeadStage(
  client: PropstackClient,
  propertyId: number,
  stageId?: number,
  pipelineId?: number,
): Promise<{ stageId?: number | undefined; pipelineId?: number | undefined; label?: string | undefined; reason?: string | undefined }> {
  if (stageId) return { stageId, pipelineId };

  const [pipelinesRes, propertyRes] = await Promise.allSettled([
    fetchPipelines(client),
    client.get<PropstackProperty>(`/units/${propertyId}`, { params: { new: 1 } }),
  ]);
  if (pipelinesRes.status !== "fulfilled" || pipelinesRes.value.length === 0) {
    return { reason: "no deal pipelines could be read. Create the deal with create_deal." };
  }
  const marketingType = propertyRes.status === "fulfilled" ? fmt(propertyRes.value.marketing_type, "") || null : null;
  const pipeline = pickLeadPipeline(pipelinesRes.value, marketingType);
  if (!pipeline) {
    const names = pipelinesRes.value.map((p) => `${p.name ?? "?"} (ID: ${p.id})`).join(", ");
    return {
      reason: `could not tell which pipeline fits this ${marketingType ?? "property"} lead (${names}). ` +
        `Call create_deal with the right deal_stage_id, or pass deal_stage_id here.`,
    };
  }
  const first = [...(pipeline.deal_stages ?? [])]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0) || (a.chance ?? 0) - (b.chance ?? 0))[0]!;
  return {
    stageId: first.id,
    pipelineId: pipeline.id,
    label: `"${first.name ?? `Stage #${first.id}`}" (${pipeline.name ?? `Pipeline #${pipeline.id}`})`,
  };
}

// ── Search-profile ↔ property scoring (shared by both matching tools) ──

export interface ProfileScore {
  score: number;
  maxScore: number;
  matches: string[];
  mismatches: string[];
}

const FEATURE_LABELS: Record<string, string> = {
  balcony: "Balcony",
  lift: "Lift",
  garden: "Garden",
  built_in_kitchen: "Built-in kitchen",
  cellar: "Cellar",
  rented: "Rented",
};

/**
 * Read a yes/no value in any of the shapes Propstack uses: a boolean, the
 * strings "true"/"false", or a `{ value, pretty_value }` object whose
 * pretty_value is "Ja"/"Nein". Returns null when nothing usable is there.
 */
export function toBool(value: unknown): boolean | null {
  let v: unknown = value;
  if (v !== null && typeof v === "object" && "value" in (v as Record<string, unknown>)) {
    const raw = (v as Record<string, unknown>)["value"];
    v = raw === null || raw === undefined ? unwrapPropstackValue(value) : raw;
  } else {
    v = unwrapPropstackValue(value);
  }
  if (v === true || v === false) return v;
  if (typeof v === "number") return v === 1 ? true : v === 0 ? false : null;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (["true", "ja", "yes", "1"].includes(t)) return true;
    if (["false", "nein", "no", "0"].includes(t)) return false;
  }
  return null;
}

function profileFeatureWanted(value: unknown): boolean | null {
  return toBool(value);
}

/**
 * Score one search profile against one property. Each criterion the profile
 * actually sets adds to maxScore; criteria it leaves empty are ignored, so a
 * broad profile is not penalised for what it doesn't care about.
 */
export function scoreProfileAgainstProperty(
  sp: PropstackSearchProfile,
  property: PropstackProperty,
): ProfileScore {
  let score = 0;
  let maxScore = 0;
  const matches: string[] = [];
  const mismatches: string[] = [];

  // Marketing type (weight: 3)
  const propMarketing = fmt(property.marketing_type, "");
  if (sp.marketing_type && propMarketing) {
    maxScore += 3;
    if (sp.marketing_type === propMarketing) {
      score += 3;
      matches.push(`Type: ${sp.marketing_type}`);
    } else {
      mismatches.push(`Type: wants ${sp.marketing_type}, property is ${propMarketing}`);
    }
  }

  // City (weight: 3)
  const propCity = fmt(property.city, "");
  if (sp.cities?.length && propCity) {
    maxScore += 3;
    if (sp.cities.some((c) => propCity.toLowerCase().includes(c.toLowerCase()))) {
      score += 3;
      matches.push(`City: ${propCity}`);
    } else {
      mismatches.push(`City: wants ${sp.cities.join("/")}, property in ${propCity}`);
    }
  }

  // Price range (weight: 2)
  const propPrice = unwrapNumber(property.price);
  if ((sp.price !== null || sp.price_to !== null) && propPrice !== null) {
    maxScore += 2;
    const inRange =
      (sp.price === null || sp.price === undefined || propPrice >= sp.price) &&
      (sp.price_to === null || sp.price_to === undefined || propPrice <= sp.price_to);
    if (inRange) {
      score += 2;
      matches.push(`Price: ${fmtPrice(property.price)} in range`);
    } else {
      mismatches.push(`Price: ${fmtPrice(property.price)} outside ${fmtPrice(sp.price)}–${fmtPrice(sp.price_to)}`);
    }
  }

  // Rent range (weight: 2)
  const propRent = unwrapNumber(property.base_rent);
  if ((sp.base_rent !== null || sp.base_rent_to !== null) && propRent !== null) {
    maxScore += 2;
    const inRange =
      (sp.base_rent === null || sp.base_rent === undefined || propRent >= sp.base_rent) &&
      (sp.base_rent_to === null || sp.base_rent_to === undefined || propRent <= sp.base_rent_to);
    if (inRange) {
      score += 2;
      matches.push(`Rent: ${fmtPrice(property.base_rent)} in range`);
    } else {
      mismatches.push(`Rent: ${fmtPrice(property.base_rent)} outside ${fmtPrice(sp.base_rent)}–${fmtPrice(sp.base_rent_to)}`);
    }
  }

  // Rooms (weight: 2)
  const propRooms = unwrapNumber(property.number_of_rooms);
  if ((sp.number_of_rooms !== null || sp.number_of_rooms_to !== null) && propRooms !== null) {
    maxScore += 2;
    const inRange =
      (sp.number_of_rooms === null || sp.number_of_rooms === undefined || propRooms >= sp.number_of_rooms) &&
      (sp.number_of_rooms_to === null || sp.number_of_rooms_to === undefined || propRooms <= sp.number_of_rooms_to);
    if (inRange) {
      score += 2;
      matches.push(`Rooms: ${fmt(property.number_of_rooms)}`);
    } else {
      mismatches.push(`Rooms: ${fmt(property.number_of_rooms)} outside ${fmt(sp.number_of_rooms)}–${fmt(sp.number_of_rooms_to)}`);
    }
  }

  // Living space (weight: 1)
  const propSpace = unwrapNumber(property.living_space);
  if ((sp.living_space !== null || sp.living_space_to !== null) && propSpace !== null) {
    maxScore += 1;
    const inRange =
      (sp.living_space === null || sp.living_space === undefined || propSpace >= sp.living_space) &&
      (sp.living_space_to === null || sp.living_space_to === undefined || propSpace <= sp.living_space_to);
    if (inRange) {
      score += 1;
      matches.push(`Space: ${fmtArea(property.living_space)}`);
    } else {
      mismatches.push(`Space: ${fmtArea(property.living_space)} outside ${fmt(sp.living_space)}–${fmt(sp.living_space_to)} m²`);
    }
  }

  // Property type (weight: 2)
  const propRsType = fmt(property.rs_type, "");
  if (sp.rs_types?.length && propRsType) {
    maxScore += 2;
    if (sp.rs_types.includes(propRsType)) {
      score += 2;
      matches.push(`Property type: ${propRsType}`);
    } else {
      mismatches.push(`Property type: wants ${sp.rs_types.join("/")}, is ${propRsType}`);
    }
  }

  // Features (weight: 1 each) — profile says "true" (required) or "false" (excluded)
  const record = property as unknown as Record<string, unknown>;
  const spRecord = sp as unknown as Record<string, unknown>;
  for (const [key, label] of Object.entries(FEATURE_LABELS)) {
    const wanted = profileFeatureWanted(spRecord[key]);
    if (wanted === null) continue;
    const has = toBool(record[key]);
    if (has === null) {
      // A required feature the property record doesn't confirm must not
      // score as a full match: count it, and tell the agent to check.
      if (wanted) {
        maxScore += 1;
        mismatches.push(`${label}: required, not recorded on the property`);
      }
      continue;
    }
    maxScore += 1;
    if (has === wanted) {
      score += 1;
      matches.push(`${label}: ${has ? "yes" : "no"}`);
    } else {
      mismatches.push(`${label}: wants ${wanted ? "yes" : "no"}, is ${has ? "yes" : "no"}`);
    }
  }

  return { score, maxScore, matches, mismatches };
}

// ── Tool registration ────────────────────────────────────────────────

export function registerCompositeTools(server: McpServer, client: PropstackClient): void {
  // ── full_contact_360 ────────────────────────────────────────────

  server.tool(
    "full_contact_360",
    `Get a complete 360° view of a contact — everything you need before calling a client.

Combines 4 API calls in parallel:
- Full contact details with children, documents, relationships, owned properties
- Search profiles (what they're looking for)
- Active deals (which properties they're linked to)
- Recent activity (last 10 interactions)

Returns a complete contact dossier in one request. Use this when you
need the full picture: "Tell me everything about Herr Weber."

Data minimization (Art. 25 DSGVO): pass 'fields' with an array of contact
field names to limit the contact detail section to only those fields (e.g.
["first_name", "last_name", "email"]). The search profiles, deals, and
activity sections are unaffected. Omit 'fields' for the full detail section.
Unknown field names produce an error listing the valid options.`,
    {
      contact_id: z.number()
        .describe("Contact ID to get 360° view for"),
      fields: z.array(z.string()).optional()
        .describe("Data minimization: limit the contact detail section to only these contact fields (e.g. [\"first_name\", \"last_name\", \"email\"]). Omit for the full detail section. Unknown field names produce an error."),
    },
    async (args) => {
      try {
        if (args.fields && args.fields.length > 0) {
          const fieldError = validateFields(args.fields, CONTACT_FIELDS, "contact");
          if (fieldError) return textResult(fieldError);
        }

        const [contactRes, searchProfilesRes, dealsRes, activitiesRes, pipelinesRes] = await Promise.allSettled([
          client.get<PropstackContact>(
            `/contacts/${args.contact_id}`,
            { params: { include: "children,documents,relationships,owned_properties", expand: "true" } },
          ),
          client.get<PropstackPaginatedResponse<PropstackSearchProfile>>(
            "/saved_queries",
            { params: { client: args.contact_id } },
          ),
          client.get<PropstackPaginatedResponse<PropstackDeal>>(
            "/client_properties",
            { params: { client_id: args.contact_id, include: "client,property" } },
          ),
          client.get<PropstackPaginatedResponse<PropstackActivity>>(
            "/activities",
            { params: { client_id: args.contact_id, per: 10 } },
          ),
          fetchPipelines(client),
        ]);

        // Contact is essential — if it fails, return error
        if (contactRes.status === "rejected") {
          return errorResult("Contact 360", contactRes.reason);
        }

        const contact = contactRes.value;
        const sections: string[] = [];
        const warnings: string[] = [];

        // ── Personal info
        const name = contactName(contact);

        if (args.fields && args.fields.length > 0) {
          // Data minimization: emit only the requested contact fields.
          const record = contact as unknown as Record<string, unknown>;
          const fieldLines = [`# ${name} (ID: ${contact.id})`, ""];
          for (const f of args.fields) {
            fieldLines.push(`${f}: ${renderFieldValue(record[f])}`);
          }
          sections.push(fieldLines.join("\n"));
        } else {
        const personalLines: (string | null)[] = [
          `# ${name} (ID: ${contact.id})`,
          "",
          `Email: ${fmt(contact.email)}`,
          `Phone: ${fmt(contact.phone ?? contact.home_cell)}`,
          contact.company ? `Company: ${contact.company}` : null,
          contact.position ? `Position: ${contact.position}` : null,
          `Status: ${fmt(contact.status?.name ?? contact.client_status?.name)}`,
          `Broker: ${fmt(contact.broker?.name, "unassigned")}`,
          `Rating: ${"★".repeat(Math.max(0, Math.min(3, contact.rating ?? 0)))}${"☆".repeat(3 - Math.max(0, Math.min(3, contact.rating ?? 0)))}`,
          `GDPR: ${(["Keine Angabe", "Ignoriert", "Zugestimmt", "Widerrufen"] as const)[contact.gdpr_status ?? 0] ?? "unknown"}`,
          `Last contact: ${fmt(contact.last_contact_at_formatted, "never")}`,
          contact.warning_notice ? `Warning: ${contact.warning_notice}` : null,
          contact.description ? `Notes: ${contact.description}` : null,
        ];

        // Address
        const homeAddr = [contact.home_street, contact.home_house_number].filter(Boolean).join(" ");
        const homeCity = [contact.home_zip_code, contact.home_city].filter(Boolean).join(" ");
        const homeFull = [homeAddr, homeCity].filter(Boolean).join(", ");
        if (homeFull) personalLines.push(`Home: ${homeFull}`);

        // Children
        if (contact.children?.length) {
          personalLines.push(`Sub-contacts: ${contact.children.map((c) => `${contactName(c)} (ID: ${c.id})`).join(", ")}`);
        }

        // Owned properties
        if (contact.owned_properties?.length) {
          personalLines.push(`Owned properties: ${contact.owned_properties.map((p) => `${fmt(p.title, "Untitled")} (ID: ${p.id})`).join(", ")}`);
        }

        // Documents
        if (contact.documents?.length) {
          personalLines.push(`Documents: ${contact.documents.length} file(s)`);
        }

        // Custom fields
        if (contact.custom_fields && Object.keys(contact.custom_fields).length > 0) {
          personalLines.push("");
          personalLines.push("**Custom Fields:**");
          for (const [key, val] of Object.entries(contact.custom_fields)) {
            const s = fmt(val, "");
            if (s) personalLines.push(`  ${key}: ${s}`);
          }
        }

        sections.push(personalLines.filter((l) => l !== null).join("\n"));
        }

        // ── Search profiles
        if (searchProfilesRes.status === "fulfilled") {
          const profiles = searchProfilesRes.value.data ?? [];
          if (profiles.length > 0) {
            const spLines: string[] = [`## Search Profiles (${profiles.length})`, ""];
            for (const sp of profiles) {
              const parts: string[] = [`**Profile #${sp.id}** (${sp.active ? "active" : "inactive"})`];
              if (sp.marketing_type) parts.push(`  Type: ${sp.marketing_type}`);
              if (sp.cities?.length) parts.push(`  Cities: ${sp.cities.join(", ")}`);
              if (sp.rs_types?.length) parts.push(`  Property types: ${sp.rs_types.join(", ")}`);
              if (sp.price !== null || sp.price_to !== null) {
                parts.push(`  Price: ${fmtPrice(sp.price)} – ${fmtPrice(sp.price_to)}`);
              }
              if (sp.base_rent !== null || sp.base_rent_to !== null) {
                parts.push(`  Rent: ${fmtPrice(sp.base_rent)} – ${fmtPrice(sp.base_rent_to)}`);
              }
              if (sp.number_of_rooms !== null || sp.number_of_rooms_to !== null) {
                parts.push(`  Rooms: ${fmt(sp.number_of_rooms)} – ${fmt(sp.number_of_rooms_to)}`);
              }
              if (sp.living_space !== null || sp.living_space_to !== null) {
                parts.push(`  Space: ${fmt(sp.living_space)} – ${fmt(sp.living_space_to)} m²`);
              }
              if (sp.note) parts.push(`  Note: ${sp.note}`);
              spLines.push(parts.join("\n"));
            }
            sections.push(spLines.join("\n"));
          } else {
            sections.push("## Search Profiles\nNone — contact has no active search criteria.");
          }
        } else {
          warnings.push("Search profiles");
          sections.push(`## Search Profiles\nFailed to load: ${formatError(searchProfilesRes.reason)}`);
        }

        // ── Deals
        if (dealsRes.status === "fulfilled") {
          const dealList = dealsRes.value.data ?? [];
          // Enrich deals with stage/pipeline names
          const pipelines = pipelinesRes.status === "fulfilled" ? pipelinesRes.value : [];
          enrichDealsWithStageNames(dealList, pipelines);
          if (dealList.length > 0) {
            const dealLines: string[] = [`## Deals (${dealList.length})`, ""];
            for (const d of dealList) {
              const propTitle = d.property ? fmt(d.property.title, "Untitled") : `Property #${d.property_id}`;
              const stageName = d.deal_stage?.name ?? (d.deal_stage_id ? `Stage #${d.deal_stage_id}` : null);
              const parts = [
                `**Deal #${d.id}**: ${propTitle}`,
                stageName || null,
              ].filter(Boolean) as string[];
              if (d.sold_price) parts.push(`  Price: ${fmtPrice(d.sold_price)}`);
              if (d.note) parts.push(`  Note: ${d.note}`);
              parts.push(`  Created: ${fmt(d.created_at)}`);
              dealLines.push(parts.join("\n"));
            }
            sections.push(dealLines.join("\n"));
          } else {
            sections.push("## Deals\nNo deals — contact is not linked to any properties in the pipeline.");
          }
        } else {
          warnings.push("Deals");
          sections.push(`## Deals\nFailed to load: ${formatError(dealsRes.reason)}`);
        }

        // ── Recent activity
        if (activitiesRes.status === "fulfilled") {
          const activityList = activitiesRes.value.data ?? [];
          if (activityList.length > 0) {
            const actLines: string[] = [`## Recent Activity (last ${activityList.length})`, ""];
            for (const a of activityList) {
              actLines.push(`- **${fmt(a.conversation_type ?? a.type, "—")}** ${fmt(a.title, "")} — ${fmt(a.created_at)}`);
            }
            sections.push(actLines.join("\n"));
          } else {
            sections.push("## Recent Activity\nNo recorded activity.");
          }
        } else {
          warnings.push("Activities");
          sections.push(`## Recent Activity\nFailed to load: ${formatError(activitiesRes.reason)}`);
        }

        if (warnings.length > 0) {
          sections.push(`\n**Note:** Some sections failed to load (${warnings.join(", ")}). The rest of the data is shown above.`);
        }

        return textResult(sections.join("\n\n---\n\n"));
      } catch (err) {
        return errorResult("Contact 360", err);
      }
    },
  );

  // ── property_performance_report ─────────────────────────────────

  server.tool(
    "property_performance_report",
    `Performance report for a property — days on market, inquiry count,
pipeline breakdown, and activity summary.

Combines 3 API calls in parallel:
- Full property details (with custom fields)
- All deals/inquiries for this property
- Activity feed (last 50 interactions)

Calculates: days on market, total inquiries, deals by stage/category,
and recent activity breakdown by type.

Use when asked: "How is the Friedrichstr property doing?"`,
    {
      property_id: z.number()
        .describe("Property ID to generate report for"),
    },
    async (args) => {
      try {
        const [propertyRes, dealsRes, activitiesRes, pipelinesRes2] = await Promise.allSettled([
          client.get<PropstackProperty>(
            `/units/${args.property_id}`,
            { params: { new: 1, expand: 1 } },
          ),
          client.get<PropstackPaginatedResponse<PropstackDeal>>(
            "/client_properties",
            { params: { property_id: args.property_id, include: "client" } },
          ),
          client.get<PropstackPaginatedResponse<PropstackActivity>>(
            "/activities",
            { params: { property_id: args.property_id, per: 50 } },
          ),
          fetchPipelines(client),
        ]);

        // Property is essential
        if (propertyRes.status === "rejected") {
          return errorResult("Property report", propertyRes.reason);
        }

        const property = propertyRes.value;
        const sections: string[] = [];
        const warnings: string[] = [];
        const now = new Date();

        // ── Property summary
        const title = fmt(property.title, "Untitled");
        const addr = [property.street, property.house_number].filter(Boolean).join(" ");
        const city = [property.zip_code, property.city].filter(Boolean).join(" ");
        const fullAddr = [addr, city].filter(Boolean).join(", ");
        const dom = property.created_at ? daysBetween(property.created_at, now) : null;

        const propLines: (string | null)[] = [
          `# Property Report: ${title} (ID: ${property.id})`,
          "",
          `Address: ${fullAddr || "none"}`,
          `Type: ${fmt(property.marketing_type)} / ${fmt(property.rs_type)}`,
          property.price ? `Price: ${fmtPrice(property.price)}` : null,
          property.base_rent ? `Base rent: ${fmtPrice(property.base_rent)}` : null,
          `Rooms: ${fmt(property.number_of_rooms)} | Space: ${fmtArea(property.living_space)}`,
          `Status: ${fmt(property.property_status?.name)}`,
          `Broker: ${fmt(property.broker?.name, "unassigned")}`,
          dom !== null ? `Days on market: ${dom}` : null,
          `Created: ${fmt(property.created_at)}`,
        ];
        sections.push(propLines.filter((l) => l !== null).join("\n"));

        // ── Deal/inquiry analysis
        if (dealsRes.status === "fulfilled") {
          const dealList = dealsRes.value.data ?? [];
          const pipelines2 = pipelinesRes2.status === "fulfilled" ? pipelinesRes2.value : [];
          enrichDealsWithStageNames(dealList, pipelines2);
          const totalInquiries = dealsRes.value.meta?.total_count ?? dealList.length;

          const byStage: Record<string, number> = {};
          let totalValue = 0;

          for (const d of dealList) {
            const stage = d.deal_stage?.name ?? (d.deal_stage_id ? `Stage #${d.deal_stage_id}` : "No stage");
            byStage[stage] = (byStage[stage] ?? 0) + 1;

            if (d.sold_price) totalValue += d.sold_price;
          }

          const dealLines: string[] = [
            "## Pipeline Analysis",
            "",
            `Total inquiries: ${totalInquiries}`,
          ];

          if (Object.keys(byStage).length > 0) {
            dealLines.push("");
            dealLines.push("**By stage:**");
            for (const [stage, count] of Object.entries(byStage)) {
              dealLines.push(`  ${stage}: ${count}`);
            }
          }

          if (totalValue > 0) {
            dealLines.push("");
            dealLines.push(`Total deal value: ${fmtPrice(totalValue)}`);
          }

          if (dealList.length > 0) {
            dealLines.push("");
            dealLines.push("**Interested contacts:**");
            for (const d of dealList.slice(0, 10)) {
              const cName = d.client ? contactName(d.client) : `Contact #${d.client_id}`;
              const sName = d.deal_stage?.name ?? (d.deal_stage_id ? `#${d.deal_stage_id}` : null);
              const detail = sName ?? "";
              dealLines.push(`  • ${cName}${detail ? ` — ${detail}` : ""}`);
            }
          }

          sections.push(dealLines.join("\n"));
        } else {
          warnings.push("Deals");
          sections.push(`## Pipeline Analysis\nFailed to load: ${formatError(dealsRes.reason)}`);
        }

        // ── Activity breakdown
        if (activitiesRes.status === "fulfilled") {
          const activityList = activitiesRes.value.data ?? [];
          const totalActivities = activitiesRes.value.meta?.total_count ?? activityList.length;

          const byType: Record<string, number> = {};
          for (const a of activityList) {
            const t = a.conversation_type ?? a.type ?? "unknown";
            byType[t] = (byType[t] ?? 0) + 1;
          }

          const actLines: string[] = [
            "## Activity Summary",
            "",
            `Total activities: ${totalActivities} (showing last ${activityList.length})`,
          ];

          if (Object.keys(byType).length > 0) {
            actLines.push("");
            actLines.push("**By type:**");
            for (const [type, count] of Object.entries(byType)) {
              actLines.push(`  ${type}: ${count}`);
            }
          }

          if (activityList.length > 0) {
            actLines.push("");
            actLines.push("**Recent:**");
            for (const a of activityList.slice(0, 5)) {
              actLines.push(`  - ${fmt(a.conversation_type ?? a.type, "—")} — ${fmt(a.title, "")} — ${fmt(a.created_at)}`);
            }
          }

          sections.push(actLines.join("\n"));
        } else {
          warnings.push("Activities");
          sections.push(`## Activity Summary\nFailed to load: ${formatError(activitiesRes.reason)}`);
        }

        if (warnings.length > 0) {
          sections.push(`\n**Note:** Some sections failed to load (${warnings.join(", ")}). The rest of the data is shown above.`);
        }

        return textResult(sections.join("\n\n---\n\n"));
      } catch (err) {
        return errorResult("Property report", err);
      }
    },
  );

  // ── pipeline_summary ────────────────────────────────────────────

  server.tool(
    "pipeline_summary",
    `Pipeline overview — deals per stage, total values, and stale deals
needing attention.

Fetches all deal pipelines and deals, then aggregates:
- Deal count per stage
- Total value per stage (from deal price or property price)
- Stale deals: deals with no update in 14+ days

Filter by pipeline_id and/or broker_id. Use when asked:
"How's the pipeline looking?" or "Give me a sales overview."`,
    {
      pipeline_id: z.number().optional()
        .describe("Filter by specific pipeline ID"),
      broker_id: z.number().optional()
        .describe("Filter by broker ID"),
    },
    async (args) => {
      try {
        const pipelinesRes = await fetchPipelines(client).then(
          (v) => ({ status: "fulfilled" as const, value: v }),
          (e) => ({ status: "rejected" as const, reason: e }),
        );

        if (pipelinesRes.status === "rejected") {
          return errorResult("Pipeline summary", pipelinesRes.reason);
        }

        const pipelines = pipelinesRes.value;

        const dealParams: Record<string, string | number | boolean | undefined> = {
          include: "client,property",
          per_page: 100,
        };
        if (args.pipeline_id) dealParams["deal_pipeline_id"] = args.pipeline_id;
        if (args.broker_id) dealParams["broker_id"] = args.broker_id;

        const allDeals: PropstackDeal[] = [];
        let page = 1;
        let totalCount: number | undefined;
        const maxDeals = 2000;

        do {
          const res = await client.get<PropstackPaginatedResponse<PropstackDeal>>(
            "/client_properties",
            { params: { ...dealParams, page } },
          );
          if (res.data?.length) allDeals.push(...res.data);
          totalCount = res.meta?.total_count;
          page++;
        } while (
          allDeals.length < (totalCount ?? 0) &&
          allDeals.length < maxDeals
        );

        const warnings: string[] = [];
        if (totalCount !== undefined && allDeals.length >= maxDeals && totalCount > maxDeals) {
          warnings.push(`Summary capped at ${maxDeals} deals (${totalCount} total).`);
        }

        const deals = { data: allDeals, meta: totalCount !== undefined ? { total_count: totalCount } : undefined };

        const dealList = deals.data ?? [];
        const now = new Date();
        const staleThresholdMs = 14 * 24 * 60 * 60 * 1000;

        // Build stage name lookup
        const stageNames: Record<number, string> = {};
        const pipelineNames: Record<number, string> = {};
        for (const p of pipelines) {
          pipelineNames[p.id] = p.name ?? "Unnamed";
          if (p.deal_stages) {
            for (const s of p.deal_stages) {
              stageNames[s.id] = s.name ?? "Unnamed";
            }
          }
        }

        // Aggregate
        const stageStats: Record<string, { count: number; value: number; deals: PropstackDeal[] }> = {};
        const staleDeals: PropstackDeal[] = [];
        let totalDeals = 0;
        let totalValue = 0;

        for (const d of dealList) {
          totalDeals++;
          const stageName = d.deal_stage_id ? (stageNames[d.deal_stage_id] ?? `Stage #${d.deal_stage_id}`) : "No stage";
          if (!stageStats[stageName]) stageStats[stageName] = { count: 0, value: 0, deals: [] };
          stageStats[stageName]!.count++;

          const price = unwrapNumber(d.sold_price) ?? unwrapNumber(d.property?.price) ?? 0;
          stageStats[stageName]!.value += price;
          totalValue += price;
          stageStats[stageName]!.deals.push(d);

          // Check staleness
          const lastUpdate = d.updated_at ?? d.created_at;
          if (lastUpdate && (now.getTime() - new Date(lastUpdate).getTime()) > staleThresholdMs) {
            staleDeals.push(d);
          }
        }

        const sections: string[] = [];

        // Header
        const filterInfo: string[] = [];
        if (args.pipeline_id) filterInfo.push(`Pipeline: ${pipelineNames[args.pipeline_id] ?? args.pipeline_id}`);
        if (args.broker_id) filterInfo.push(`Broker ID: ${args.broker_id}`);
        const filterStr = filterInfo.length ? ` (${filterInfo.join(", ")})` : "";

        sections.push(
          `# Pipeline Summary${filterStr}\n\n` +
          `Total deals: ${deals.meta?.total_count ?? totalDeals}\n` +
          `Total value: ${fmtPrice(totalValue)}`,
        );

        // Stage breakdown
        if (Object.keys(stageStats).length > 0) {
          const stageLines: string[] = ["## Deals by Stage", ""];
          stageLines.push("| Stage | Deals | Value |");
          stageLines.push("|---|---|---|");
          for (const [stage, stats] of Object.entries(stageStats)) {
            stageLines.push(`| ${stage} | ${stats.count} | ${fmtPrice(stats.value)} |`);
          }
          sections.push(stageLines.join("\n"));
        }

        // Stale deals
        if (staleDeals.length > 0) {
          const staleLines: string[] = [`## Stale Deals (no update in 14+ days): ${staleDeals.length}`, ""];
          for (const d of staleDeals.slice(0, 10)) {
            const cName = d.client ? contactName(d.client) : `Contact #${d.client_id}`;
            const propTitle = d.property ? fmt(d.property.title, "Untitled") : `Property #${d.property_id}`;
            const daysStale = d.updated_at ? daysBetween(d.updated_at, now) : "?";
            const stageName = d.deal_stage_id ? (stageNames[d.deal_stage_id] ?? `#${d.deal_stage_id}`) : "No stage";
            staleLines.push(`- **Deal #${d.id}**: ${cName} → ${propTitle} (Stage: ${stageName}, ${daysStale} days since update)`);
          }
          sections.push(staleLines.join("\n"));
        } else {
          sections.push("## Stale Deals\nNo stale deals — all deals were updated within the last 14 days.");
        }

        if (warnings.length > 0) {
          sections.push(`\n**Note:** ${warnings.join(". ")}`);
        }

        return textResult(sections.join("\n\n---\n\n"));
      } catch (err) {
        return errorResult("Pipeline summary", err);
      }
    },
  );

  // ── smart_lead_intake ───────────────────────────────────────────

  server.tool(
    "smart_lead_intake",
    `Complete lead intake workflow — dedup check, create/update contact,
log notes, create deal if specific property, and set follow-up reminder.

Perfect for post-call processing from a voice agent. Handles the entire
intake in one tool call:

1. Looks for an existing contact, first by email, then by phone (any
   format). One match on either is enough.
2. Found → that contact is reused. Only empty fields are filled in; a
   different name or email on the existing contact is NOT overwritten and
   is reported instead. Not found → a new contact is created.
3. If property_id is given → creates a deal in the pipeline that fits the
   property (buyer pipeline for a sale, tenant pipeline for a rental),
   at its first stage. Pass deal_stage_id to choose the stage yourself.
   If the right pipeline can't be told apart, no deal is created and the
   reply says so. An existing deal for the same contact and property is kept.
4. If notes are given → logs them as a note
5. Creates a follow-up reminder for the broker (due tomorrow 9am)

Returns what was done: created vs reused, IDs of all created records.`,
    {
      first_name: z.string()
        .describe("Contact first name"),
      last_name: z.string()
        .describe("Contact last name"),
      phone: z.string().optional()
        .describe("Phone number (also used for dedup search)"),
      email: z.string().optional()
        .describe("Email address (also used for dedup search)"),
      source_id: z.number().optional()
        .describe("Lead source ID (use get_contact_sources to look up)"),
      broker_id: z.number().optional()
        .describe("Assigned broker ID"),
      notes: z.string().optional()
        .describe("Call notes or free-text about the interaction"),
      property_interest: z.string().optional()
        .describe("Free text about what the lead is looking for (logged as note, not parsed into search profile)"),
      property_id: z.number().optional()
        .describe("Specific property ID the lead is interested in (creates a deal)"),
      deal_stage_id: z.number().optional()
        .describe("Pipeline stage for the deal (use list_pipelines). Omit to use the first stage of the pipeline that fits the property."),
      deal_pipeline_id: z.number().optional()
        .describe("Pipeline for the deal; only needed together with deal_stage_id when several pipelines share stage IDs"),
    },
    async (args) => {
      try {
        // Step 1: Dedup — email first, then phone. Each is its own search:
        // sending both in one request only matches contacts that have both.
        const existing = await findExistingLead(client, args.email, args.phone);

        // Step 2: Create or reuse the contact
        let contactId: number;
        let action: "created" | "reused" = "created";
        const contactNotes: string[] = [];

        if (existing) {
          action = "reused";
          contactId = existing.contact.id;
          const { fill, kept } = planContactFill(existing.contact, args);
          contactNotes.push(`Matched by ${existing.matchedBy}.`);
          if (existing.others > 0) {
            contactNotes.push(
              `${existing.others} more contact(s) match the same ${existing.matchedBy}; check for duplicates.`,
            );
          }
          contactNotes.push(...kept);
          if (Object.keys(fill).length > 0) {
            await client.put<PropstackContact>(`/contacts/${contactId}`, { body: { client: fill } });
            contactNotes.push(`Filled in: ${Object.keys(fill).join(", ")}.`);
          }
        } else {
          const contactData: Record<string, unknown> = {
            first_name: args.first_name,
            last_name: args.last_name,
          };
          if (args.phone) contactData[isGermanMobile(args.phone) ? "home_cell" : "home_phone"] = args.phone;
          if (args.email) contactData["email"] = args.email;
          if (args.source_id) contactData["client_source_id"] = args.source_id;
          if (args.broker_id) contactData["broker_id"] = args.broker_id;
          const created = await client.post<PropstackContact>("/contacts", { body: { client: contactData } });
          contactId = created.id;
        }

        const lines: string[] = [
          `## Lead Intake Complete`,
          "",
          `Action: Contact **${action}**`,
          `Contact: ${existing ? contactName(existing.contact) : `${args.first_name} ${args.last_name}`} (ID: ${contactId})`,
          ...contactNotes.map((n) => `  ${n}`),
        ];

        // Step 3: Deal — before the tasks. A task that links contact and
        // property makes Propstack create a stageless deal on its own, and
        // the deal request then fails with "Dieser Deal existiert bereits".
        if (args.property_id) {
          const stage = await resolveLeadStage(client, args.property_id, args.deal_stage_id, args.deal_pipeline_id);
          if (!stage.stageId) {
            lines.push(`Deal: not created — ${stage.reason}`);
          } else {
            try {
              const deal = await client.post<PropstackDeal>("/client_properties", {
                body: {
                  client_property: stripUndefined({
                    client_id: contactId,
                    property_id: args.property_id,
                    deal_stage_id: stage.stageId,
                    deal_pipeline_id: stage.pipelineId,
                    broker_id: args.broker_id,
                  }),
                },
              });
              lines.push(
                `Deal: created (ID: ${deal.id}) for property ${args.property_id}` +
                (stage.label ? ` in ${stage.label}` : ""),
              );
            } catch (err) {
              const message = formatError(err);
              if (/existiert bereits|already exists/i.test(message)) {
                lines.push(`Deal: this contact is already linked to property ${args.property_id}; the existing deal was kept.`);
              } else {
                lines.push(`Deal: failed to create — ${message}`);
              }
            }
          }
        }

        // Step 4+5: Note and follow-up reminder
        const noteBody = [args.notes, args.property_interest ? `Interest: ${args.property_interest}` : null]
          .filter(Boolean)
          .join("\n\n");
        const propertyIds = args.property_id ? [args.property_id] : undefined;

        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        tomorrow.setHours(9, 0, 0, 0);

        const [noteRes, reminderRes] = await Promise.allSettled([
          noteBody
            ? client.post<PropstackTask>("/tasks", {
                body: {
                  task: {
                    title: `Lead intake: ${args.first_name} ${args.last_name}`,
                    body: noteBody,
                    client_ids: [contactId],
                    property_ids: propertyIds,
                    broker_id: args.broker_id,
                  },
                },
              })
            : Promise.resolve(null),
          client.post<PropstackTask>("/tasks", {
            body: {
              task: {
                title: `Follow up: ${args.first_name} ${args.last_name}`,
                is_reminder: true,
                due_date: tomorrow.toISOString(),
                remind_at: tomorrow.toISOString(),
                done: false,
                client_ids: [contactId],
                property_ids: propertyIds,
                broker_id: args.broker_id,
              },
            },
          }),
        ]);

        if (noteBody) {
          if (noteRes.status === "fulfilled" && noteRes.value) {
            lines.push(`Note: logged (ID: ${noteRes.value.id})`);
          } else if (noteRes.status === "rejected") {
            lines.push(`Note: failed to create — ${formatError(noteRes.reason)}`);
          }
        }

        if (reminderRes.status === "fulfilled") {
          lines.push(`Follow-up: reminder set for ${tomorrow.toLocaleDateString("de-DE")} 09:00 (ID: ${reminderRes.value.id})`);
        } else {
          lines.push(`Follow-up: failed to create reminder — ${formatError(reminderRes.reason)}`);
        }

        return textResult(lines.join("\n"));
      } catch (err) {
        return errorResult("Lead intake", err);
      }
    },
  );

  // ── match_contacts_to_property ──────────────────────────────────

  server.tool(
    "match_contacts_to_property",
    `Find contacts whose search profiles match a property. Returns a
ranked list with match scores.

Use when a new listing comes in to find potential buyers/renters:
"Who should I send this new listing to?"

Logic:
1. Fetches the property details (type, price, rooms, space, city, features)
2. Fetches active search profiles (paginates, capped by max_profiles)
3. Scores each profile against the property on: marketing type, city,
   price range, room count, living space, property type, and features
4. Returns top 20 matches sorted by score with match/mismatch details`,
    {
      property_id: z.number()
        .describe("Property ID to find matching contacts for"),
      max_profiles: z.number().optional()
        .describe("Max search profiles to fetch and score (default: 1000). Caps API calls and memory for large accounts."),
    },
    async (args) => {
      try {
        // Step 1: Get property
        // new=1 is the shape that carries the feature flags (lift, balcony, …)
        const property = await client.get<PropstackProperty>(
          `/units/${args.property_id}`,
          { params: { new: 1 } },
        );

        // Step 2: Get search profiles (paginate, capped by max_profiles)
        const maxProfiles = args.max_profiles ?? 1000;
        const allProfiles: PropstackSearchProfile[] = [];
        let page = 1;
        let hasMore = true;
        while (hasMore && allProfiles.length < maxProfiles) {
          const res = await client.get<PropstackPaginatedResponse<PropstackSearchProfile>>(
            "/saved_queries",
            { params: { page, per_page: Math.min(100, maxProfiles - allProfiles.length) } },
          );
          if (res.data && res.data.length > 0) {
            allProfiles.push(...res.data);
            const total = res.meta?.total_count ?? 0;
            hasMore = allProfiles.length < total && allProfiles.length < maxProfiles;
            page++;
          } else {
            hasMore = false;
          }
        }

        if (allProfiles.length === 0) {
          return textResult("No search profiles found. Cannot match contacts.");
        }

        // Step 3: Score each profile
        interface MatchResult {
          profileId: number;
          clientId: number | null;
          score: number;
          maxScore: number;
          matches: string[];
          mismatches: string[];
        }

        const results: MatchResult[] = [];

        for (const sp of allProfiles) {
          if (!sp.active) continue;

          const { score, maxScore, matches, mismatches } = scoreProfileAgainstProperty(sp, property);

          // Only include profiles that matched on at least 1 criterion
          if (score > 0) {
            results.push({
              profileId: sp.id,
              clientId: sp.client_id,
              score,
              maxScore,
              matches,
              mismatches,
            });
          }
        }

        // Sort by score descending
        results.sort((a, b) => b.score - a.score || a.mismatches.length - b.mismatches.length);

        const top = results.slice(0, 20);

        if (top.length === 0) {
          return textResult(
            `No matching search profiles found for property "${fmt(property.title, "Untitled")}" ` +
            `(${fmt(property.marketing_type)} ${fmt(property.rs_type)}, ${fmtPrice(property.price)}, ` +
            `${fmt(property.number_of_rooms)} rooms, ${fmt(property.city, "?")}).\n\n` +
            `Checked ${allProfiles.length} search profiles.`,
          );
        }

        const header = [
          `# Matching Contacts for: ${fmt(property.title, "Untitled")} (ID: ${property.id})`,
          `${fmt(property.marketing_type)} ${fmt(property.rs_type)} — ${fmtPrice(property.price)} — ${fmt(property.number_of_rooms)} rooms — ${fmt(property.city, "?")}`,
          "",
          `Found **${results.length}** matching profiles out of ${allProfiles.length} total (showing top ${top.length}):`,
          "",
        ].join("\n");

        // Names for the shortlist, a few at a time; an ID is shown if a lookup fails.
        const names = new Map<number, string>();
        const ids = [...new Set(top.map((m) => m.clientId).filter((id): id is number => typeof id === "number"))];
        for (let i = 0; i < ids.length; i += 5) {
          const batch = ids.slice(i, i + 5);
          const found = await Promise.allSettled(
            batch.map((id) => client.get<PropstackContact>(`/contacts/${id}`)),
          );
          found.forEach((r, j) => {
            if (r.status === "fulfilled" && r.value) {
              const name = contactName(r.value);
              if (name !== "Unknown") names.set(batch[j]!, name);
            }
          });
        }

        const matchLines = top.map((m, i) => {
          const pct = m.maxScore > 0 ? Math.round((m.score / m.maxScore) * 100) : 0;
          const who = typeof m.clientId === "number" && names.has(m.clientId)
            ? `${names.get(m.clientId)} (Contact #${m.clientId})`
            : `Contact #${m.clientId}`;
          return [
            `**${i + 1}. ${who}** — Score: ${m.score}/${m.maxScore} (${pct}%) — Profile #${m.profileId}`,
            m.matches.length ? `  Matches: ${m.matches.join(", ")}` : null,
            m.mismatches.length ? `  Mismatches: ${m.mismatches.join(", ")}` : null,
          ].filter(Boolean).join("\n");
        });

        return textResult(header + matchLines.join("\n\n"));
      } catch (err) {
        return errorResult("Property matching", err);
      }
    },
  );
  // ── match_properties_to_contact ─────────────────────────────────

  server.tool(
    "match_properties_to_contact",
    `Reverse matching: find properties that fit a contact's search profiles.

The counterpart to match_contacts_to_property. Use it for "Which of our
listings fit Herr Weber?" or before calling a buyer.

Logic:
1. Loads the contact's active search profiles (or one specific profile)
2. Pre-filters properties via the API on marketing type, price/rent,
   rooms and living space (single property type too, when the profile
   names exactly one)
3. Scores every candidate on type, city, price/rent, rooms, space,
   property type and features (balcony, lift, garden, kitchen, cellar,
   rented)
4. Returns the top 20 properties with score and match/mismatch details

Tip: pass status with the IDs of your "on the market" statuses
(get_property_statuses) so sold or reserved listings are left out.
Scores are a shortlist for the agent to review, not an automatic decision.`,
    {
      contact_id: z.number()
        .describe("Contact whose search profiles should be matched"),
      search_profile_id: z.number().optional()
        .describe("Only use this search profile (default: all active profiles of the contact)"),
      status: z.string().optional()
        .describe("Comma-separated property status IDs to consider (use get_property_statuses)"),
      max_properties: z.number().optional()
        .describe("Max candidate properties to fetch per profile (default: 300)"),
    },
    async (args) => {
      try {
        const profilesRes = await client.get<PropstackPaginatedResponse<PropstackSearchProfile>>(
          "/saved_queries",
          { params: { client: args.contact_id, per: 100 } },
        );
        let profiles = (profilesRes.data ?? []).filter((sp) => sp.active);
        if (args.search_profile_id !== undefined) {
          profiles = (profilesRes.data ?? []).filter((sp) => sp.id === args.search_profile_id);
          if (profiles.length === 0) {
            return textResult(
              `Search profile ${args.search_profile_id} not found for contact ${args.contact_id}.`,
            );
          }
        }
        if (profiles.length === 0) {
          return textResult(
            `Contact ${args.contact_id} has no active search profiles. ` +
            `Create one with create_search_profile first.`,
          );
        }

        const maxProperties = args.max_properties ?? 300;
        const best = new Map<number, { property: PropstackProperty; profileId: number; result: ProfileScore }>();
        let candidatesChecked = 0;

        for (const sp of profiles) {
          const params: Record<string, string | number | boolean | undefined> = {
            with_meta: 1,
            // Without expand the list omits rs_type and the feature flags.
            expand: 1,
            per_page: 100,
            marketing_type: sp.marketing_type ?? undefined,
            price_from: sp.price ?? undefined,
            price_to: sp.price_to ?? undefined,
            base_rent_from: sp.base_rent ?? undefined,
            base_rent_to: sp.base_rent_to ?? undefined,
            number_of_rooms_from: sp.number_of_rooms ?? undefined,
            number_of_rooms_to: sp.number_of_rooms_to ?? undefined,
            living_space_from: sp.living_space ?? undefined,
            living_space_to: sp.living_space_to ?? undefined,
            rs_type: sp.rs_types?.length === 1 ? sp.rs_types[0] : undefined,
            status: args.status,
          };

          const candidates: PropstackProperty[] = [];
          let page = 1;
          while (candidates.length < maxProperties) {
            const res = await client.get<PropstackPaginatedResponse<PropstackProperty>>(
              "/units",
              { params: { ...params, page } },
            );
            const batch = res.data ?? [];
            candidates.push(...batch);
            const total = res.meta?.total_count ?? 0;
            if (batch.length === 0 || candidates.length >= total) break;
            page++;
          }
          candidatesChecked += candidates.length;

          for (const property of candidates.slice(0, maxProperties)) {
            const result = scoreProfileAgainstProperty(sp, property);
            if (result.score === 0) continue;
            const prev = best.get(property.id);
            const ratio = result.maxScore > 0 ? result.score / result.maxScore : 0;
            const prevRatio = prev && prev.result.maxScore > 0 ? prev.result.score / prev.result.maxScore : -1;
            if (!prev || ratio > prevRatio) {
              best.set(property.id, { property, profileId: sp.id, result });
            }
          }
        }

        const ranked = [...best.values()].sort((a, b) => {
          const ra = a.result.maxScore > 0 ? a.result.score / a.result.maxScore : 0;
          const rb = b.result.maxScore > 0 ? b.result.score / b.result.maxScore : 0;
          return rb - ra || b.result.score - a.result.score || a.result.mismatches.length - b.result.mismatches.length;
        });
        const top = ranked.slice(0, 20);

        if (top.length === 0) {
          return textResult(
            `No matching properties found for contact ${args.contact_id} ` +
            `(${profiles.length} search profile(s), ${candidatesChecked} candidate properties checked).`,
          );
        }

        const header = [
          `# Matching Properties for Contact #${args.contact_id}`,
          `Search profiles used: ${profiles.map((sp) => `#${sp.id}`).join(", ")}`,
          "",
          `Found **${ranked.length}** matching properties out of ${candidatesChecked} candidates (showing top ${top.length}):`,
          "",
        ].join("\n");

        const lines = top.map(({ property: p, profileId, result: m }, i) => {
          const pct = m.maxScore > 0 ? Math.round((m.score / m.maxScore) * 100) : 0;
          const price = p.price ? fmtPrice(p.price) : p.base_rent ? `${fmtPrice(p.base_rent)} rent` : "no price";
          return [
            `**${i + 1}. ${fmt(p.title, "Untitled")}** (ID: ${p.id}) — Score: ${m.score}/${m.maxScore} (${pct}%) — Profile #${profileId}`,
            `  ${fmt(p.city, "?")} · ${price} · ${fmt(p.number_of_rooms)} rooms · ${fmtArea(p.living_space)}`,
            m.matches.length ? `  Matches: ${m.matches.join(", ")}` : null,
            m.mismatches.length ? `  Mismatches: ${m.mismatches.join(", ")}` : null,
          ].filter(Boolean).join("\n");
        });

        return textResult(header + lines.join("\n\n"));
      } catch (err) {
        return errorResult("Property matching", err);
      }
    },
  );
}
