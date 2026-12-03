import { describe, it, expect } from "vitest";
// @ts-expect-error plain .mjs scripts without type declarations
import { unreleasedSection, bumpFor } from "../scripts/release-plan.mjs";
// @ts-expect-error plain .mjs scripts without type declarations
import { releaseChangelog } from "../scripts/changelog-release.mjs";

const log = (unreleased: string) =>
  `# Changelog\n\n## [Unreleased]\n${unreleased}\n## [1.3.0] — 2026-11-30\n\n### Added\n- old\n`;

describe("release plan", () => {
  it("does not release when [Unreleased] is empty", () => {
    expect(bumpFor(unreleasedSection(log("\n")))).toBe("");
  });
  it("releases a patch for fixes", () => {
    expect(bumpFor(unreleasedSection(log("\n### Fixed\n- phone numbers\n")))).toBe("patch");
  });
  it("releases a minor for additions, ignoring older sections", () => {
    expect(bumpFor(unreleasedSection(log("\n### Added\n- new tool\n### Fixed\n- x\n")))).toBe("minor");
    expect(bumpFor(unreleasedSection(log("\n### Changed\n- y\n")))).toBe("patch");
  });
  it("releases a major for breaking changes", () => {
    expect(bumpFor(unreleasedSection(log("\n### Breaking\n- removed tool\n")))).toBe("major");
  });
});

describe("releaseChangelog", () => {
  it("moves the entries under the new version and keeps an empty [Unreleased]", () => {
    const out = releaseChangelog(log("\n### Fixed\n- phone\n"), "1.3.1", "2026-12-03");
    expect(out).toContain("## [Unreleased]\n\n## [1.3.1] — 2026-12-03\n\n### Fixed\n- phone");
    expect(unreleasedSection(out)).toBe("");
  });
  it("refuses a version that is already in the changelog", () => {
    expect(() => releaseChangelog(log("\n- x\n"), "1.3.0", "2026-12-03")).toThrow();
  });
});
