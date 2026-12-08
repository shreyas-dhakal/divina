import { describe, expect, it } from "vitest";
import { readAuthConfig } from "../src/identity.js";

describe("identity provider configuration", () => {
  it("defaults to interim token sign-in with no provider configured", () => {
    expect(readAuthConfig({})).toEqual({ tokenSignIn: true, oidc: null });
    expect(readAuthConfig({ DIVINA_TOKEN_SIGNIN: "false" })).toEqual({ tokenSignIn: false, oidc: null });
  });

  it("reads an OIDC provider from env without naming any vendor", () => {
    expect(readAuthConfig({
      DIVINA_OIDC_ISSUER: "https://idp.example.test/realm",
      DIVINA_OIDC_CLIENT_ID: "divina",
      DIVINA_OIDC_REDIRECT_URI: "https://divina.example.test/auth/callback",
      DIVINA_OIDC_SCOPES: "openid email",
    }).oidc).toEqual({
      issuer: "https://idp.example.test/realm", clientId: "divina", redirectUri: "https://divina.example.test/auth/callback",
      scopes: ["openid", "email"], roleClaim: "divina_role",
    });
  });

  it("fails at start-up on an unsafe or incomplete provider", () => {
    const base = { DIVINA_OIDC_CLIENT_ID: "c", DIVINA_OIDC_REDIRECT_URI: "https://d.example.test/cb" };
    expect(() => readAuthConfig({ ...base, DIVINA_OIDC_ISSUER: "http://idp.example.test" })).toThrow(/https/);
    expect(() => readAuthConfig({ ...base, DIVINA_OIDC_ISSUER: "not a url" })).toThrow(/absolute URL/);
    expect(() => readAuthConfig({ ...base, DIVINA_OIDC_ISSUER: "https://u:p@idp.example.test" })).toThrow(/credentials/);
    expect(() => readAuthConfig({ DIVINA_OIDC_ISSUER: "https://idp.example.test" })).toThrow(/CLIENT_ID/);
    expect(() => readAuthConfig({ ...base, DIVINA_OIDC_ISSUER: "https://idp.example.test", DIVINA_OIDC_SCOPES: "email" })).toThrow(/openid/);
    expect(readAuthConfig({ ...base, DIVINA_OIDC_ISSUER: "https://idp.example.test", DIVINA_OIDC_REDIRECT_URI: "http://localhost:3001/cb" }).oidc?.redirectUri)
      .toBe("http://localhost:3001/cb");
  });
});
