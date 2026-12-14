import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { AxeBuilder } from "@axe-core/playwright";
import type { Page } from "playwright";
import { z } from "zod";
import { visit, type VisitContext } from "./browser.js";

const viewportWidth = z.number().int().min(280).max(2560);

const common = {
  url: z
    .string()
    .url()
    .describe("Page URL. Its origin must be listed in ILOVEWEB_ORIGINS."),
  width: viewportWidth.default(1440).describe("Viewport width in CSS pixels."),
  height: z
    .number()
    .int()
    .min(320)
    .max(1800)
    .default(900)
    .describe("Viewport height in CSS pixels."),
  waitUntil: z
    .enum(["load", "domcontentloaded", "networkidle"])
    .default("load")
    .describe("Navigation event to wait for. Use networkidle for client-rendered apps."),
  waitForSelector: z
    .string()
    .max(500)
    .optional()
    .describe("Optional CSS selector to wait for after load, for late-rendered content."),
};
const commonSchema = z.object(common);

type Json = Record<string, unknown>;

function result(data: Json) {
  return {
    structuredContent: data,
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
  };
}

function define<S extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  title: string,
  description: string,
  extra: S,
  run: (ctx: VisitContext, args: z.output<z.ZodObject<S>>) => Promise<Json>,
) {
  const inputSchema: z.ZodRawShape = { ...common, ...extra };
  server.registerTool(
    name,
    {
      title,
      description,
      inputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      result(
        await visit(commonSchema.parse(args), (ctx) =>
          run(ctx, z.object(extra).parse(args)),
        ),
      ),
  );
}

const cap = <T>(items: T[], limit: number) => ({
  items: items.slice(0, limit),
  total: items.length,
  truncated: items.length > limit,
});

export function registerTools(server: McpServer) {
  // ---------------------------------------------------------------- responsive
  define(
    server,
    "test_responsiveness",
    "Test responsiveness",
    "Resize the page to several widths and report horizontal overflow. For each overflowing width it lists the deepest offending elements with a unique CSS selector you can pass to inspect_element, how far each one overshoots, and its width, position and min-width. Elements inside scrollable or clipped containers are ignored.",
    {
      widths: z
        .array(viewportWidth)
        .min(1)
        .max(6)
        .default([375, 768, 1440])
        .describe("Viewport widths to test."),
    },
    async ({ page }, { widths }) => {
      const reports = [];
      for (const w of widths) {
        await page.setViewportSize({ width: w, height: page.viewportSize()!.height });
        await page.evaluate(
          () =>
            new Promise<void>((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => done())),
            ),
        );
        reports.push(await page.evaluate(measureOverflow));
      }
      const overflowingWidths = reports.filter((r) => r.overflow > 0).map((r) => r.viewport);
      return { overflowingWidths, passed: overflowingWidths.length === 0, reports };
    },
  );

  // ----------------------------------------------------------------- inspect
  define(
    server,
    "inspect_element",
    "Inspect element",
    "Inspect one element chosen by CSS selector: tag, attributes, text, outerHTML, bounding box, key computed styles and the author CSS rules that apply to it (selector, source file and line, declarations, in cascade order where later rules win). Use state to see hover or focus styles.",
    {
      selector: z.string().min(1).max(500).describe("CSS selector."),
      index: z.number().int().min(0).max(200).default(0).describe("Which match to inspect, zero based."),
      state: z.enum(["none", "hover", "focus"]).default("none").describe("Apply a real hover or focus before reading styles."),
      includeRules: z.boolean().default(true).describe("Include the matched CSS rules."),
    },
    async ({ page }, { selector, index, state, includeRules }) => {
      const locator = page.locator(`css=${selector}`);
      const matches = await locator.count();
      if (!matches) throw new Error(`No element matches "${selector}".`);
      if (index >= matches) {
        throw new Error(`Only ${matches} element(s) match "${selector}"; index ${index} is out of range.`);
      }
      const el = locator.nth(index);
      if (state === "hover") await el.hover({ timeout: 5000 });
      if (state === "focus") await el.focus({ timeout: 5000 });

      const details = await el.evaluate((node) => {
        const style = getComputedStyle(node);
        const keys =
          "display position top left z-index visibility opacity color background-color background-image font-family font-size font-weight line-height letter-spacing text-align padding margin gap border border-radius box-shadow width height min-width max-width overflow flex-direction justify-content align-items grid-template-columns transition".split(
            " ",
          );
        const html = node as HTMLElement;
        return {
          tag: node.localName,
          id: node.id || null,
          classes: Array.from(node.classList),
          attributes: Object.fromEntries(
            Array.from(node.attributes)
              .slice(0, 30)
              .map((a) => [a.name, a.value.slice(0, 200)]),
          ),
          text: (html.innerText ?? node.textContent ?? "").trim().slice(0, 300),
          outerHTML: node.outerHTML.slice(0, 1200),
          childElementCount: node.childElementCount,
          box: node.getBoundingClientRect().toJSON(),
          styles: Object.fromEntries(keys.map((k) => [k, style.getPropertyValue(k)])),
        };
      });

      let rules: unknown;
      let rulesError: string | undefined;
      if (includeRules) {
        try {
          rules = await matchedRules(page, selector, index);
        } catch (error) {
          rulesError = error instanceof Error ? error.message : String(error);
        }
      }
      return { matches, index, state, ...details, rules, rulesError };
    },
  );

  // -------------------------------------------------------------- screenshot
  server.registerTool(
    "capture_screenshot",
    {
      title: "Capture screenshot",
      description:
        "Capture a screenshot as an image. Defaults to the viewport. Set fullPage for the whole page (capped at 12000 px tall) or selector for a single element. Call it once per width to compare layouts.",
      inputSchema: {
        ...common,
        fullPage: z.boolean().default(false).describe("Capture the full scrollable page."),
        selector: z.string().min(1).max(500).optional().describe("Capture only the first element matching this CSS selector."),
        format: z.enum(["jpeg", "png"]).default("jpeg"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      const input = commonSchema.parse(args);
      const { fullPage, selector, format } = z
        .object({
          fullPage: z.boolean().default(false),
          selector: z.string().optional(),
          format: z.enum(["jpeg", "png"]).default("jpeg"),
        })
        .parse(args);
      return visit(input, async ({ page }) => {
        const options = { type: format, animations: "disabled" as const, ...(format === "jpeg" ? { quality: 80 } : {}) };
        let buffer: Buffer;
        let note = "viewport";
        if (selector) {
          const target = page.locator(`css=${selector}`).first();
          if (!(await target.count())) throw new Error(`No element matches "${selector}".`);
          buffer = await target.screenshot(options);
          note = `element ${selector}`;
        } else if (fullPage) {
          const height = await page.evaluate(() => document.documentElement.scrollHeight);
          const clipped = Math.min(height, 12000);
          buffer = await page.screenshot({
            ...options,
            fullPage: true,
            clip: { x: 0, y: 0, width: input.width, height: clipped },
          });
          note = `full page${height > clipped ? ` (cut at ${clipped}px of ${height}px)` : ""}`;
        } else {
          buffer = await page.screenshot(options);
        }
        return {
          content: [
            { type: "image" as const, mimeType: `image/${format}`, data: buffer.toString("base64") },
            { type: "text" as const, text: `${note} at ${input.width}px wide, ${page.url()}` },
          ],
        };
      });
    },
  );

  // ----------------------------------------------------------- design system
  define(
    server,
    "extract_design_system",
    "Extract design system",
    "Rank the most used computed CSS values (colors, fonts, sizes, spacing, radii, shadows) from up to 3000 visible elements, and list the CSS custom properties defined on :root and the web fonts loaded. Use it to reproduce or document a site's visual language.",
    {},
    ({ page }) =>
      page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll("body *"))
          .slice(0, 3000)
          .filter((e) => e.getClientRects().length);
        const styles = nodes.map((e) => getComputedStyle(e));
        const props = [
          "color",
          "background-color",
          "font-family",
          "font-size",
          "font-weight",
          "line-height",
          "padding",
          "margin",
          "gap",
          "border-radius",
          "box-shadow",
        ];
        const tokens: Record<string, { value: string; count: number }[]> = {};
        for (const key of props) {
          const counts = new Map<string, number>();
          for (const css of styles) {
            const value = css.getPropertyValue(key).trim();
            if (!value || value === "normal" || value === "none" || value === "0px" || value === "rgba(0, 0, 0, 0)") continue;
            counts.set(value, (counts.get(value) || 0) + 1);
          }
          tokens[key] = [...counts]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 12)
            .map(([value, count]) => ({ value: value.slice(0, 200), count }));
        }

        const names = new Set<string>();
        for (const sheet of Array.from(document.styleSheets)) {
          try {
            for (const rule of Array.from(sheet.cssRules)) {
              if (rule instanceof CSSStyleRule && /^(:root|html)$/.test(rule.selectorText)) {
                for (const name of Array.from(rule.style)) if (name.startsWith("--")) names.add(name);
              }
            }
          } catch {
            // Cross-origin stylesheets cannot be read.
          }
        }
        const root = getComputedStyle(document.documentElement);
        const cssVariables = [...names].slice(0, 100).map((name) => ({
          name,
          value: root.getPropertyValue(name).trim().slice(0, 200),
        }));
        const fonts = Array.from(document.fonts, (f) => ({
          family: f.family,
          weight: f.weight,
          style: f.style,
          status: f.status,
        })).slice(0, 40);
        return { sampleSize: nodes.length, tokens, cssVariables, fonts };
      }),
  );

  // --------------------------------------------------------------------- seo
  define(
    server,
    "audit_seo",
    "Audit SEO",
    "Read SEO-relevant metadata (title, description, canonical, robots, viewport, Open Graph, Twitter cards, hreflang, JSON-LD types), heading structure and image alt coverage, and list concrete issues found.",
    {},
    ({ page }) =>
      page.evaluate(() => {
        const meta = (sel: string) =>
          document.querySelector<HTMLMetaElement>(sel)?.content?.trim() || null;
        const title = document.title.trim();
        const description = meta('meta[name="description" i]');
        const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href ?? null;
        const viewport = meta('meta[name="viewport" i]');
        const robots = meta('meta[name="robots" i]');
        const lang = document.documentElement.lang || null;
        const pick = (prefix: string, attr: string) =>
          Object.fromEntries(
            Array.from(document.querySelectorAll<HTMLMetaElement>(`meta[${attr}^="${prefix}"]`))
              .slice(0, 20)
              .map((m) => [m.getAttribute(attr)!, m.content.slice(0, 300)]),
          );
        const headings = Array.from(document.querySelectorAll("h1,h2,h3,h4,h5,h6"));
        const counts = Object.fromEntries(
          [1, 2, 3, 4, 5, 6].map((n) => [`h${n}`, headings.filter((h) => h.localName === `h${n}`).length]),
        );
        const h1 = headings.filter((h) => h.localName === "h1").map((h) => (h as HTMLElement).innerText.trim().slice(0, 200)).slice(0, 10);
        const images = Array.from(document.images);
        const missingAlt = images.filter((i) => !i.hasAttribute("alt")).length;
        const jsonLdTypes: string[] = [];
        for (const s of Array.from(document.querySelectorAll('script[type="application/ld+json"]'))) {
          try {
            const data = JSON.parse(s.textContent || "null");
            for (const item of Array.isArray(data) ? data : [data]) {
              if (item?.["@type"]) jsonLdTypes.push(String(item["@type"]));
              for (const g of item?.["@graph"] ?? []) if (g?.["@type"]) jsonLdTypes.push(String(g["@type"]));
            }
          } catch {
            jsonLdTypes.push("(invalid JSON-LD)");
          }
        }
        const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]")).filter((a) => /^https?:/.test(a.protocol));
        const internalLinks = anchors.filter((a) => a.origin === location.origin).length;

        const issues: string[] = [];
        if (!title) issues.push("Missing <title>.");
        else if (title.length > 60) issues.push(`Title is ${title.length} characters; search results usually show about 60.`);
        else if (title.length < 15) issues.push("Title is very short.");
        if (!description) issues.push("Missing meta description.");
        else if (description.length < 70 || description.length > 160) issues.push(`Meta description is ${description.length} characters; 70 to 160 is typical.`);
        if (!counts.h1) issues.push("No <h1>.");
        if (counts.h1 > 1) issues.push(`${counts.h1} <h1> elements; one is conventional.`);
        if (!canonical) issues.push("No canonical link.");
        if (!viewport) issues.push("No viewport meta tag.");
        if (!lang) issues.push("<html> has no lang attribute.");
        if (missingAlt) issues.push(`${missingAlt} image(s) without an alt attribute.`);
        if (robots && /noindex/i.test(robots)) issues.push("Robots meta contains noindex.");

        return {
          title,
          titleLength: title.length,
          description,
          descriptionLength: description?.length ?? 0,
          canonical,
          robots,
          viewport,
          lang,
          openGraph: pick("og:", "property"),
          twitter: pick("twitter:", "name"),
          hreflang: Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="alternate"][hreflang]'), (l) => ({ lang: l.hreflang, url: l.href })).slice(0, 30),
          jsonLdTypes: [...new Set(jsonLdTypes)].slice(0, 20),
          headingCounts: counts,
          h1,
          outline: headings.slice(0, 40).map((h) => ({ level: Number(h.localName[1]), text: (h as HTMLElement).innerText.trim().slice(0, 100) })),
          images: { total: images.length, missingAlt },
          links: { internal: internalLinks, external: anchors.length - internalLinks },
          issues,
        };
      }),
  );

  // ----------------------------------------------------------- accessibility
  define(
    server,
    "audit_accessibility",
    "Audit accessibility",
    "Run the axe-core engine on the page. Returns violations ordered by impact, each with the rule, a help URL, WCAG tags and the failing elements (CSS selector, HTML snippet and how to fix). Automated checks catch only part of WCAG, so passing is not proof of compliance.",
    {
      tags: z
        .array(z.string().max(40))
        .max(10)
        .optional()
        .describe("Limit to axe rule tags, for example wcag2a, wcag2aa, wcag21aa, best-practice."),
    },
    async ({ page }, { tags }) => {
      const builder = new AxeBuilder({ page });
      if (tags?.length) builder.withTags(tags);
      const axe = await builder.analyze();
      const order = ["critical", "serious", "moderate", "minor"];
      const violations = [...axe.violations].sort(
        (a, b) => order.indexOf(a.impact ?? "minor") - order.indexOf(b.impact ?? "minor"),
      );
      const byImpact: Record<string, number> = {};
      for (const v of violations) byImpact[v.impact ?? "unknown"] = (byImpact[v.impact ?? "unknown"] ?? 0) + 1;
      const listed = cap(violations, 40);
      return {
        language: await page.evaluate(() => document.documentElement.lang || null),
        summary: {
          violations: violations.length,
          byImpact,
          passes: axe.passes.length,
          needsReview: axe.incomplete.length,
        },
        violations: listed.items.map((v) => ({
          id: v.id,
          impact: v.impact,
          help: v.help,
          helpUrl: v.helpUrl,
          tags: v.tags.filter((t) => t.startsWith("wcag") || t === "best-practice"),
          affectedElements: v.nodes.length,
          nodes: v.nodes.slice(0, 5).map((n) => ({
            selector: n.target.join(" "),
            html: n.html.slice(0, 200),
            fix: n.failureSummary?.slice(0, 300),
          })),
        })),
        needsReview: axe.incomplete.slice(0, 20).map((v) => ({ id: v.id, help: v.help, affectedElements: v.nodes.length })),
        truncated: listed.truncated,
      };
    },
  );

  // ------------------------------------------------------------------- links
  define(
    server,
    "extract_links",
    "Extract links",
    "List HTTP(S) links on the page with label, internal or external flag, rel and target. Reports totals so truncation is visible.",
    {
      scope: z.enum(["all", "internal", "external"]).default("all"),
      limit: z.number().int().min(1).max(500).default(100),
    },
    async ({ page }, { scope, limit }) => {
      const all = await page.evaluate(() =>
        Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))
          .filter((a) => /^https?:/.test(a.protocol))
          .map((a) => ({
            url: a.href.slice(0, 2048),
            label: (a.innerText || a.textContent || a.getAttribute("aria-label") || "").trim().slice(0, 120),
            internal: a.origin === location.origin,
            rel: a.rel || undefined,
            target: a.target || undefined,
          })),
      );
      const filtered = all.filter((l) => scope === "all" || (scope === "internal") === l.internal);
      const listed = cap(filtered, limit);
      return { links: listed.items, total: listed.total, truncated: listed.truncated };
    },
  );

  // ------------------------------------------------------------------ assets
  define(
    server,
    "extract_assets",
    "Extract assets",
    "List every resource the page loaded, grouped by type (image, script, stylesheet, font, media, fetch/xhr), with HTTP status and declared size. Also lists requests that were blocked because their origin is not in ILOVEWEB_ORIGINS, which explains missing third-party assets.",
    {
      limitPerType: z.number().int().min(1).max(300).default(60),
    },
    async ({ diag }, { limitPerType }) => {
      const groups: Record<string, { url: string; status: number; bytes?: number }[]> = {};
      for (const r of diag.responses) {
        if (r.url.startsWith("data:")) continue;
        (groups[r.type] ??= []).push({ url: r.url, status: r.status, bytes: r.bytes });
      }
      const types = Object.fromEntries(
        Object.entries(groups).map(([type, list]) => {
          const listed = cap(list, limitPerType);
          return [
            type,
            {
              total: listed.total,
              declaredBytes: list.reduce((sum, r) => sum + (r.bytes ?? 0), 0),
              truncated: listed.truncated,
              items: listed.items,
            },
          ];
        }),
      );
      const blocked = cap(diag.blocked, 40);
      return {
        types,
        blockedRequests: { total: blocked.total, truncated: blocked.truncated, items: blocked.items },
      };
    },
  );

  // ---------------------------------------------------------------- snapshot
  define(
    server,
    "get_page_snapshot",
    "Get page snapshot",
    "Return the page's accessibility tree as compact YAML (roles, names, structure, links, form controls). This is the cheapest way to understand a page's content and structure. Optionally scope it to one element.",
    {
      selector: z.string().max(500).optional().describe("Scope the snapshot to this CSS selector. Defaults to body."),
      maxChars: z.number().int().min(1000).max(50000).default(12000),
    },
    async ({ page, url }, { selector, maxChars }) => {
      const root = page.locator(`css=${selector || "body"}`).first();
      if (!(await root.count())) throw new Error(`No element matches "${selector}".`);
      const yaml = await root.ariaSnapshot();
      return {
        url,
        title: await page.title(),
        snapshot: yaml.slice(0, maxChars),
        totalChars: yaml.length,
        truncated: yaml.length > maxChars,
      };
    },
  );

  // ------------------------------------------------------------------ health
  define(
    server,
    "check_page_health",
    "Check page health",
    "Report what went wrong while the page loaded: JavaScript exceptions, console errors and warnings, failed requests, HTTP 4xx/5xx responses, and requests blocked by the origin allowlist. Also returns load timing, First Contentful Paint, Largest Contentful Paint and layout shift.",
    {
      observeMs: z.number().int().min(0).max(5000).default(1000).describe("Extra time to watch for late errors."),
    },
    async ({ page, diag }, { observeMs }) => {
      if (observeMs) await page.waitForTimeout(observeMs);
      const timing = await page.evaluate(
        () =>
          new Promise<Json>((resolve) => {
            let lcp: number | null = null;
            let cls = 0;
            try {
              new PerformanceObserver((list) => {
                for (const e of list.getEntries()) lcp = e.startTime;
              }).observe({ type: "largest-contentful-paint", buffered: true });
              new PerformanceObserver((list) => {
                for (const e of list.getEntries() as unknown as { hadRecentInput: boolean; value: number }[]) {
                  if (!e.hadRecentInput) cls += e.value;
                }
              }).observe({ type: "layout-shift", buffered: true });
            } catch {
              // Unsupported entry types are reported as null.
            }
            setTimeout(() => {
              const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
              const fcp = performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? null;
              const round = (n: number | null | undefined) => (n == null ? null : Math.round(n));
              resolve({
                ttfbMs: round(nav?.responseStart),
                domContentLoadedMs: round(nav?.domContentLoadedEventEnd),
                loadMs: round(nav?.loadEventEnd),
                firstContentfulPaintMs: round(fcp),
                largestContentfulPaintMs: round(lcp),
                cumulativeLayoutShift: Math.round(cls * 1000) / 1000,
              });
            }, 200);
          }),
      );
      const httpErrors = diag.responses.filter((r) => r.status >= 400);
      const errors = diag.console.filter((c) => c.type === "error");
      const warnings = diag.console.filter((c) => c.type === "warning");
      const declaredBytes = diag.responses.reduce((s, r) => s + (r.bytes ?? 0), 0);
      return {
        summary: {
          javascriptExceptions: diag.pageErrors.length,
          consoleErrors: errors.length,
          consoleWarnings: warnings.length,
          failedRequests: diag.failed.length,
          httpErrors: httpErrors.length,
          blockedRequests: diag.blocked.length,
          requests: diag.responses.length,
          declaredBytes,
        },
        timing,
        javascriptExceptions: diag.pageErrors.slice(0, 20),
        consoleErrors: errors.slice(0, 30),
        consoleWarnings: warnings.slice(0, 10),
        failedRequests: diag.failed.slice(0, 30),
        httpErrors: httpErrors.slice(0, 30),
        blockedRequests: diag.blocked.slice(0, 30),
      };
    },
  );

  // -------------------------------------------------------------------- tech
  define(
    server,
    "detect_technologies",
    "Detect technologies",
    "Detect the frameworks, libraries, CSS frameworks, CMS and platform behind a page from globals, DOM markers, meta generator tags and loaded resource URLs. Each result includes its evidence.",
    {},
    async ({ page, diag }) => {
      const urls = diag.responses.map((r) => r.url);
      const found = await page.evaluate((resourceUrls) => {
        const w = window as unknown as Record<string, unknown>;
        const out: { name: string; evidence: string }[] = [];
        const add = (name: string, evidence: string) => {
          if (!out.some((o) => o.name === name)) out.push({ name, evidence });
        };
        const q = (s: string) => document.querySelector(s);
        const anyUrl = (re: RegExp) => resourceUrls.find((u) => re.test(u));

        const gen = document.querySelector<HTMLMetaElement>('meta[name="generator" i]')?.content;
        if (gen) add(`Generator: ${gen.slice(0, 80)}`, "meta generator");
        if (w.__NEXT_DATA__ || q("#__next")) add("Next.js", "__NEXT_DATA__ or #__next");
        if (w.__NUXT__ || q("#__nuxt")) add("Nuxt", "__NUXT__ or #__nuxt");
        if (w.___gatsby || q("#___gatsby")) add("Gatsby", "#___gatsby");
        if (q("astro-island, [data-astro-cid]") || /astro/i.test(gen ?? "")) add("Astro", "astro-island or data-astro-cid");
        if (w.__REACT_DEVTOOLS_GLOBAL_HOOK__ && q("[data-reactroot], #root, #__next")) add("React", "devtools hook and root node");
        else if (q("[data-reactroot]")) add("React", "data-reactroot");
        if (w.__VUE__ || q("[data-v-app], [data-server-rendered]") || q("#app.__vue_app__")) add("Vue", "Vue app markers");
        if (q("[ng-version]")) add("Angular", `ng-version ${q("[ng-version]")!.getAttribute("ng-version")}`);
        if (q('[class*="svelte-"]')) add("Svelte", "svelte-* classes");
        if (w.jQuery) add("jQuery", `version ${(w.jQuery as { fn?: { jquery?: string } }).fn?.jquery ?? "unknown"}`);
        if (w.Alpine || q("[x-data]")) add("Alpine.js", "Alpine global or x-data");
        if (q("[hx-get],[hx-post]")) add("htmx", "hx-* attributes");
        if (w.Shopify) add("Shopify", "Shopify global");
        if (anyUrl(/\/wp-content\/|\/wp-includes\//)) add("WordPress", "wp-content URL");
        if (q("html[data-wf-page]")) add("Webflow", "data-wf-page");
        if (anyUrl(/framer(usercontent)?\.com/)) add("Framer", "Framer URL");
        if (anyUrl(/bootstrap(\.min)?\.(css|js)|\/bootstrap@/)) add("Bootstrap", "bootstrap asset");
        if (anyUrl(/tailwind/i)) add("Tailwind CSS", "tailwind asset");
        if (anyUrl(/fonts\.googleapis\.com/)) add("Google Fonts", "fonts.googleapis.com request");
        if (anyUrl(/googletagmanager\.com|google-analytics\.com/)) add("Google Analytics or Tag Manager", "request URL");
        return out;
      }, urls);
      const blockedHosts = [...new Set(diag.blocked.map((b) => { try { return new URL(b.url).host; } catch { return b.url; } }))].slice(0, 30);
      return {
        technologies: found,
        note: "Third-party origins that are not in ILOVEWEB_ORIGINS are not loaded, so tools served from them can be missed.",
        blockedHosts,
      };
    },
  );
}

// ------------------------------------------------------------------ helpers

/** Runs inside the page. */
function measureOverflow() {
  const viewport = document.documentElement.clientWidth;
  const scrollWidth = document.documentElement.scrollWidth;
  const overflow = Math.max(0, scrollWidth - viewport);

  const cssPath = (el: Element): string => {
    const unique = (id: string) => document.querySelectorAll("#" + CSS.escape(id)).length === 1;
    if (el.id && unique(el.id)) return "#" + CSS.escape(el.id);
    const parts: string[] = [];
    let node: Element | null = el;
    while (node && node !== document.documentElement) {
      if (node.id && unique(node.id)) {
        parts.unshift("#" + CSS.escape(node.id));
        break;
      }
      const parent: Element | null = node.parentElement;
      const classes = Array.from(node.classList).slice(0, 2).map((c) => "." + CSS.escape(c)).join("");
      let part = node.localName + classes;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.localName === node!.localName);
        if (same.length > 1) part += `:nth-of-type(${same.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(" > ");
  };

  const clippedByAncestor = (el: Element) => {
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o !== "visible") return true;
    }
    return false;
  };

  const offenders: Element[] = [];
  if (overflow) {
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const rect = el.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || rect.right <= viewport + 1) continue;
      const style = getComputedStyle(el);
      if (style.visibility === "hidden" || style.display === "none" || style.position === "fixed") continue;
      if (clippedByAncestor(el)) continue;
      offenders.push(el);
    }
  }
  const set = new Set(offenders);
  const deepest = offenders.filter((el) => !offenders.some((o) => o !== el && el.contains(o)));
  const culprits = deepest
    .map((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {
        selector: cssPath(el),
        tag: el.localName,
        overshootPx: Math.round(rect.right - viewport),
        widthPx: Math.round(rect.width),
        cssWidth: style.width,
        minWidth: style.minWidth,
        position: style.position,
        display: style.display,
        text: ((el as HTMLElement).innerText ?? "").trim().slice(0, 60),
      };
    })
    .sort((a, b) => b.overshootPx - a.overshootPx)
    .slice(0, 10);
  return {
    viewport,
    scrollWidth,
    overflow,
    culprits,
    overflowingElements: set.size,
  };
}

/** Matched author CSS rules for the nth element matching `selector`, via the DevTools protocol. */
async function matchedRules(page: Page, selector: string, index: number) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const sheets = new Map<string, string>();
    cdp.on("CSS.styleSheetAdded", ({ header }) =>
      sheets.set(header.styleSheetId, header.sourceURL || (header.isInline ? "inline <style>" : "stylesheet")),
    );
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeIds } = await cdp.send("DOM.querySelectorAll", { nodeId: root.nodeId, selector });
    if (!nodeIds[index]) throw new Error("Element not found through the DevTools protocol.");
    const matched = await cdp.send("CSS.getMatchedStylesForNode", { nodeId: nodeIds[index] });
    const declarations = (props: { name: string; value: string; important?: boolean; disabled?: boolean; implicit?: boolean }[]) =>
      props
        .filter((p) => !p.implicit && !p.disabled)
        .map((p) => `${p.name}: ${p.value}${p.important ? " !important" : ""}`);
    const rules = (matched.matchedCSSRules ?? [])
      .filter((m) => m.rule.origin !== "user-agent")
      .map((m) => ({
        selector: m.rule.selectorList.text,
        source: `${(m.rule.styleSheetId && sheets.get(m.rule.styleSheetId)) || "unknown"}${
          m.rule.style.range ? `:${m.rule.style.range.startLine + 1}` : ""
        }`,
        media: m.rule.media?.map((x) => x.text).join(", ") || undefined,
        declarations: declarations(m.rule.style.cssProperties),
      }))
      .slice(-40);
    return {
      order: "ascending precedence: later rules win",
      inlineStyle: declarations(matched.inlineStyle?.cssProperties ?? []),
      rules,
    };
  } finally {
    await cdp.detach().catch(() => {});
  }
}
