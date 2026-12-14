import test from "node:test";
import assert from "node:assert/strict";
import { parseOrigins } from "../dist/config.js";

const quiet = () => {};

test("empty list denies everything", () => {
  const m = parseOrigins("", quiet);
  assert.equal(m.allows("http://localhost:3000/"), false);
});

test("exact origins ignore path but not port or scheme", () => {
  const m = parseOrigins("https://example.com, http://localhost:3000", quiet);
  assert.equal(m.allows("https://example.com/a/b?c=1"), true);
  assert.equal(m.allows("http://example.com/"), false);
  assert.equal(m.allows("http://localhost:3000/x"), true);
  assert.equal(m.allows("http://localhost:3001/x"), false);
});

test("port wildcard matches any port on that host only", () => {
  const m = parseOrigins("http://localhost:*", quiet);
  assert.equal(m.allows("http://localhost:5173/"), true);
  assert.equal(m.allows("http://localhost/"), true);
  assert.equal(m.allows("https://localhost:5173/"), false);
  assert.equal(m.allows("http://127.0.0.1:5173/"), false);
});

test("credentials, other schemes and junk are denied", () => {
  const m = parseOrigins("http://localhost:*,https://example.com", quiet);
  assert.equal(m.allows("https://user:pw@example.com/"), false);
  assert.equal(m.allows("file:///etc/passwd"), false);
  assert.equal(m.allows("not a url"), false);
});

test("invalid entries are reported and ignored", () => {
  const warnings = [];
  const m = parseOrigins("ftp://x.test,nonsense,https://ok.test", (w) => warnings.push(w));
  assert.equal(warnings.length, 2);
  assert.equal(m.allows("https://ok.test/"), true);
});
