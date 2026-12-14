import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const PAGE = `<!doctype html><html lang="en"><head><title>Demo</title>
<meta name="generator" content="TestGen 1.0">
<style>:root{--brand:#0a7} #wide{width:600px;color:red} #wide:hover{color:blue}
.row{display:flex;gap:8px;width:300px;overflow-x:auto}.row div{flex:none;width:200px}</style>
<script>console.error("boom")</script></head>
<body><h1 id="wide">Example</h1><a href="/about">About</a><a href="https://example.org/x">Elsewhere</a>
<button></button><img src="/missing.png"><div class="row"><div>a</div><div>b</div></div></body></html>`;

test("end-to-end tool calls via stdio", async (t) => {
  let deniedHits = 0;
  const site = createServer((req, res) => {
    const { port } = site.address();
    if (req.url === "/old") return res.writeHead(302, { Location: "/" }).end();
    if (req.url === "/redirect")
      return res.writeHead(302, { Location: `http://localhost:${port}/denied` }).end();
    if (req.url === "/denied") deniedHits++;
    if (req.url === "/missing.png") return res.writeHead(404).end();
    res.setHeader("Content-Type", "text/html");
    res.end(PAGE);
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => site.close());
  const url = "http://127.0.0.1:" + site.address().port;

  const client = new Client({ name: "smoke", version: "1" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/index.js"],
      env: { ...process.env, ILOVEWEB_ORIGINS: url },
    }),
  );
  const call = (name, args = {}) => client.callTool({ name, arguments: { url, ...args } });
  const read = async (name, args) => {
    const r = await call(name, args);
    assert.ok(!r.isError, JSON.stringify(r.content));
    return r.structuredContent;
  };

  const tools = (await client.listTools()).tools;
  assert.equal(tools.length, 11);
  assert.ok(tools.every((x) => x.annotations?.readOnlyHint && x.title && x.description));

  // Security: origin, scheme and redirect handling.
  assert.ok((await call("audit_seo", { url: "file:///tmp/a" })).isError);
  assert.ok((await call("audit_seo", { url: "http://localhost:1/" })).isError);
  assert.ok((await call("audit_seo", { url: url + "/redirect" })).isError);
  assert.equal(deniedHits, 0);
  assert.equal((await read("audit_seo", { url: url + "/old" })).title, "Demo");

  // SEO.
  const seo = await read("audit_seo");
  assert.equal(seo.lang, "en");
  assert.ok(seo.issues.some((i) => /meta description/i.test(i)));
  assert.equal(seo.headingCounts.h1, 1);

  // Inspect with matched rules and hover state.
  const el = await read("inspect_element", { selector: "#wide" });
  assert.equal(el.styles.color, "rgb(255, 0, 0)");
  assert.ok(el.rules.rules.some((r) => r.selector === "#wide" && r.declarations.includes("color: red")));
  const hovered = await read("inspect_element", { selector: "#wide", state: "hover" });
  assert.equal(hovered.styles.color, "rgb(0, 0, 255)");
  assert.ok((await call("inspect_element", { selector: "#nope" })).isError);

  // Links and assets.
  const links = await read("extract_links");
  assert.equal(links.links[0].url, url + "/about");
  assert.equal(links.links[0].internal, true);
  assert.equal(links.links[1].internal, false);
  assert.equal((await read("extract_links", { scope: "external" })).total, 1);
  const assets = await read("extract_assets");
  assert.ok(assets.types.document.total >= 1);
  assert.ok(assets.types.image.items.some((i) => i.status === 404));

  // Design system.
  const design = await read("extract_design_system");
  assert.ok(design.tokens.color.length);
  assert.ok(design.cssVariables.some((v) => v.name === "--brand"));

  // Accessibility through axe.
  const a11y = await read("audit_accessibility");
  assert.ok(a11y.violations.some((v) => v.id === "button-name"));

  // Responsiveness: culprit selector is usable, scroll containers are ignored.
  const { reports, overflowingWidths } = await read("test_responsiveness");
  assert.ok(overflowingWidths.includes(375));
  assert.equal(reports[0].culprits[0].selector, "#wide");
  assert.ok(!reports[0].culprits.some((c) => c.selector.includes("row")));
  assert.equal(reports[2].overflow, 0);
  const again = await read("inspect_element", { selector: reports[0].culprits[0].selector });
  assert.equal(again.tag, "h1");

  // Health and technologies.
  const health = await read("check_page_health", { observeMs: 0 });
  assert.ok(health.consoleErrors.some((e) => e.text.includes("boom")));
  assert.ok(health.httpErrors.some((e) => e.url.endsWith("/missing.png")));
  assert.ok(health.timing.loadMs > 0);
  const tech = await read("detect_technologies");
  assert.ok(tech.technologies.some((x) => x.name.includes("TestGen")));

  // Snapshot.
  const snap = await read("get_page_snapshot");
  assert.match(snap.snapshot, /heading "Example"/);
  assert.equal(snap.truncated, false);

  // Screenshots.
  const shot = await call("capture_screenshot");
  assert.ok(shot.content[0].data.startsWith("/9j/"));
  const png = await call("capture_screenshot", { fullPage: true, format: "png" });
  assert.equal(png.content[0].mimeType, "image/png");
  const part = await call("capture_screenshot", { selector: "#wide" });
  assert.ok(!part.isError);
});
