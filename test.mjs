import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("end-to-end tool calls via stdio", async (t) => {
  let deniedHits = 0;
  const site = createServer((req, res) => {
    if (req.url === "/redirect")
      return res
        .writeHead(302, {
          Location: "http://localhost:" + site.address().port + "/denied",
        })
        .end();
    if (req.url === "/denied") deniedHits++;
    res.setHeader("Content-Type", "text/html");
    res.end(
      '<!doctype html><html lang="en"><title>Demo</title><body><h1 id="wide" style="width:600px;color:red">Example</h1><a href="/about">About</a><button></button><img src="data:,"></body></html>',
    );
  });
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  t.after(() => site.close());
  const url = "http://127.0.0.1:" + site.address().port;
  const client = new Client({ name: "smoke", version: "1" });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["server.ts"],
      env: { ...process.env, ILOVEWEB_ORIGINS: url },
    }),
  );
  const call = (name, args = {}) =>
    client.callTool({ name, arguments: { url, ...args } });
  const read = async (name, args) => {
    const r = await call(name, args);
    assert.ok(!r.isError, r.content[0].text);
    return r.structuredContent;
  };
  assert.equal((await client.listTools()).tools.length, 8);
  assert.ok((await call("audit_seo", { url: "file:///tmp/a" })).isError);
  assert.ok((await call("audit_seo", { url: url + "/redirect" })).isError);
  assert.equal(deniedHits, 0);
  assert.equal((await read("audit_seo")).title, "Demo");
  assert.equal(
    (await read("inspect_element", { selector: "#wide" })).styles.color,
    "rgb(255, 0, 0)",
  );
  assert.equal((await read("extract_links")).links[0].url, url + "/about");
  assert.deepEqual((await read("extract_assets")).images, []);
  assert.ok((await read("extract_design_system")).tokens.color.length);
  assert.equal((await read("audit_accessibility")).possiblyUnnamed.length, 1);
  const { reports } = await read("test_responsiveness");
  assert.equal(reports[0].candidates[0].element, "#wide");
  assert.equal(reports[2].overflow, 0);
  assert.ok(
    (await call("capture_screenshot")).content[0].data.startsWith("/9j/"),
  );
});
