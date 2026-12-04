import { globProblem, pathMatchable } from "@getdivina/spec";
import picomatch from "picomatch";

export interface GlobOptions {
  dot?: boolean;
  nonegate?: boolean;
  nobrace?: boolean;
  noext?: boolean;
  posix?: boolean;
}

/**
 * picomatch with the limits from `@getdivina/spec` (see `globProblem`): a glob
 * that could make matching super-linear throws, and paths that are not
 * plausible file paths (a segment over 255 characters, or over 4096 in all)
 * never match. Validated records cannot carry such globs, so the throw only
 * fires for records built without validation.
 * @throws Error naming the glob and the limit it breaks.
 */
export function compileGlob(glob: string, options: GlobOptions = {}): (path: string) => boolean {
  const problem = globProblem(glob);
  if (problem) throw new Error(`unsupported glob "${glob.length > 80 ? glob.slice(0, 80) + "..." : glob}": ${problem}`);
  const matches = picomatch(glob, options);
  return (path) => pathMatchable(path) && matches(path);
}

/** Like {@link compileGlob} but returns undefined instead of throwing. */
export function tryCompileGlob(glob: string, options: GlobOptions = {}): ((path: string) => boolean) | undefined {
  return globProblem(glob) ? undefined : compileGlob(glob, options);
}
