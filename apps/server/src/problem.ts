export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    detail: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(detail);
  }
}

export function invalid(detail: string): never {
  throw new Problem(400, "invalid_request", detail);
}
