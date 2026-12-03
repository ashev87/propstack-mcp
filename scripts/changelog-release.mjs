// Moves the "## [Unreleased]" entries under a new version heading.
// Usage: node scripts/changelog-release.mjs 1.3.1 [2026-12-03]
import { readFileSync, writeFileSync } from "node:fs";

export function releaseChangelog(changelog, version, date) {
  if (!changelog.includes("## [Unreleased]")) throw new Error("CHANGELOG.md has no [Unreleased] section");
  if (changelog.includes(`## [${version}]`)) throw new Error(`CHANGELOG.md already has [${version}]`);
  return changelog.replace("## [Unreleased]", `## [Unreleased]\n\n## [${version}] — ${date}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [version, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
  if (!version) throw new Error("usage: changelog-release.mjs <version> [date]");
  writeFileSync("CHANGELOG.md", releaseChangelog(readFileSync("CHANGELOG.md", "utf8"), version, date));
  console.log(`CHANGELOG.md -> [${version}] — ${date}`);
}
