// Decides whether a merge to master should be released, from CHANGELOG.md.
// Prints `bump=major|minor|patch` (or `bump=` for no release) for $GITHUB_OUTPUT.
//
// Rules, read from the "## [Unreleased]" section:
//   empty section                         -> no release (docs, CI, refactors)
//   "### Breaking" or "BREAKING" anywhere  -> major
//   "### Added"                            -> minor
//   anything else (Fixed, Changed, ...)    -> patch
import { readFileSync } from "node:fs";

export function unreleasedSection(changelog) {
  const start = changelog.indexOf("## [Unreleased]");
  if (start === -1) return "";
  const rest = changelog.slice(start + "## [Unreleased]".length);
  const next = rest.search(/^## \[/m);
  return (next === -1 ? rest : rest.slice(0, next)).trim();
}

export function bumpFor(section) {
  if (!section) return "";
  if (/^### Breaking/im.test(section) || /BREAKING/.test(section)) return "major";
  if (/^### Added/im.test(section)) return "minor";
  return "patch";
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const bump = bumpFor(unreleasedSection(readFileSync("CHANGELOG.md", "utf8")));
  console.log(`bump=${bump}`);
  console.error(bump ? `Release planned: ${bump}` : "Nothing under [Unreleased]: no release.");
}
