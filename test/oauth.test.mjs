import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { createOAuth } from "../src/oauth.js";

const BASE = "https://mcp.example.test";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const mk = (o = {}) =>
  createOAuth({ secret: "s".repeat(32), password: "pw", accessTtl: 3600, refreshTtl: 86400, ...o });
const pkce = () => {
  const verifier = crypto.randomBytes(32).toString("base64url");
  return { verifier, challenge: crypto.createHash("sha256").update(verifier).digest("base64url") };
};
const register = (oa, uris = [REDIRECT]) => oa.handleRegister({ redirect_uris: uris }).json.client_id;
const authorize = (oa, clientId, challenge, extra = {}) =>
  oa.handleAuthorizeSubmit({
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    password: "pw",
    state: "st",
    ...extra,
  });
const codeFrom = (r) => new URL(r.headers.Location).searchParams.get("code");

test("metadata advertises S256 only and public clients", () => {
  const oa = mk();
  assert.deepEqual(oa.asMetadata(BASE).code_challenge_methods_supported, ["S256"]);
  assert.equal(oa.asMetadata(BASE).token_endpoint, `${BASE}/token`);
  assert.equal(oa.prMetadata(BASE).resource, `${BASE}/mcp`);
});

test("register: needs redirect_uris, rejects unsafe URIs, accepts https and loopback", () => {
  const oa = mk();
  assert.equal(oa.handleRegister({}).status, 400);
  assert.equal(oa.handleRegister(null).status, 400);
  for (const bad of ["javascript:alert(1)", "http://evil.example/cb", "https://x.test/cb#frag", "not a url"]) {
    assert.equal(oa.handleRegister({ redirect_uris: [bad] }).json.error, "invalid_redirect_uri", bad);
  }
  const r = oa.handleRegister({ redirect_uris: [REDIRECT, "http://localhost:6274/cb"] });
  assert.equal(r.status, 201);
  assert.match(r.json.client_id, /^ghmcp_/);
});

test("authorize page: unknown client or unregistered redirect_uri -> 400 html, no redirect", () => {
  const oa = mk();
  assert.equal(oa.renderAuthorize({ client_id: "ghmcp_bogus", redirect_uri: REDIRECT }).status, 400);
  const cid = register(oa);
  const r = oa.renderAuthorize({ client_id: cid, redirect_uri: "https://other.test/cb" });
  assert.equal(r.status, 400);
  assert.equal(r.headers.Location, undefined);
});

test("authorize page: requires response_type=code and PKCE S256", () => {
  const oa = mk();
  const cid = register(oa);
  const base = { client_id: cid, redirect_uri: REDIRECT };
  const noType = oa.renderAuthorize({ ...base, response_type: "token" });
  assert.match(noType.headers.Location, /error=unsupported_response_type/);
  const plain = oa.renderAuthorize({ ...base, response_type: "code", code_challenge: "x", code_challenge_method: "plain" });
  assert.match(plain.headers.Location, /error=invalid_request/);
  const ok = oa.renderAuthorize({ ...base, response_type: "code", code_challenge: "x", code_challenge_method: "S256" });
  assert.equal(ok.status, 200);
  assert.match(ok.body, /name="password"/);
});

test("authorize page escapes hostile values in hidden fields", () => {
  const oa = mk();
  const cid = register(oa);
  const r = oa.renderAuthorize({
    client_id: cid, redirect_uri: REDIRECT, response_type: "code",
    code_challenge: "x", code_challenge_method: "S256", state: '"><script>x</script>',
  });
  assert.ok(!r.body.includes("<script>x"));
});

test("wrong password re-shows the form and issues no code", () => {
  const oa = mk();
  const cid = register(oa);
  const r = authorize(oa, cid, pkce().challenge, { password: "nope", response_type: "code" });
  assert.equal(r.status, 200);
  assert.match(r.body, /Incorrect password/);
  const empty = authorize(oa, cid, pkce().challenge, { password: "", response_type: "code" });
  assert.equal(empty.status, 200);
});

test("full flow: code + PKCE -> tokens -> verify -> refresh", () => {
  const oa = mk();
  const cid = register(oa);
  const { verifier, challenge } = pkce();
  const auth = authorize(oa, cid, challenge);
  assert.equal(auth.status, 302);
  assert.equal(new URL(auth.headers.Location).searchParams.get("state"), "st");
  const code = codeFrom(auth);

  const form = { grant_type: "authorization_code", code, client_id: cid, redirect_uri: REDIRECT, code_verifier: verifier };
  const t = oa.handleToken(form, BASE);
  assert.equal(t.status, 200);
  assert.equal(t.json.token_type, "Bearer");
  assert.equal(t.json.expires_in, 3600);
  const claims = oa.verifyAccessToken(t.json.access_token, BASE);
  assert.equal(claims.typ, "access");
  assert.equal(claims.aud, `${BASE}/mcp`);

  const r = oa.handleToken({ grant_type: "refresh_token", refresh_token: t.json.refresh_token }, BASE);
  assert.equal(r.status, 200);
  assert.ok(oa.verifyAccessToken(r.json.access_token, BASE));
});

test("token: bad verifier, mismatched client/redirect, garbage code all -> invalid_grant", () => {
  const oa = mk();
  const cid = register(oa);
  const { verifier, challenge } = pkce();
  const code = codeFrom(authorize(oa, cid, challenge));
  const good = { grant_type: "authorization_code", code, client_id: cid, redirect_uri: REDIRECT, code_verifier: verifier };
  for (const patch of [
    { code_verifier: "wrong" }, { code_verifier: undefined },
    { client_id: "ghmcp_other" }, { redirect_uri: "https://other.test/cb" }, { code: "garbage" },
  ]) {
    const r = oa.handleToken({ ...good, ...patch }, BASE);
    assert.equal(r.status, 400);
    assert.equal(r.json.error, "invalid_grant");
  }
  assert.equal(oa.handleToken({ grant_type: "password" }, BASE).json.error, "unsupported_grant_type");
});

test("tokens of another type or another secret are rejected", () => {
  const oa = mk();
  const cid = register(oa);
  const { verifier, challenge } = pkce();
  const code = codeFrom(authorize(oa, cid, challenge));
  const t = oa.handleToken(
    { grant_type: "authorization_code", code, client_id: cid, redirect_uri: REDIRECT, code_verifier: verifier }, BASE).json;
  assert.equal(oa.verifyAccessToken(t.refresh_token, BASE), null); // refresh is not an access token
  assert.equal(oa.verifyAccessToken(code, BASE), null);
  assert.equal(mk({ secret: "x".repeat(32) }).verifyAccessToken(t.access_token, BASE), null);
  assert.equal(oa.verifyAccessToken(t.access_token + "x", BASE), null);
  assert.equal(oa.verifyAccessToken(undefined, BASE), null);
  assert.equal(oa.verifyAccessToken(t.access_token, "https://other.example.test"), null); // audience origin
  assert.equal(oa.handleToken({ grant_type: "refresh_token", refresh_token: t.access_token }, BASE).status, 400);
});

test("expired access token is rejected", (ctx) => {
  const oa = mk({ accessTtl: 10 });
  const cid = register(oa);
  const { verifier, challenge } = pkce();
  const code = codeFrom(authorize(oa, cid, challenge));
  const t = oa.handleToken(
    { grant_type: "authorization_code", code, client_id: cid, redirect_uri: REDIRECT, code_verifier: verifier }, BASE).json;
  const real = Date.now;
  ctx.after(() => { Date.now = real; });
  Date.now = () => real() + 60_000;
  assert.equal(oa.verifyAccessToken(t.access_token, BASE), null);
});
