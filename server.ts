import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { chromium, type Page } from "playwright";
import { z } from "zod";

const server = new McpServer({ name: "iloveweb", version: "0.1.0" });
const origins = new Set(
  (process.env.ILOVEWEB_ORIGINS || "").split(",").map((s) => s.trim()),
);
function allowed(raw: string) {
  const u = new URL(raw);
  return (
    ["http:", "https:"].includes(u.protocol) &&
    !u.username &&
    !u.password &&
    origins.has(u.origin)
  );
}
const width = z.number().int().min(280).max(2560);
const base = {
  url: z.string().url(),
  width: width.default(1440),
  height: z.number().int().min(320).max(1800).default(900),
};

async function visit<T>(
  input: { url: string; width: number; height: number },
  work: (page: Page) => Promise<T>,
) {
  if (!allowed(input.url))
    throw Error(
      "Origin denied. Configure ILOVEWEB_ORIGINS with trusted site origins.",
    );
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
  });
  try {
    const page = await browser.newPage({
      viewport: { width: input.width, height: input.height },
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(12000);
    await page.context().routeWebSocket("**/*", (socket) => socket.close());
    await page.context().route("**/*", (route) => {
      const req = route.request();
      return allowed(req.url()) && ["GET", "HEAD"].includes(req.method())
        ? route
            .fetch({ maxRedirects: 0, timeout: 10000 })
            .then((response) =>
              response.status() >= 300 && response.status() < 400
                ? route.abort()
                : route.fulfill({ response }),
            )
            .catch(() => route.abort().catch(() => {}))
        : route.abort();
    });
    const response = await page.goto(input.url, { waitUntil: "load" });
    if (!response?.ok() || !allowed(page.url()))
      throw Error("Navigation failed: " + response?.status());
    await page.evaluate(() =>
      Promise.race([
        document.fonts.ready.then(() => true),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]),
    );
    return await work(page);
  } finally {
    await browser.close();
  }
}

function result(data: Record<string, unknown>) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}
function tool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  extra: S,
  run: (
    p: Page,
    args: z.output<z.ZodObject<S>>,
  ) => Promise<Record<string, unknown>>,
) {
  const inputSchema: z.ZodRawShape = { ...base, ...extra };
  server.registerTool(name, { description, inputSchema }, async (args) =>
    result(
      await visit(z.object(base).parse(args), (p) =>
        run(p, z.object(extra).parse(args)),
      ),
    ),
  );
}

tool(
  "inspect_element",
  "Inspect the first CSS match and its computed styles.",
  { selector: z.string().min(1).max(500) },
  async (p, { selector }) =>
    p.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) throw Error("No matching element");
      const style = getComputedStyle(el);
      const keys =
        "display position color background-color font-family font-size line-height font-weight padding margin gap border border-radius width min-width max-width overflow flex grid-template-columns".split(
          " ",
        );
      return {
        tag: el.localName,
        box: el.getBoundingClientRect().toJSON(),
        styles: Object.fromEntries(
          keys.map((k) => [k, style.getPropertyValue(k)]),
        ),
      };
    }, selector),
);

tool("audit_seo", "Read basic metadata and heading counts.", {}, (p) =>
  p.evaluate(() => ({
    title: document.title,
    description:
      document.querySelector<HTMLMetaElement>('meta[name="description"]')
        ?.content ?? null,
    canonical:
      document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ??
      null,
    h1: Array.from(document.querySelectorAll("h1"), (e) =>
      e.innerText.slice(0, 200),
    ).slice(0, 20),
    imagesMissingAlt: document.querySelectorAll("img:not([alt])").length,
  })),
);

tool("extract_links", "List up to 100 HTTP links with labels.", {}, (p) =>
  p.evaluate(() => ({
    links: Array.from(document.querySelectorAll("a[href]"))
      .filter((a) => /^https?:/.test((a as HTMLAnchorElement).protocol))
      .slice(0, 100)
      .map((a) => ({
        url: (a as HTMLAnchorElement).href.slice(0, 2048),
        label: a.textContent?.trim().slice(0, 120),
      })),
  })),
);

tool("extract_assets", "List image, script and stylesheet URLs.", {}, (p) =>
  p.evaluate(() => {
    const urls = (items: string[]) =>
      [...new Set(items.filter((u) => /^https?:/.test(u)))]
        .slice(0, 100)
        .map((u) => u.slice(0, 2048));
    return {
      images: urls(Array.from(document.images, (i) => i.currentSrc || i.src)),
      scripts: urls(Array.from(document.scripts, (s) => s.src)),
      styles: urls(Array.from(document.styleSheets, (s) => s.href || "")),
    };
  }),
);

tool(
  "extract_design_system",
  "Rank common computed CSS values from up to 3000 elements.",
  {},
  (p) =>
    p.evaluate(() => {
      const nodes = Array.from(document.querySelectorAll("body *"))
        .slice(0, 3000)
        .filter((e) => e.getClientRects().length);
      const styles = nodes.map((e) => getComputedStyle(e));
      return {
        sampleSize: nodes.length,
        tokens: Object.fromEntries(
          [
            "color",
            "background-color",
            "font-family",
            "font-size",
            "padding",
            "border-radius",
          ].map((key) => {
            const counts = new Map<string, number>();
            for (const css of styles) {
              const value = css.getPropertyValue(key);
              counts.set(value, (counts.get(value) || 0) + 1);
            }
            return [key, [...counts].sort((a, b) => b[1] - a[1]).slice(0, 12)];
          }),
        ),
      };
    }),
);

tool(
  "audit_accessibility",
  "Spot check language, alt attributes and unnamed controls. Partial heuristics only.",
  {},
  (p) =>
    p.evaluate(() => {
      const controls = Array.from(
        document.querySelectorAll<HTMLInputElement>(
          "button,input:not([type=hidden]),select,textarea",
        ),
      );
      return {
        language: document.documentElement.lang || null,
        missingAlt: document.querySelectorAll("img:not([alt])").length,
        possiblyUnnamed: controls
          .filter(
            (e) =>
              e.getClientRects().length &&
              !e.labels?.length &&
              !e.innerText.trim() &&
              !e.getAttribute("aria-label") &&
              !e.getAttribute("aria-labelledby") &&
              !e.title,
          )
          .slice(0, 30)
          .map((e) => ({ tag: e.localName, id: e.id, type: e.type })),
      };
    }),
);

tool(
  "test_responsiveness",
  "Resize the same page and report horizontal overflow with candidate elements.",
  { widths: z.array(width).min(1).max(6).default([375, 768, 1440]) },
  async (p, { widths }) => {
    const reports = [];
    for (const w of widths) {
      await p.setViewportSize({ width: w, height: p.viewportSize()!.height });
      await p.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      );
      reports.push(
        await p.evaluate(() => {
          const viewport = document.documentElement.clientWidth;
          const overflow = Math.max(
            0,
            document.documentElement.scrollWidth - viewport,
          );
          const candidates = [];
          if (overflow)
            for (const el of document.querySelectorAll("body *")) {
              const rect = el.getBoundingClientRect();
              if (rect.right > viewport + 1 && rect.height > 0) {
                candidates.push({
                  element: el.id
                    ? "#" + CSS.escape(el.id)
                    : el.localName +
                      Array.from(el.classList, (c) => "." + CSS.escape(c)).join(
                        "",
                      ),
                  right: Math.round(rect.right),
                  width: Math.round(rect.width),
                });
                if (candidates.length === 15) break;
              }
            }
          return { viewport, overflow, candidates };
        }),
      );
    }
    return { reports };
  },
);

server.registerTool(
  "capture_screenshot",
  { description: "Capture the current viewport as JPEG.", inputSchema: base },
  async (args) =>
    visit(args, async (p) => ({
      content: [
        {
          type: "image" as const,
          mimeType: "image/jpeg",
          data: (
            await p.screenshot({
              type: "jpeg",
              quality: 80,
              animations: "disabled",
            })
          ).toString("base64"),
        },
      ],
    })),
);

await server.connect(new StdioServerTransport());
