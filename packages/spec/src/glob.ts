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
export const MAX_GLOBSTARS = 2;
export const MAX_GLOB_GROUPS = 8;

/** Why a glob is refused, or undefined when it is within the limits. */
export function globProblem(glob: string): string | undefined {
  if (glob.length > MAX_GLOB_LENGTH) return `glob is too long (${glob.length} characters, limit ${MAX_GLOB_LENGTH})`;
  let groups = 0;
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const c = glob.charCodeAt(i);
    if (c === 92 /* \ */) i++;
    else if (c === 123 /* { */) groups++;
    else if (c === 40 /* ( */) {
      groups++;
      if (++depth > 1) return `glob has nested ( ) groups, which can make matching exponential`;
    } else if (c === 41 /* ) */) depth = Math.max(0, depth - 1);
    else if (c === 42 /* * */ && depth > 0) return `glob has a * wildcard inside a ( ) group, which can make matching exponential`;
  }
  if (groups > MAX_GLOB_GROUPS) return `glob has too many { } or ( ) groups (${groups}, limit ${MAX_GLOB_GROUPS})`;
  let globstars = 0;
  for (const segment of glob.split("/")) {
    if (segment === "**") {
      if (++globstars > MAX_GLOBSTARS) return `glob has too many ** segments (limit ${MAX_GLOBSTARS})`;
      continue;
    }
    let stars = 0;
    for (let i = 0; i < segment.length; i++) {
      const c = segment.charCodeAt(i);
      if (c === 92 /* \\ */) i++; // an escaped \* is a literal character
      else if (c === 42 /* * */) stars++;
    }
    if (stars > MAX_STARS_PER_SEGMENT) {
      return `glob segment "${segment.length > 40 ? segment.slice(0, 40) + "..." : segment}" has too many * wildcards (${stars}, limit ${MAX_STARS_PER_SEGMENT} per path segment)`;
    }
  }
  return undefined;
}

/**
 * Longest path segment a glob is matched against. File names are at most 255
 * bytes on every common filesystem; longer "segments" only occur in hostile
 * diffs, and are treated as not matching any glob.
 */
export const MAX_PATH_SEGMENT = 255;
/** Longest whole path a glob is matched against (PATH_MAX). */
export const MAX_PATH_LENGTH = 4096;

/** True if `path` is short enough to be matched safely (see {@link globProblem}). */
export function pathMatchable(path: string): boolean {
  if (path.length > MAX_PATH_LENGTH) return false;
  let run = 0;
  for (let i = 0; i < path.length; i++) {
    if (path.charCodeAt(i) === 47 /* / */) run = 0;
    else if (++run > MAX_PATH_SEGMENT) return false;
  }
  return true;
}
