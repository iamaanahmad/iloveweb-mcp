import { chromium, type Browser, type Page } from "playwright";
import { allowedOrigins, isAllowed } from "./config.js";

export interface VisitInput {
  url: string;
  width: number;
  height: number;
  waitUntil: "load" | "domcontentloaded" | "networkidle";
  waitForSelector?: string;
}

export interface Diagnostics {
  console: { type: string; text: string; source?: string }[];
  pageErrors: string[];
  failed: { url: string; method: string; reason: string }[];
  blocked: { url: string; reason: string }[];
  responses: {
    url: string;
    status: number;
    type: string;
    bytes?: number;
  }[];
}

export interface VisitContext {
  page: Page;
  url: string;
  diag: Diagnostics;
}

const MAX_RECORDS = 2000;
const IDLE_CLOSE_MS = 60_000;

let browserPromise: Promise<Browser> | undefined;
let active = 0;
let idleTimer: NodeJS.Timeout | undefined;

function friendlyLaunchError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/Executable doesn't exist|executable doesn't exist/i.test(message)) {
    return new Error(
      "Chromium is not installed. Run `npx playwright install chromium` or set CHROMIUM_PATH to a Chromium executable.",
    );
  }
  return error instanceof Error ? error : new Error(message);
}

async function getBrowser() {
  if (browserPromise) {
    const existing = await browserPromise.catch(() => undefined);
    if (existing?.isConnected()) return existing;
    browserPromise = undefined;
  }
  const launching = chromium
    .launch({ executablePath: process.env.CHROMIUM_PATH || undefined })
    .catch((error) => {
      if (browserPromise === launching) browserPromise = undefined;
      throw friendlyLaunchError(error);
    });
  browserPromise = launching;
  return launching;
}

export async function closeBrowser() {
  const pending = browserPromise;
  browserPromise = undefined;
  if (idleTimer) clearTimeout(idleTimer);
  const browser = await pending?.catch(() => undefined);
  await browser?.close().catch(() => {});
}

function scheduleIdleClose() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (active === 0) void closeBrowser();
  }, IDLE_CLOSE_MS);
  idleTimer.unref();
}

function push<T>(list: T[], item: T) {
  if (list.length < MAX_RECORDS) list.push(item);
}

function denied(url: string) {
  let origin = url;
  try {
    origin = new URL(url).origin;
  } catch {}
  const list = allowedOrigins();
  return new Error(
    `Origin denied: ${origin}. Allowed origins: ${
      list.length ? list.join(", ") : "none"
    }. Set ILOVEWEB_ORIGINS to a comma-separated list of trusted origins (for example http://localhost:*).`,
  );
}

/**
 * Open one isolated browser context, navigate to the URL and run `work`.
 * Every request the page makes is checked against the origin allowlist.
 * Redirects are followed only when the target is also allowed.
 */
export async function visit<T>(
  input: VisitInput,
  work: (ctx: VisitContext) => Promise<T>,
): Promise<T> {
  if (!isAllowed(input.url)) throw denied(input.url);

  active++;
  if (idleTimer) clearTimeout(idleTimer);
  const browser = await getBrowser().catch((error) => {
    active--;
    throw error;
  });
  const context = await browser.newContext({
    viewport: { width: input.width, height: input.height },
    serviceWorkers: "block",
    acceptDownloads: false,
  });

  try {
    const page = await context.newPage();
    page.setDefaultTimeout(12_000);

    const diag: Diagnostics = {
      console: [],
      pageErrors: [],
      failed: [],
      blocked: [],
      responses: [],
    };
    const blockedUrls = new Set<string>();
    const block = (url: string, reason: string) => {
      blockedUrls.add(url);
      push(diag.blocked, { url: url.slice(0, 500), reason });
    };

    page.on("console", (msg) => {
      if (["error", "warning"].includes(msg.type())) {
        push(diag.console, {
          type: msg.type(),
          text: msg.text().slice(0, 500),
          source: msg.location().url || undefined,
        });
      }
    });
    page.on("pageerror", (error) =>
      push(diag.pageErrors, String(error.message ?? error).slice(0, 500)),
    );
    page.on("requestfailed", (request) => {
      if (blockedUrls.has(request.url())) return;
      push(diag.failed, {
        url: request.url().slice(0, 500),
        method: request.method(),
        reason: request.failure()?.errorText ?? "failed",
      });
    });
    page.on("response", (response) => {
      const length = Number(response.headers()["content-length"]);
      push(diag.responses, {
        url: response.url().slice(0, 500),
        status: response.status(),
        type: response.request().resourceType(),
        bytes: Number.isFinite(length) ? length : undefined,
      });
    });

    await context.routeWebSocket("**/*", (socket) => socket.close());
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = request.url();
      if (!["GET", "HEAD"].includes(request.method())) {
        block(url, `method ${request.method()} not allowed`);
        return route.abort();
      }
      if (!isAllowed(url)) {
        block(url, "origin not allowed");
        return route.abort();
      }
      try {
        const response = await route.fetch({ maxRedirects: 0, timeout: 10_000 });
        const status = response.status();
        if (status >= 300 && status < 400) {
          let target = "";
          try {
            target = new URL(response.headers()["location"] ?? "", url).href;
          } catch {}
          if (!target || !isAllowed(target)) {
            block(url, `redirect to disallowed target ${target || "(none)"}`);
            return route.abort();
          }
        }
        await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => {});
      }
    });

    const response = await page.goto(input.url, { waitUntil: input.waitUntil });
    if (!response) throw new Error("Navigation produced no response.");
    if (!response.ok()) {
      throw new Error(`Navigation failed: HTTP ${response.status()} for ${input.url}`);
    }
    if (!isAllowed(page.url())) throw denied(page.url());
    if (input.waitForSelector) {
      await page.waitForSelector(input.waitForSelector, { timeout: 8000 });
    }
    await page.evaluate(() =>
      Promise.race([
        document.fonts.ready.then(() => true),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]),
    );

    return await work({ page, url: page.url(), diag });
  } finally {
    await context.close().catch(() => {});
    active--;
    if (active === 0) scheduleIdleClose();
  }
}
