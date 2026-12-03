/**
 * Limits on glob anchors (`files`, `ignore`, and the `in` of a literal).
 *
 * Globs come from PROMISES.md, which a pull request can edit, and are matched
 * against paths from the diff. picomatch turns each `*` into a lazy
 * `[^/]*?` in one big regular expression, so a segment with k stars is
 * O(n^k) on a path of n repeated characters (`*a*a*a*a*b` against 300 `a`s
 * does not finish). Real globs use one or two stars per segment, so the cap
 * costs nothing in practice and bounds the damage. Brace and group counts are
 * capped too, because each one multiplies the generated expression.
 */
export const MAX_GLOB_LENGTH = 512;
export const MAX_STARS_PER_SEGMENT = 3;
export const MAX_GLOB_GROUPS = 8;

/** Why a glob is refused, or undefined when it is within the limits. */
export function globProblem(glob: string): string | undefined {
  if (glob.length > MAX_GLOB_LENGTH) return `glob is too long (${glob.length} characters, limit ${MAX_GLOB_LENGTH})`;
  let groups = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charCodeAt(i);
    if (c === 123 /* { */ || c === 40 /* ( */) groups++;
  }
  if (groups > MAX_GLOB_GROUPS) return `glob has too many { } or ( ) groups (${groups}, limit ${MAX_GLOB_GROUPS})`;
  for (const segment of glob.split("/")) {
    if (segment === "**") continue;
    let stars = 0;
    for (let i = 0; i < segment.length; i++) if (segment.charCodeAt(i) === 42 /* * */) stars++;
    if (stars > MAX_STARS_PER_SEGMENT) {
      return `glob segment "${segment.length > 40 ? segment.slice(0, 40) + "..." : segment}" has too many * wildcards (${stars}, limit ${MAX_STARS_PER_SEGMENT} per path segment)`;
    }
  }
  return undefined;
}
