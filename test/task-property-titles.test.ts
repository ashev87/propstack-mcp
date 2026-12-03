import { describe, it, expect, vi } from "vitest";
import { unitLabel, withUnitTitles } from "../src/tools/tasks.js";
import type { PropstackClient } from "../src/propstack-client.js";
import type { PropstackTask } from "../src/types/propstack.js";

describe("unitLabel", () => {
  it("prefers the title, then the address, then the unit ID", () => {
    expect(unitLabel({ id: 1, title: "Wohnung Lindenstraße 4" })).toBe("Wohnung Lindenstraße 4");
    expect(unitLabel({ id: 1, street: "Lindenstraße", house_number: "4", zip_code: "74072", city: "Heilbronn" }))
      .toBe("Lindenstraße 4, 74072 Heilbronn");
    expect(unitLabel({ id: 1, unit_id: "HN-12" })).toBe("HN-12");
    expect(unitLabel({ id: 1 })).toBe("Untitled");
  });
});

describe("withUnitTitles", () => {
  const task = { id: 9, title: "Notiz", units: [{ id: 5 }, { id: 6, title: "Haus" }] } as unknown as PropstackTask;

  it("looks up only the properties without a title, in one request", async () => {
    const get = vi.fn().mockResolvedValue({ data: [{ id: 5, title: "Wohnung Lindenstraße 4" }] });
    const out = await withUnitTitles({ get } as unknown as PropstackClient, task);
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith("/units", { params: { property_ids: [5], per_page: 1, with_meta: 1 } });
    expect(out.units?.map((u) => u.title)).toEqual(["Wohnung Lindenstraße 4", "Haus"]);
  });

  it("also reads a plain array reply (Propstack without with_meta)", async () => {
    const get = vi.fn().mockResolvedValue([{ id: 5, title: "Wohnung Lindenstraße 4" }]);
    const out = await withUnitTitles({ get } as unknown as PropstackClient, task);
    expect(out.units?.map((u) => u.title)).toEqual(["Wohnung Lindenstraße 4", "Haus"]);
  });

  it("returns the task unchanged if the lookup fails", async () => {
    const get = vi.fn().mockRejectedValue(new Error("403"));
    expect(await withUnitTitles({ get } as unknown as PropstackClient, task)).toBe(task);
  });

  it("makes no request when every property has a title", async () => {
    const get = vi.fn();
    const all = { id: 1, title: "x", units: [{ id: 6, title: "Haus" }] } as unknown as PropstackTask;
    await withUnitTitles({ get } as unknown as PropstackClient, all);
    expect(get).not.toHaveBeenCalled();
  });
});
