import { describe, expect, it, vi } from "vitest";
import { withGitHubOidc } from "./oidc.js";

const inputs = {
  store: "remote", serverUrl: "https://divina.example/host/", org: "example", project: "app",
  token: "legacy-token", promisesPath: "",
};
const issued = `dvn_${"a".repeat(8)}-aaaa-aaaa-aaaa-${"a".repeat(12)}.bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb.${"c".repeat(43)}`;

function dependencies(response = Response.json({ token: issued }, { status: 201 })) {
  return {
    getIDToken: vi.fn(async (_audience: string) => "signed.jwt.value"),
    setSecret: vi.fn(),
    warning: vi.fn(),
    fetcher: vi.fn(async (_url: URL, _init: RequestInit) => response),
  };
}

describe("Action OIDC exchange", () => {
  it("passes the configured audience, masks both credentials, and prefers the exchange", async () => {
    const deps = dependencies();
    expect(await withGitHubOidc(inputs, "divina-ci", deps)).toEqual({ ...inputs, oidcToken: issued });
    expect(deps.getIDToken).toHaveBeenCalledWith("divina-ci");
    expect(deps.fetcher).toHaveBeenCalledWith(
      new URL("https://divina.example/host/v1/orgs/example/projects/app/auth/github-oidc"),
      expect.objectContaining({ method: "POST", redirect: "error", headers: { Authorization: "Bearer signed.jwt.value" } }),
    );
    expect(deps.setSecret.mock.calls).toEqual([["signed.jwt.value"], [issued]]);
  });

  it("uses the existing input after an exchange failure without exposing response content", async () => {
    const deps = dependencies(new Response("do not log this", { status: 403 }));
    expect(await withGitHubOidc(inputs, "divina-ci", deps)).toBe(inputs);
    expect(deps.warning.mock.calls.flat().join(" ")).not.toContain("do not log this");
    expect(deps.warning).toHaveBeenCalledOnce();
  });

  it("fails safely when GitHub cannot issue a JWT and no fallback is configured", async () => {
    const deps = dependencies();
    deps.getIDToken.mockRejectedValue(new Error("potentially sensitive runner response"));
    await expect(withGitHubOidc({ ...inputs, token: "" }, "divina-ci", deps)).rejects.toThrow(
      "Divina GitHub OIDC authentication failed. Check the job permission and the server mapping.",
    );
    expect(deps.fetcher).not.toHaveBeenCalled();
  });

  it("leaves the existing input alone if OIDC is disabled", async () => {
    const deps = dependencies();
    expect(await withGitHubOidc(inputs, "", deps)).toBe(inputs);
    expect(deps.getIDToken).not.toHaveBeenCalled();
  });

  it("rejects an insecure destination before requesting a JWT", async () => {
    const deps = dependencies();
    await expect(withGitHubOidc({ ...inputs, serverUrl: "http://divina.example" }, "divina-ci", deps)).rejects.toThrow(/HTTPS/);
    expect(deps.getIDToken).not.toHaveBeenCalled();
  });
});
