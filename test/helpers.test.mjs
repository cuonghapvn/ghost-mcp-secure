import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ok, fail, CHARACTER_LIMIT, MAX_UPLOAD_BYTES, slimPost, slimTag, slimMember, slimTier,
  slimOffer, slimNewsletter, slimUser, slimWebhook, guessMime, sniffImageMime, loadBytes,
} from "../src/helpers.js";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test("ok/fail build MCP results; ok truncates long text", () => {
  assert.equal(ok("hi").content[0].text, "hi");
  assert.equal(ok({ a: 1 }).content[0].text, JSON.stringify({ a: 1 }, null, 2));
  const long = ok("x".repeat(CHARACTER_LIMIT + 10)).content[0].text;
  assert.ok(long.length < CHARACTER_LIMIT + 60);
  assert.match(long, /truncated at 25000 chars/);
  const f = fail("boom");
  assert.equal(f.isError, true);
  assert.equal(f.content[0].text, "Error: boom");
});

test("slimmers keep only selected fields and pass null through", () => {
  for (const fn of [slimPost, slimTag, slimMember, slimTier, slimOffer, slimNewsletter, slimUser, slimWebhook]) {
    assert.equal(fn(null), null);
  }
  const p = slimPost({ id: "1", title: "T", html: "<p>big</p>", custom_excerpt: "ex",
    tags: [{ name: "a" }], authors: [{ name: "me" }] });
  assert.equal(p.html, undefined);
  assert.equal(p.excerpt, "ex");
  assert.deepEqual(p.tags, ["a"]);
  assert.deepEqual(p.authors, ["me"]);
  assert.equal(slimPost({ id: "1" }).tags.length, 0);
  assert.equal(slimTag({ id: "t", count: { posts: 4 }, secret: 1 }).count, 4);
  assert.equal(slimMember({ id: "m", labels: [{ name: "vip" }], extra: 1 }).extra, undefined);
  assert.equal(slimOffer({ id: "o", tier: { name: "Gold" } }).tier, "Gold");
  assert.deepEqual(slimUser({ id: "u", roles: [{ name: "Owner" }] }).roles, ["Owner"]);
});

test("guessMime maps extensions case-insensitively, defaults to octet-stream", () => {
  assert.equal(guessMime("a.JPG"), "image/jpeg");
  assert.equal(guessMime("a.webp"), "image/webp");
  assert.equal(guessMime("noext"), "application/octet-stream");
  assert.equal(guessMime("a.xyz"), "application/octet-stream");
});

test("sniffImageMime detects by magic bytes", () => {
  assert.equal(sniffImageMime(PNG), "image/png");
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImageMime(Buffer.from("GIF89a")), "image/gif");
  assert.equal(sniffImageMime(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp");
  assert.equal(sniffImageMime(Buffer.from("\0\0\0\x18ftypavif")), "image/avif");
  assert.equal(sniffImageMime(Buffer.from("\0\0\0\x18ftypheic")), "image/heic");
  assert.equal(sniffImageMime(Buffer.from("  <svg xmlns='x'></svg>")), "image/svg+xml");
  assert.equal(sniffImageMime(Buffer.from("<?xml version='1.0'?><svg/>")), "image/svg+xml");
  assert.equal(sniffImageMime(Buffer.from("plain text here")), null);
  assert.equal(sniffImageMime(Buffer.from([1, 2])), null);
  assert.equal(sniffImageMime(null), null);
});

test("loadBytes: needs exactly one source", async () => {
  await assert.rejects(loadBytes({}), /exactly one/);
  await assert.rejects(loadBytes({ path: "/x", url: "http://y" }), /exactly one/);
});

test("loadBytes base64: sniffed type wins and extension is corrected", async () => {
  const b64 = PNG.toString("base64");
  const r = await loadBytes({ data_base64: `data:image/jpeg;base64,${b64}`, filename: "pic.jpg" });
  assert.equal(r.contentType, "image/png");
  assert.equal(r.filename, "pic.png");
  const raw = await loadBytes({ data_base64: b64 });
  assert.equal(raw.filename, "upload.png");
  assert.deepEqual(raw.data, PNG);
  await assert.rejects(loadBytes({ data_base64: "!!!" }), /0 bytes/);
});

test("loadBytes base64: falls back to hint, then filename", async () => {
  const bytes = Buffer.from("not an image").toString("base64");
  assert.equal((await loadBytes({ data_base64: `data:application/zip;base64,${bytes}` })).contentType, "application/zip");
  assert.equal((await loadBytes({ data_base64: bytes, filename: "a.zip" })).contentType, "application/zip");
});

test("loadBytes path: reads a local file and rejects oversize", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gms-"));
  try {
    const f = join(dir, "x.png");
    await writeFile(f, PNG);
    const r = await loadBytes({ path: f });
    assert.equal(r.filename, "x.png");
    assert.equal(r.contentType, "image/png");
    const big = join(dir, "big.bin");
    await writeFile(big, Buffer.alloc(MAX_UPLOAD_BYTES + 1));
    await assert.rejects(loadBytes({ path: big }), /too large/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
