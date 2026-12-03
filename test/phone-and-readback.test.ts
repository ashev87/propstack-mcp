import { describe, it, expect, vi } from "vitest";
import { isGermanMobile, mapPhoneShortcut, readBack } from "../src/tools/helpers.js";

describe("isGermanMobile", () => {
  it.each(["0172 / 333 44 55", "+49 160 1234567", "0049 171 2223344", "01512345678"])("%s is mobile", (n) => {
    expect(isGermanMobile(n)).toBe(true);
  });
  it.each(["+49 7131 555777", "07131 111001", "030 1208418", "+43 660 1234567", "089 123 456 78"])("%s is not mobile", (n) => {
    expect(isGermanMobile(n)).toBe(false);
  });
});

describe("mapPhoneShortcut", () => {
  it("drops phone, which Propstack ignores on write", () => {
    expect(mapPhoneShortcut({ phone: "+49 7131 555777", last_name: "Becker" }))
      .toEqual({ home_phone: "+49 7131 555777", last_name: "Becker" });
  });
  it("stores a mobile number as home_cell", () => {
    expect(mapPhoneShortcut({ phone: "0172 3334455" })).toEqual({ home_cell: "0172 3334455" });
  });
  it("never overwrites a field set explicitly", () => {
    expect(mapPhoneShortcut({ phone: "07131 1", home_phone: "07131 2" })).toEqual({ home_phone: "07131 2" });
  });
  it("leaves input without phone unchanged", () => {
    expect(mapPhoneShortcut({ office_cell: "0171 9" })).toEqual({ office_cell: "0171 9" });
  });
});

describe("readBack", () => {
  it("fetches the record when the write only returned { ok, id }", async () => {
    const fetch = vi.fn().mockResolvedValue({ id: 5, last_name: "Maier" });
    expect(await readBack({ ok: true, id: 5 }, "last_name", fetch)).toEqual({ record: { id: 5, last_name: "Maier" }, id: 5 });
    expect(fetch).toHaveBeenCalledWith(5);
  });
  it("uses a full response as is", async () => {
    const fetch = vi.fn();
    const full = { id: 7, title: "x" };
    expect(await readBack(full, "title", fetch)).toEqual({ record: full, id: 7 });
    expect(fetch).not.toHaveBeenCalled();
  });
  it("falls back to the known ID for updates without a body", async () => {
    const fetch = vi.fn().mockResolvedValue({ id: 9, title: "t" });
    expect((await readBack(undefined, "title", fetch, 9)).record).toEqual({ id: 9, title: "t" });
  });
  it("reports the ID only when the read-back fails", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("404"));
    expect(await readBack({ ok: true, id: 3 }, "title", fetch)).toEqual({ record: null, id: 3 });
  });
});
