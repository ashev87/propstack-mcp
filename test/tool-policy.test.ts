import { describe, expect, it } from "vitest";
import { createServer } from "../src/server.js";
import { annotationsFor, isToolEnabled, OPEN_POLICY, policyFromEnv, toolKind } from "../src/tool-policy.js";

describe("toolKind", () => {
  it("classifies reads, writes and deletes", () => {
    expect(toolKind("search_contacts")).toBe("read");
    expect(toolKind("full_contact_360")).toBe("read");
    expect(toolKind("pipeline_summary")).toBe("read");
    expect(toolKind("match_contacts_to_property")).toBe("read");
    expect(toolKind("create_contact")).toBe("write");
    expect(toolKind("smart_lead_intake")).toBe("write");
    expect(toolKind("send_email")).toBe("destructive");
    expect(toolKind("delete_image")).toBe("destructive");
  });

  it("treats an unknown verb as a write, never as a read", () => {
    expect(toolKind("archive_everything")).toBe("write");
  });
});

describe("policyFromEnv / isToolEnabled", () => {
  it("is open by default", () => {
    const p = policyFromEnv({});
    expect(isToolEnabled("delete_contact", p)).toBe(true);
  });

  it("read-only mode drops writes and deletes", () => {
    const p = policyFromEnv({ PROPSTACK_READONLY: "true" });
    expect(isToolEnabled("get_contact", p)).toBe(true);
    expect(isToolEnabled("update_contact", p)).toBe(false);
    expect(isToolEnabled("delete_contact", p)).toBe(false);
  });

  it("applies allow and deny lists", () => {
    const p = policyFromEnv({ PROPSTACK_TOOLS: "search_contacts, create_task", PROPSTACK_DISABLED_TOOLS: "create_task" });
    expect(isToolEnabled("search_contacts", p)).toBe(true);
    expect(isToolEnabled("create_task", p)).toBe(false);
    expect(isToolEnabled("get_contact", p)).toBe(false);
  });
});

describe("createServer with a policy", () => {
  it("registers all tools with an open policy", () => {
    const { tools } = createServer({ apiKey: "", policy: OPEN_POLICY });
    expect(tools.registered.length).toBeGreaterThanOrEqual(60);
    expect(tools.skipped).toEqual([]);
  });

  it("registers only read tools in read-only mode", () => {
    const { tools } = createServer({ apiKey: "", policy: policyFromEnv({ PROPSTACK_READONLY: "1" }) });
    expect(tools.registered.length).toBeGreaterThan(20);
    expect(tools.registered.every((n) => toolKind(n) === "read")).toBe(true);
    expect(tools.skipped).toContain("create_contact");
    expect(tools.skipped).toContain("delete_image");
  });
});

describe("annotationsFor", () => {
  it("marks reads, writes and deletes", () => {
    expect(annotationsFor("get_contact")).toMatchObject({ title: "Get contact", readOnlyHint: true, destructiveHint: false });
    expect(annotationsFor("create_deal")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(annotationsFor("delete_webhook")).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(annotationsFor("send_email")).toMatchObject({ readOnlyHint: false, destructiveHint: true, idempotentHint: false });
  });

  it("sets idempotentHint for reads, updates and deletes only", () => {
    expect(annotationsFor("search_contacts").idempotentHint).toBe(true);
    expect(annotationsFor("update_deal").idempotentHint).toBe(true);
    expect(annotationsFor("delete_contact").idempotentHint).toBe(true);
    expect(annotationsFor("create_contact").idempotentHint).toBe(false);
    expect(annotationsFor("upload_image").idempotentHint).toBe(false);
    expect(annotationsFor("smart_lead_intake").idempotentHint).toBe(false);
  });

  it("declares all four hints as booleans on every registered tool", () => {
    const { tools } = createServer({ apiKey: "", policy: OPEN_POLICY });
    for (const name of tools.registered) {
      const a = annotationsFor(name);
      for (const hint of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
        expect(typeof a[hint], `${name}.${hint}`).toBe("boolean");
      }
    }
  });
});
