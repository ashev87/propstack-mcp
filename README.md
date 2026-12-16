# Propstack MCP Server

Connect AI assistants (Claude, ChatGPT) to your Propstack real estate CRM.

> **Verbinden Sie KI-Assistenten mit Ihrem Propstack-CRM** — Kontakte verwalten, Objekte durchsuchen, Deals pflegen, Besichtigungen planen und Suchprofile erstellen, alles per Sprache oder Chat.

## What you can do / Was Sie damit machen koennen

- **Contact management** — search, create, update, and tag contacts with GDPR tracking
- **Property search & management** — filter by price, rooms, area, status; create and update listings
- **Deal pipeline** — create deals, move through stages, track win/loss rates
- **Buyer matching** — create search profiles from natural language ("3-Zimmer in Berlin, bis 400k, mit Balkon") and auto-match to new listings
- **Task & calendar** — log call notes, set follow-up reminders, schedule viewings
- **Email** — send templated emails linked to contacts and properties
- **360-degree contact view** — get a complete briefing before every call
- **Pipeline dashboards** — deal counts and values per stage, stale deal alerts
- **Lead intake** — one-call workflow: dedup, create contact, log notes, create deal, set reminder

> **Data protection (DSGVO):** Using this server sends personal data from your Propstack CRM into the LLM you connect (Claude, ChatGPT, …). You — the Propstack customer — remain the data controller. See [Datenschutz (DSGVO)](#datenschutz-dsgvo) for responsibility, legal basis, the `fields` data-minimization parameter, and notes on automated decisions.

## Quick Start

### 1. Set your API key

```bash
export PROPSTACK_API_KEY=your_api_key_here
```

### 2a. Claude Desktop

Add to your Claude Desktop config (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "propstack": {
      "command": "npx",
      "args": ["-y", "propstack-mcp-server"],
      "env": {
        "PROPSTACK_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### 2b. Claude Code (CLI)

Add to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "propstack": {
      "command": "npx",
      "args": ["-y", "propstack-mcp-server"],
      "env": {
        "PROPSTACK_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### 2c. claude.ai (web / mobile), ChatGPT and n8n: remote mode

Clients in the cloud cannot start a local `npx` command. They connect to a
**remote** MCP server over HTTPS. Since v1.3.0 this server has a remote mode
(Streamable HTTP) with token authentication:

```bash
export PROPSTACK_API_KEY=your_api_key_here
export MCP_AUTH_TOKEN=$(openssl rand -hex 32)
npx -y propstack-mcp-server --http --port 3000
# → http://127.0.0.1:3000/mcp   (health check: /health)
```

Put it behind HTTPS and add `https://your-domain/mcp` as a custom connector in
Claude, with the request header `Authorization: Bearer <MCP_AUTH_TOKEN>`. It
then works in Claude on the web, desktop and **mobile**.

**Self-hosting for teams:** [`deploy/`](deploy/README.md) runs the MCP server,
n8n and automatic HTTPS (Caddy) on one server with a single
`docker compose up -d`. See [Self-hosting](#self-hosting-for-teams) below.

The HTTP mode refuses to start without `MCP_AUTH_TOKEN`: anyone with the URL
would otherwise get full read/write access to your CRM. **Do not** put the
stdio server behind an unauthenticated stdio-to-HTTP bridge or an open tunnel
for the same reason.

### 2d. Cursor IDE

1. Open **Settings** (Ctrl+,) → search "MCP"
2. Edit **MCP Servers** JSON, or add `mcp.json` in project root / `.cursor/`

**Option A — local project** (after `npm run build`):

```json
{
  "mcpServers": {
    "propstack": {
      "command": "node",
      "args": ["./dist/index.js"],
      "cwd": "C:/Users/you/path/to/propstack_mcp",
      "env": {
        "PROPSTACK_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

Or use `.env` in project root — the server loads it automatically; you can omit the `env` block.

**Option B — npx** (published package or `npx` from local):

```json
{
  "mcpServers": {
    "propstack": {
      "command": "npx",
      "args": ["-y", "propstack-mcp-server"],
      "env": {
        "PROPSTACK_API_KEY": "your_api_key_here"
      }
    }
  }
}
```

### 2e. Run directly

```bash
npm install propstack-mcp-server
PROPSTACK_API_KEY=your_key npx propstack-mcp-server
```

## API Key / API-Schluessel

Get your Propstack API key:

1. Log in to [crm.propstack.de](https://crm.propstack.de)
2. Go to **Verwaltung > API-Schluessel** (Administration > API Keys)
3. Create or copy your V1 API key

> **Hinweis:** Der API-Schluessel bestimmt die Berechtigungen. Stellen Sie sicher, dass Lese- und Schreibzugriff fuer die benoetigten Endpunkte aktiviert ist.

`delete_image` and the `position` / `is_floorplan` options of `update_image` use the Propstack **API V2 (beta)**, because the V1 API does not document these operations. V2 accepts the same API key; all other tools use V1.

## Available Tools (64)

### Contacts (Kontakte)

| Tool | Description |
|---|---|
| `search_contacts` | Search and filter contacts by name, email, phone, status, tags, broker, GDPR status, custom fields |
| `get_contact` | Get full details of a single contact with related data |
| `create_contact` | Create a new contact (auto-dedup by email) |
| `update_contact` | Update contact details, tags, GDPR status, broker assignment |
| `delete_contact` | Soft-delete a contact (30-day recycle bin) |
| `get_contact_sources` | List lead sources (ImmoScout24, Website, Empfehlung, etc.) |
| `search_contacts_by_phone` | Look up a contact by phone number (formatting-insensitive) |

### Properties (Objekte)

| Tool | Description |
|---|---|
| `search_properties` | Search properties with 11 range filters, 17 sort fields, custom-field filters |
| `get_property` | Get full property details including media, custom fields, energy certificate, equipment, layout, cost, and marketing fields |
| `create_property` | Create a new property listing, including German residential exposé fields (energy certificate, equipment, costs) |
| `update_property` | Update price, status, description, broker assignment, and German residential exposé fields |
| `get_property_statuses` | List property statuses (Verfuegbar, Reserviert, Verkauft, etc.) |

### Tasks (Aufgaben & Notizen)

| Tool | Description |
|---|---|
| `create_task` | Create a note, to-do, appointment, or cancellation (polymorphic) |
| `update_task` | Mark done, reschedule, update notes |
| `get_task` | Get task details with linked contacts, properties, projects |

### Deals (Pipeline)

| Tool | Description |
|---|---|
| `search_deals` | Search deals by stage, pipeline, category, broker, feeling score |
| `create_deal` | Link a contact to a property at a pipeline stage |
| `update_deal` | Move deal through pipeline stages, update price/notes |

### Search Profiles (Suchprofile)

| Tool | Description |
|---|---|
| `list_search_profiles` | List what buyers/renters are looking for |
| `create_search_profile` | Capture buyer criteria from natural language |
| `update_search_profile` | Adjust budget, cities, room count, features |
| `delete_search_profile` | Remove a search profile |

### Projects (Projekte)

| Tool | Description |
|---|---|
| `list_projects` | List development projects with unit counts |
| `get_project` | Get project details with all units, media, documents |

### Activities & Events (Aktivitaeten & Termine)

| Tool | Description |
|---|---|
| `search_activities` | Activity timeline for a contact, property, or project; filter by type, user and period; `count_only` returns just the number ("how many notes in November") |
| `list_events` | Calendar events — viewings, meetings, filtered by date/state |

### Emails (E-Mails)

| Tool | Description |
|---|---|
| `send_email` | Send email using a Propstack Textbaustein (`snippet_id`) — sends immediately; needs a connected mailbox |
| `create_email_draft` | Create a draft in a broker's Drafts folder (not sent); right "E-Mails: Entwurf erstellen" |
| `list_email_templates` | List Textbausteine (email templates) — their IDs are `send_email`'s `snippet_id`; optional `for_broker` (API V2) |
| `get_email_template` | Read one Textbaustein: name, subject, text (API V2) |
| `update_email` | Mark read/archived, categorize, link to CRM records |
| `list_inbound_emails` | List received emails by contact, property, project or broker (subject, date and linked IDs only) |
| `get_email` | Read one email by activity ID; optional `fields` whitelist, body as plain text |

### Documents (Dokumente)

| Tool | Description |
|---|---|
| `list_documents` | List files attached to a property, project, or contact |
| `get_document_content` | Read what a stored document says: PDF text page by page, images as images, plain text. No OCR for scans; Word and Excel files are not read |
| `upload_document` | Upload a document (base64 data URI) |

### Images (Bilder)

| Tool | Description |
|---|---|
| `list_property_images` | List a property's images and floor plans in portal order (IDs, titles, flags) |
| `upload_image` | Upload an image to a property or project (base64 data URI, portal visibility) |
| `update_image` | Change an image's title (incl. `title_de` / `title_en`), portal visibility, position or floor-plan flag (position / floor plan: API V2) |
| `delete_image` | **Destructive:** permanently delete an image or floor plan; cannot be undone (API V2) |

### Relationships (Beziehungen)

| Tool | Description |
|---|---|
| `create_ownership` | Link a contact as property owner (Eigentuemer) |
| `create_partnership` | Link a contact as buyer, tenant, etc. (Kaeufer, Mieter) |

### Lookups (Konfiguration)

| Tool | Description |
|---|---|
| `list_pipelines` | Get deal pipelines with stages (IDs, names, positions) |
| `get_pipeline` | Get a single pipeline with stage details |
| `list_tags` | List tags/groups (Merkmale) — filter contacts by group IDs |
| `create_tag` | Create a new tag for contacts, properties, or activities |
| `list_activity_types` | List note/todo/event templates for create_task |
| `list_contact_statuses` | List contact statuses for search/assign |
| `list_reservation_reasons` | List deal cancellation reasons |
| `list_custom_fields` | Discover custom field definitions (names, types, options) |
| `list_users` | List all brokers/agents with contact info |
| `list_teams` | List teams/departments with member assignments |
| `list_locations` | List geographic areas (Geolagen) for location matching |

### Smart Composites (Intelligente Workflows)

| Tool | Description |
|---|---|
| `full_contact_360` | Complete contact dossier — info, search profiles, deals, activity |
| `property_performance_report` | Days on market, inquiry count, pipeline breakdown, activity summary |
| `pipeline_summary` | Deals per stage, total values, stale deals needing attention |
| `smart_lead_intake` | Full lead workflow: dedup, create/update, log notes, deal, reminder |
| `create_acquisition_lead` | Price-cut listing found elsewhere (CASAFARI, ImmoScout24, …) → acquisition lead: duplicate check by source URL, property in "Akquise" status, German price-history note, "Eigentümer kontaktieren" to-do. [Setup](#acquisition-leads--akquise-leads) |
| `match_contacts_to_property` | Find buyers whose search profiles match a property |
| `match_properties_to_contact` | Reverse matching: find properties that fit a contact's search profiles |

### Admin (Verwaltung)

| Tool | Description |
|---|---|
| `list_webhooks` | List all configured webhook subscriptions |
| `create_webhook` | Subscribe to CRM events (CLIENT_CREATED, PROPERTY_UPDATED, etc.) |
| `delete_webhook` | Remove a webhook subscription |
| `get_contact_favorites` | Get properties a contact has favorited |

### Acquisition leads / Akquise-Leads

`create_acquisition_lead` turns a price-cut listing into an acquisition lead
in one call. One-time setup in Propstack:

1. **Custom field for the listing URL.** Verwaltung → Custom Felder →
   Objekte: create a **Text** (String) field named `source_url`. The tool
   stores the listing URL there and checks it first: Propstack filters custom
   fields with `cf_source_url=<url>&exact=1`, an exact, case-sensitive match on
   the whole value (documented for URLs). Archived properties count too.
   Another field name? Set `PROPSTACK_SOURCE_URL_FIELD=<name>`. Without the
   field the tool creates nothing and says what is missing.
2. **Property status "Akquise".** The tool picks the one status whose name
   contains Akquise/Acquisition (`get_property_statuses`). None or several:
   it stops and asks for `status_id`.

Running the same list twice is safe: known URLs come back as
`skipped_duplicate` with the existing property ID. If the note or the to-do
fails after the property was created, the result says `partial_failure`
and lists what exists and what is missing.

> **Du:** Lege diese drei Preissenkungen aus CASAFARI als Akquise-Leads an: …
>
> **KI:** *ruft `create_acquisition_lead` dreimal auf* — 3 Objekte im Status Akquise angelegt, je mit Preishistorie und Aufgabe „Eigentümer kontaktieren" (fällig übermorgen).

## Self-hosting for teams

### Remote mode settings

| Variable / flag | Default | What it does |
|---|---|---|
| `--http` / `MCP_TRANSPORT=http` | stdio | Serve Streamable HTTP instead of stdio |
| `--port` / `PORT` | `3000` | HTTP port |
| `--host` / `HOST` | `127.0.0.1` | Bind address (`0.0.0.0` in Docker) |
| `MCP_PATH` | `/mcp` | Endpoint path |
| `MCP_AUTH_TOKEN` | required | Bearer token(s); comma-separated to rotate without downtime; at least 24 characters |
| `MCP_ALLOW_NO_AUTH` | `false` | Run without a token, only behind your own authentication |
| `MCP_ALLOWED_HOSTS` | none | Allowed `Host` headers, comma-separated (DNS-rebinding protection) |
| `MCP_MAX_BODY_MB` | `25` | Request size limit (image and document uploads are base64) |

The HTTP mode is stateless: every request gets a fresh server, so restarts
lose nothing and several instances can run behind a load balancer. Each
request is logged with method, tool name, status and duration, never with
arguments or results.

### Docker

```bash
docker build -t propstack-mcp .
docker run -p 3000:3000 -e PROPSTACK_API_KEY=... -e MCP_AUTH_TOKEN=... propstack-mcp
```

[`deploy/`](deploy/README.md) has a complete Compose stack (MCP server + n8n +
Postgres + Caddy with Let's Encrypt) and a step-by-step guide.

### Limiting tools

Works in both stdio and HTTP mode:

| Variable | Effect |
|---|---|
| `PROPSTACK_READONLY=true` | Only read tools (search, get, list, match, reports). No create, update, send, upload or delete |
| `PROPSTACK_TOOLS=a,b,c` | Only these tools |
| `PROPSTACK_DISABLED_TOOLS=x,y` | Never these tools, e.g. `delete_contact,send_email` |
| `PROPSTACK_SOURCE_URL_FIELD` | Property custom field that holds the listing URL for `create_acquisition_lead` (default `source_url`) |

A common team setup: Claude gets a **read-only** connector, and writes go
through a few fixed n8n workflows that check the data and log every run.

Every tool now carries MCP annotations (`title`, `readOnlyHint`,
`destructiveHint`), so clients like Claude can ask before write and delete calls.

## Example Conversations / Beispiel-Konversationen

### Morning Briefing / Morgen-Briefing

> **You:** What's on my calendar today?
>
> **AI:** *calls `list_events` with today's date range* — You have 3 viewings scheduled...

> **Du:** Gibt es neue Leads seit gestern?
>
> **KI:** *ruft `search_contacts` mit created_at_from=gestern auf* — 5 neue Kontakte...

### Lead Intake / Leaderfassung

> **You:** I just got off the phone with Maria Schmidt, +49 157 1234 5678. She's looking for a 3-room apartment in Berlin, budget 300-400k, must have a balcony. She found us on ImmoScout.
>
> **AI:** *calls `smart_lead_intake`* — Contact created (ID: 4521), call note logged, follow-up reminder set for tomorrow 9:00. Would you like me to create a search profile for her criteria?

### Property Matching / Objekt-Matching

> **Du:** Wir haben ein neues Listing: 3-Zimmer-Wohnung in Charlottenburg, 385.000 EUR. Wer kommt als Kaeufer in Frage?
>
> **KI:** *ruft `match_contacts_to_property` auf* — 12 passende Suchprofile gefunden. Top 3: Herr Weber (Score 95%), Frau Mueller (Score 88%), Herr Kim (Score 85%)...

### Pipeline Review

> **You:** How's our sales pipeline looking? Any stale deals?
>
> **AI:** *calls `pipeline_summary`* — 47 active deals, total value 12.3M EUR. 5 deals haven't been updated in 14+ days...

### Pre-Call Briefing / Vor dem Anruf

> **Du:** Gib mir alles ueber Kontakt 3847 — ich rufe gleich an.
>
> **KI:** *ruft `full_contact_360` auf* — Herr Weber, Rating 3 Sterne, sucht 3-Zimmer in Berlin/Potsdam bis 400k. 2 aktive Deals, letzte Aktivitaet vor 3 Tagen...

## Datenschutz (DSGVO)

> **English summary:** Using this MCP server sends personal data from your Propstack CRM into whichever LLM you connect. You (the Propstack customer) are the data controller (Verantwortlicher) under Art. 4(7) GDPR — the tool author hosts and processes nothing. The German section below covers controller responsibility, the legal basis your LLM processing needs, the `fields` parameter for data minimization, automated-decision notes for `match_contacts_to_property`, and audit logging. These points apply to any LLM tool handling customer data; they are stated here because they are easy to overlook.

### Verantwortlichkeit

Dies ist ein quelloffenes Werkzeug (Open Source). Jeder Nutzer verbindet es über seinen eigenen API-Schluessel mit seinem eigenen Propstack-Konto. Der Server ist zustandslos, laeuft lokal beim jeweiligen Nutzer und speichert keine Daten. Es werden keine Daten durch den Autor des Werkzeugs gehostet oder verarbeitet. Der Propstack-Kunde, der dieses Werkzeug einsetzt, ist der **Verantwortliche** im Sinne von Art. 4 Nr. 7 DSGVO.

### Verarbeitung durch das LLM

Bei der Nutzung dieses Werkzeugs werden personenbezogene Daten (Namen, Adressen, Kontaktdaten sowie je nach Tool auch Finanz- bzw. Deal-Daten) in das Kontextfenster des jeweils verbundenen LLM (Claude, ChatGPT usw.) uebertragen. Dies stellt einen **Verarbeitungsvorgang** im Sinne von Art. 4 Nr. 2 DSGVO dar. Der Verantwortliche benoetigt hierfuer:

- eine **Rechtsgrundlage** nach Art. 6 DSGVO,
- eine entsprechende Angabe in der eigenen **Datenschutzerklaerung** (Transparenzpflichten nach Art. 13/14 DSGVO gegenueber den betroffenen Personen),
- gegebenenfalls einen **Auftragsverarbeitungsvertrag (AVV)** mit dem LLM-Anbieter.

Dies gilt fuer jedes LLM-gestuetzte Werkzeug, das Kundendaten verarbeitet, und ist nicht spezifisch fuer diesen MCP-Server — es wird hier dennoch ausdruecklich genannt, da es leicht uebersehen wird.

### Hinweis zu automatisierten Entscheidungen (`match_contacts_to_property`)

Das Tool `match_contacts_to_property` erzeugt einen Uebereinstimmungs-Score (Ranking) zwischen Kontakten und einem Objekt — zur Vorlage fuer eine menschliche Pruefung. Es ist als **Entscheidungsunterstuetzung** konzipiert, nicht als autonomer Entscheider: Der Makler prueft die Ergebnisse und handelt manuell. Dadurch faellt die Nutzung nicht unter Art. 22 DSGVO (der ausschliesslich automatisierte Entscheidungen mit rechtlicher oder aehnlich erheblicher Wirkung betrifft). Der Verantwortliche sollte jedoch sicherstellen, dass das Tool auch tatsaechlich so eingesetzt wird — also nicht ohne menschliche Pruefung in eine vollstaendig automatisierte Ansprache eingebunden wird.

### Datenminimierung (`fields`-Parameter)

Die Tools, die personenbezogene Daten in groesserem Umfang zurueckgeben — `search_contacts`, `search_properties`, `search_deals`, `full_contact_360` und `get_email` — unterstuetzen einen optionalen `fields`-Parameter. Damit lassen sich gezielt nur die benoetigten Felder abrufen (z. B. `["first_name", "last_name", "email"]`). Ohne `fields` bleibt das Verhalten unveraendert (alle Felder werden zurueckgegeben). Es wird empfohlen, dass Verantwortliche `fields` nutzen, um nur die fuer den jeweiligen Zweck erforderlichen Daten zu verarbeiten — im Sinne von **Datenschutz durch Technikgestaltung** (Art. 25 DSGVO).

`list_inbound_emails` gibt grundsaetzlich nur Betreff, Datum und verknuepfte IDs zurueck — keine Absenderadressen, keine Namen und keinen E-Mail-Text. Der Inhalt einer einzelnen E-Mail wird erst mit `get_email` abgerufen.

### Dokumentinhalte (`get_document_content`)

`list_documents` gibt nur Titel und Kennzeichen eines Dokuments zurueck. Erst `get_document_content` laedt die Datei und uebergibt ihren Inhalt an das LLM. Dokumente wie Mietvertraege, Selbstauskuenfte, WEG-Protokolle oder Grundbuchauszuege enthalten oft deutlich mehr personenbezogene Daten als die CRM-Felder — auch Daten Dritter (Miteigentuemer, Mieter). Der Verantwortliche sollte festlegen, welche Dokumentarten ueber das LLM gelesen werden duerfen. Wer das Tool nicht braucht, schaltet es mit `PROPSTACK_DISABLED_TOOLS=get_document_content` ab.

Der Server laedt die Datei ueber den signierten Link, den Propstack liefert, direkt in den Arbeitsspeicher und speichert sie nicht.

### Audit-Logging / Zugriffskontrolle

Protokollierung von Zugriffen und Zugriffskontrolle liegen in der Verantwortung des Verantwortlichen — etwa ueber die Berechtigungssteuerung von Propstack (API-Schluessel-Berechtigungen) oder ueber Protokollierung auf Client- bzw. Sitzungsebene. Im stdio-Modus laeuft der Server zustandslos und lokal beim jeweiligen Nutzer; eine solche Protokollierung ist dort nicht im Werkzeug selbst enthalten.

Im Remote-Modus (HTTP) schreibt der Server pro Anfrage eine Logzeile mit Methode, Tool-Name, Statuscode und Dauer, ohne Argumente oder Ergebnisse. Wer den Server selbst betreibt (z. B. mit `deploy/`), ist fuer diesen Server Verantwortlicher bzw. Auftragsverarbeiter und braucht gegebenenfalls einen eigenen AVV. Mit `PROPSTACK_READONLY` und `PROPSTACK_TOOLS` laesst sich der Zugriff auf das Noetige beschraenken (Art. 25 DSGVO).

## Development

```bash
git clone <repo-url>
cd propstack-mcp-server
npm install
npm run build    # tsc → dist/
npm start        # requires PROPSTACK_API_KEY
```

### Releasing

```bash
npm version minor          # or patch / major: bumps package.json and server.json, commits, tags
git push --follow-tags     # the tag starts .github/workflows/release.yml
```

The release workflow checks that the tag matches both files, builds and tests,
publishes to npm through trusted publishing (no npm token in the repo),
publishes `server.json` to the MCP registry and creates a GitHub release with
the CHANGELOG section. `docker-publish.yml` pushes the Docker image to GHCR.
Write the CHANGELOG entry before running `npm version`.

### Project Structure

```
src/
  index.ts                 # Entry point: picks stdio or HTTP
  server.ts                # Builds the MCP server and registers the tools
  http.ts                  # Streamable HTTP endpoint, bearer auth, /health
  config.ts                # Flags and environment variables
  tool-policy.ts           # Read-only mode, tool allow/deny lists, annotations
  propstack-client.ts      # HTTP client with auth, retry, error handling
  types/
    propstack.ts           # TypeScript interfaces for all API responses
  tools/
    helpers.ts             # Shared formatting utilities
    contacts.ts            # 7 contact tools
    properties.ts          # 5 property tools
    tasks.ts               # 3 task tools (polymorphic: note/todo/event/cancel)
    deals.ts               # 3 deal pipeline tools
    search-profiles.ts     # 4 search profile tools
    projects.ts            # 2 project tools
    activities.ts          # 2 activity/event tools
    emails.ts              # 4 email tools
    documents.ts           # 2 document tools
    relationships.ts       # 2 relationship tools (ownership/partnership)
    lookups.ts             # 8 lookup/config tools
    composites.ts          # 5 smart composite tools
    admin.ts               # 5 admin tools (webhooks, export, favorites)
```

## Maintainer & related / Betreuung und Weiterführendes

Built and maintained by Andriy Shevchenko, [SmartProcess Lab](https://smartprocesslab.de/immobilien?utm_source=github&utm_medium=readme&utm_campaign=propstack-mcp) (Berlin), a Propstack implementation partner. SmartProcess Lab sets up this server for brokerages and builds automations on top of it.

- **Setup help / Einrichtung und Automatisierung:** [smartprocesslab.de/immobilien](https://smartprocesslab.de/immobilien?utm_source=github&utm_medium=readme&utm_campaign=propstack-mcp)
- **Which tools work with Propstack? / Welche Tools passen zu Propstack?** [MaklerStack](https://maklerstack.eu) is our German-language directory of AI and PropTech tools for real estate agents, with prices read from the vendors' pages: [Propstack profile](https://maklerstack.eu/tool/propstack), [Maklersoftware im Vergleich](https://maklerstack.eu/kategorie/crm).
- **Official listing / Offizielle Erwähnung:** [Propstack documentation, MCP server](https://docs.propstack.de/integrationen/mcp-server)

## License

MIT

<a href="https://glama.ai/mcp/servers/@ashev87/propstack-mcp">
  <img width="380" height="200" src="https://glama.ai/mcp/servers/@ashev87/propstack-mcp/badge" />
</a>
