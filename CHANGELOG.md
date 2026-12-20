# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.9.0] — 2026-12-16

### Added
- `create_acquisition_lead`: turns a price-cut listing found elsewhere
  (CASAFARI, ImmoScout24, ...) into an acquisition lead in one call. Checks
  for duplicates first by the listing URL, stored in a property custom field
  (default `source_url`, exact match via `cf_<name>` + `exact=1`, archived
  properties included); a known URL returns `skipped_duplicate` with the
  existing ID and creates nothing. Otherwise it creates the property (BUY,
  the account's "Akquise" status, title "Akquise: <Straße Nr>, <Ort> (−X %)"),
  a German price-history note and the to-do "Eigentümer kontaktieren". If the
  note or the to-do fails, the result is `partial_failure` and names what
  exists and what is missing. New optional setting `PROPSTACK_SOURCE_URL_FIELD`.

## [1.8.1] — 2026-12-12

### Security
- Bumped `@modelcontextprotocol/sdk`, `zod` and `vitest` to their latest
  versions. Fixes 5 high-severity advisories in runtime dependencies
  (GHSA-22jm-h49p-29qw, GHSA-46jr-4wx8-v453, GHSA-6qxp-vccf-f47h,
  GHSA-f897-62hf-6gxq, GHSA-mrhx-c7xc-m3w5). `npm audit`: 0 vulnerabilities.

### Changed
- Every tool now declares all four MCP annotation hints. Added
  `idempotentHint` (true for reads, `update_*` and `delete_*`).
- `send_email` is marked `destructiveHint: true`: a sent email cannot be
  taken back, so clients ask before sending. It is also left out in
  `PROPSTACK_READONLY` mode, as before.

## [1.8.0] — 2026-12-09

### Added
- `search_activities` filters by period: `starts_at_from` / `starts_at_to`
  (the activity's own date) and `original_created_at_from` /
  `original_created_at_to` (when it was entered). A plain date such as
  `2026-11-01` is read as German time.
- `search_activities` has `count_only`: it returns the number of matching
  activities and no entries. "How many notes in November" is now one call
  instead of paging through the feed.
- `search_activities` filters by `creator_id`, the user who created the
  activity.

### Fixed
- `search_activities` showed neither contact nor property for an entry. It
  now prints the linked contacts, properties and projects with names and IDs.
- `search_activities` now says when a result is longer than the 10,000
  entries Propstack lets you page through.

## [1.7.0] — 2026-12-09

### Added
- `get_document_content` reads what a document stored in Propstack says. The
  server downloads the file itself and returns PDF text page by page, images
  as images and plain text as text. Until now `list_documents` only gave the
  assistant a signed link, which most assistants cannot open. Scanned PDFs
  without a text layer and Word or Excel files are not read; the reply says
  so. It is a read tool, so it works with `PROPSTACK_READONLY`; switch it off
  with `PROPSTACK_DISABLED_TOOLS=get_document_content`.

## [1.6.0] — 2026-12-09

### Added
- `smart_lead_intake` accepts `deal_stage_id` (and `deal_pipeline_id`) to
  choose the stage of the deal it creates.
- `match_contacts_to_property` shows contact names next to the contact IDs.

### Fixed
- `smart_lead_intake` created a duplicate contact when a known person wrote
  from a new email address. It searched with email and phone in one request,
  which only finds contacts that match both. It now searches by email, then
  by phone in each number format, and reuses the first match.
- `smart_lead_intake` overwrote name, email, source and broker of a contact
  it found. It now fills only empty fields and reports a differing name or
  email instead of replacing it.
- `smart_lead_intake` filed every lead in the first pipeline of the account,
  usually the owner pipeline ("Neuer Eigentümer-Lead"). It now uses the buyer
  pipeline for a sale and the tenant pipeline for a rental, and creates no
  deal (and says so) when it cannot tell the pipelines apart.
- `smart_lead_intake` sometimes reported "Dieser Deal existiert bereits" and
  left a deal without a stage: the follow-up task links contact and property,
  which makes Propstack create a deal on its own, and that raced the deal
  request. The deal is now created first. A deal that already exists is
  reported as kept, not as a failure.
- `match_contacts_to_property` and `match_properties_to_contact` ignored
  feature criteria (lift, balcony, garden, kitchen, cellar, rented), so a
  flat without a lift scored 100% for a profile that requires one. The
  property is now read in the shape that carries these flags (`new=1`,
  `expand=1` for lists; the list also lacked `rs_type`), yes/no values are
  read in every shape Propstack uses, and a required feature the property
  does not record counts against the score with a note to check it.
- `create_property` and `update_property` failed with "unknown attribute
  'status' for Property" whenever `status` was given. The value is now sent
  as `property_status_id`, and the reply says so if Propstack did not apply
  it.
- `list_events` showed "Property: Untitled" because events come back without
  the property title. Titles are now looked up with one property search.
- `create_deal` and `create_search_profile` replied with "Contact #? →
  Property #?" and "Contact: none, Active: no", because Propstack returns
  little more than the new ID. The replies now show what was sent.

## [1.5.0] — 2026-12-05

### Added
- `list_email_templates` and `get_email_template`: list and read Propstack
  Textbausteine (email templates) through the documented V2 endpoints
  `GET /v2/snippets` (optional `for_broker`) and `GET /v2/snippets/{id}`.
  Their IDs are the `snippet_id` that `send_email` needs.

### Fixed
- `list_activity_types` said that "message" activity types are email
  templates for `send_email`. They are not: Propstack refuses them as
  `snippet_id` ("fehlerhafter Textbaustein"). The description now says so;
  `send_email` asks for a Textbaustein ID instead.
- `send_email` explains Propstack's 400 for an invalid Textbaustein or a
  broker without a connected mailbox, and rejects invalid or empty
  recipient lists before calling the API.

## [1.4.0] — 2026-12-04

### Added
- `create_email_draft`: creates an email draft through `POST /v1/messages/drafts`
  in the Drafts folder of the given broker. Nothing is sent; the broker reviews
  and sends it in Propstack. Needs only the right "E-Mails: Entwurf erstellen",
  which cannot send. Plain-text body is converted to HTML; `snippet_id` is not
  offered (an unknown snippet returns `id: null` and creates nothing). A reply
  without a draft ID is reported as a failure.

### Fixed
- `send_email` and `create_email_draft` no longer retry after a network error
  or timeout. Before, a timed-out send could be repeated and the email sent
  twice. The tool now says the outcome is unknown and to check Propstack.
  Other requests keep the retry.
- `send_email` now says it sends immediately and points to `create_email_draft`.
  Note: `POST /v1/messages` always sends, even with `is_draft: true`.

## [1.3.3] — 2026-12-03

### Fixed
- `list_teams` called the undocumented `/teams` endpoint, which Propstack
  refuses for API keys that only have "Teams: Lesen". It now reads the
  documented `/departments` endpoint.
- `get_contact` asked Propstack for owned properties, relationships,
  sub-contacts and documents (`include`) but did not show them. They are now
  listed in the reply.
- `search_activities` sent its `type` filter as `type`, which Propstack
  ignores, so every kind of activity came back. It now sends `item_type` and
  drops entries of another type.
- Task replies showed the property address instead of its title: the title
  lookup from 1.3.2 expected a `{ data }` reply, but `/units` without
  `with_meta` returns a plain list. It now sends `with_meta=1` and accepts
  both shapes.

## [1.3.2] — 2026-12-03

### Fixed
- `get_task`, `create_task` and `update_task` showed linked properties as
  "Untitled": Propstack's `include=units` returns them without a title. The
  titles are now looked up in one property search (address or unit ID as
  fallback).

## [1.3.1] — 2026-12-03

### Fixed
- **Phone numbers were lost** on `create_contact`, `update_contact` and
  `smart_lead_intake`: the tools sent `phone`, which Propstack ignores on
  write without an error. The tools now accept `home_phone`, `home_cell`,
  `office_phone` and `office_cell`; `phone` stays as a shortcut and is saved
  as `home_cell` for German mobile numbers (015x/016x/017x), otherwise as
  `home_phone`.
- **Empty replies after a write** ("Unnamed", "Untitled", "none"): Propstack's
  V1 write endpoints return only `{ ok, id }`. `create_contact`,
  `update_contact`, `create_property`, `update_property`, `create_task` and
  `update_task` now read the record back and show what was saved; if that
  read fails they report the ID. `create_tag` shows the name it was given.

## [1.3.0] — 2026-11-30

### Added
- **Remote mode (Streamable HTTP)**: `--http` or `MCP_TRANSPORT=http` serves
  the same tools at `/mcp`, so claude.ai on the web and mobile, ChatGPT and
  n8n can connect to a hosted server. Stateless; `/health` endpoint; one log
  line per request with method, tool name, status and duration (never
  arguments).
- **Bearer-token authentication** for remote mode (`MCP_AUTH_TOKEN`, several
  tokens for rotation, constant-time check). The server refuses to start in
  HTTP mode without a token unless `MCP_ALLOW_NO_AUTH=true`.
- **`MCP_ALLOWED_HOSTS`** for DNS-rebinding protection and **`MCP_MAX_BODY_MB`**
  (default 25) for uploads.
- **Tool limits** for stdio and HTTP: `PROPSTACK_READONLY=true`,
  `PROPSTACK_TOOLS` (allowlist) and `PROPSTACK_DISABLED_TOOLS` (denylist).
  Unknown names are reported at startup.
- **MCP tool annotations** on every tool (`title`, `readOnlyHint`,
  `destructiveHint`, `openWorldHint`), so clients can ask before writes and
  deletes.
- **Dockerfile** and a **self-hosting stack** in `deploy/`: MCP server, n8n,
  Postgres and Caddy with automatic HTTPS, with a step-by-step guide.
- **CI** (build and tests on Node 18/20/22, Docker smoke test) and a workflow
  that publishes a Docker image to GHCR on version tags.
- **`delete_image`** — permanently deletes an image or floor plan. Destructive
  and irreversible; the tool description says so (#13).
- **`update_image`** can now set an image's `position` and mark it as a floor
  plan with `is_floorplan` (#13).
- **`list_inbound_emails`** — lists received emails, filterable by contact,
  property, project and broker. Returns subject, date and linked IDs only; no
  addresses, names or email text (#13).
- **`get_email`** — reads one email by activity ID, with an optional `fields`
  whitelist. The body is returned as plain text and capped in length (#13).

### Changed
- `src/index.ts` is split into `server.ts` (builds the server), `http.ts`,
  `config.ts` and `tool-policy.ts`. Tool modules are unchanged; stdio
  behaviour is unchanged.

### Notes
- `delete_image` and the `position` / `is_floorplan` options use the Propstack
  **API V2 (beta)**, because the V1 API does not document them. V2 accepts
  the same API key. All other
  tools, including title and visibility updates in `update_image`, stay on V1.
- Emails are read through the documented V1 activity endpoints
  (`GET /activities?item_type=message`, `GET /activities/:id`). Propstack
  documents no inbound-only filter, so `list_inbound_emails` drops sent emails
  after fetching each page; a page can hold fewer results than requested.

## [1.2.0] — 2026-10-15

### Added
- **German residential property fields** on `create_property` / `update_property`,
  shown in `get_property`: energy certificate (GEG: availability, rating type,
  efficiency class, thermal characteristics, validity dates, heating type,
  energy carrier), equipment (lift, cellar, balcony, garden, terrace, built-in
  kitchen, guest toilet, barrier-free, listed building), layout and condition,
  costs (Hausgeld/service charge, heating costs, deposit, parking), areas,
  `free_from`, `rented` and the long portal texts. Previously these fields were
  silently dropped by the server (#2, #3, #8). They are also accepted by the
  `fields` parameter of `search_properties`.
- **Image tools:** `list_property_images`, `upload_image`, `update_image`.
- **`match_properties_to_contact`** — reverse matching: which listings fit a
  contact's search profiles.

### Changed
- Matching now scores the profile's feature flags (balcony, lift, garden,
  built-in kitchen, cellar, rented). The tool description already promised this;
  the scoring is now shared by both matching tools.
- Propstack API failures are returned as MCP tool errors (`isError: true`), so
  clients can tell a failed call from a successful one (#9).
- README: ChatGPT / claude.ai section now states that these clients need a
  remote HTTPS server, with a warning against exposing the server unauthenticated.

## [1.1.0] — 2026-06-30

### Added
- **`fields` parameter (data minimization, Art. 25 DSGVO)** on `search_contacts`,
  `search_properties`, `search_deals`, and `full_contact_360`. When supplied, only
  the requested fields are returned (validated per entity; unknown names produce a
  clear error). Omitting it leaves the default output unchanged.
- **`custom_filters` parameter** on `search_contacts` and `search_properties` for
  filtering by agency-specific custom fields (maps to `cf_<name>` query params).
  This implements filtering that was previously documented but not wired up.
- **Data Protection (DSGVO) section** in the README (controller responsibility,
  LLM processing, Art. 22 note for `match_contacts_to_property`, data
  minimization, audit logging) plus an English pointer.
- **Per-request timeout** (30s, `AbortSignal`) in the HTTP client, with retry and
  a timeout-aware error message.
- **Test suite** (Vitest) covering the pure helper functions.

### Changed
- The server version reported to MCP clients is now read from `package.json`
  instead of a hardcoded value (was stale at `0.1.0`).
- Corrected the `repository`, `homepage`, and `bugs` URLs in `package.json`.

### Removed
- **`export_data`** — the bulk table-dump tool was removed. Dumping an entire
  table of raw records into an LLM context window has no practical use (it is
  expensive, exceeds the context window, and the model cannot act on thousands of
  unstructured rows). Full-portfolio scanning, when added, will use server-side
  aggregation tools (see `docs/v2-integration-plan.md`) that return computed
  summaries rather than raw dumps.
  > If you relied on `export_data`, use the Propstack API directly or the
  > forthcoming V2-backed reporting tools instead.

## [1.0.2]

- Initial published release: 49+ tools across contacts, properties, deals,
  search profiles, tasks, activities, email, documents, relationships, lookups,
  smart composites, and admin.
