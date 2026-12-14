# iloveweb-mcp

An [MCP](https://modelcontextprotocol.io) server that gives AI coding agents eyes on a live web page. It drives a real Chromium browser and reports what a front-end developer would check in DevTools: layout overflow, computed and matched CSS, accessibility, SEO, console errors, load timing and screenshots.

It is the AI-agent counterpart of the [ILoveWeb browser extension](https://github.com/iamaanahmad/iloveweb), built with reference to the extension's tools. It runs locally over stdio and needs no extension, API key or external AI service.

## Why use it

An agent that edits CSS without seeing the result guesses. With this server it can run a loop:

1. Look at the page (`get_page_snapshot`, `capture_screenshot`).
2. Find the problem (`test_responsiveness`, `check_page_health`, `audit_accessibility`).
3. Find the cause (`inspect_element` returns the CSS rules that apply, with file and line).
4. Edit the source with its own tools.
5. Rerun the same check to confirm the fix.

## Install

Requires Node.js 20 or newer.

```sh
npx playwright install chromium   # one time, downloads the browser
```

Add the server to your MCP client. Most clients accept this shape:

```json
{
  "mcpServers": {
    "iloveweb": {
      "command": "npx",
      "args": ["-y", "iloveweb-mcp"],
      "env": { "ILOVEWEB_ORIGINS": "http://localhost:*" }
    }
  }
}
```

<details>
<summary>Codex (<code>~/.codex/config.toml</code>)</summary>

```toml
[mcp_servers.iloveweb]
command = "npx"
args = ["-y", "iloveweb-mcp"]

[mcp_servers.iloveweb.env]
ILOVEWEB_ORIGINS = "http://localhost:*,https://staging.example.com"
```

</details>

<details>
<summary>Claude Code</summary>

```sh
claude mcp add iloveweb --env ILOVEWEB_ORIGINS="http://localhost:*" -- npx -y iloveweb-mcp
```

</details>

<details>
<summary>Kiro (<code>.kiro/settings/mcp.json</code>)</summary>

Use the JSON shape above.

</details>

On Windows, if `npx` is not found by your client, use `"command": "cmd"` with `"args": ["/c", "npx", "-y", "iloveweb-mcp"]`.

Restart the client after editing its configuration. Start your website separately, then ask your agent:

> Check http://localhost:3000/ at 375, 768 and 1440 pixels. Inspect the first overflow culprit, show me a screenshot at the failing width, and suggest a minimal CSS fix. After I apply it, rerun the check.

## Configuration

| Variable | Purpose |
| --- | --- |
| `ILOVEWEB_ORIGINS` | Required. Comma-separated origins the browser may load. Everything else is denied. |
| `CHROMIUM_PATH` | Optional. Use an existing Chromium or Chrome executable instead of Playwright's download. |

`ILOVEWEB_ORIGINS` entries are exact origins with scheme and non-default port, no path: `https://example.com`, `http://localhost:3000`. For local development, `http://localhost:*` allows any port on that host. `localhost` and `127.0.0.1` are different origins, so list the one you use. Add CDN origins if the page needs them to render.

## Tools

Every tool takes these inputs:

| Input | Default | Purpose |
| --- | --- | --- |
| `url` | required | Page to open. Its origin must be allowed. |
| `width`, `height` | 1440, 900 | Viewport in CSS pixels. |
| `waitUntil` | `load` | `load`, `domcontentloaded` or `networkidle`. Use `networkidle` for client-rendered apps. |
| `waitForSelector` | none | Wait for this CSS selector before running the tool. |

| Tool | What it returns |
| --- | --- |
| `get_page_snapshot` | The accessibility tree as compact YAML: roles, names, headings, links, form controls. The cheapest way to understand a page. Optional `selector` scope. |
| `check_page_health` | JavaScript exceptions, console errors and warnings, failed requests, HTTP 4xx/5xx, blocked requests, and timing (TTFB, FCP, LCP, CLS). |
| `test_responsiveness` | Horizontal overflow at up to six `widths` (default 375, 768, 1440). Lists the deepest offending elements with a unique CSS selector, overshoot in pixels, width and position. Ignores scrollable or clipped containers. |
| `inspect_element` | One element by `selector` (and `index`): attributes, text, outerHTML, box, key computed styles, and the matched author CSS rules with file and line. `state` of `hover` or `focus` applies the real state first. |
| `capture_screenshot` | JPEG or PNG of the viewport, the full page (capped at 12000 px) or one `selector`. |
| `audit_accessibility` | [axe-core](https://github.com/dequelabs/axe-core) violations ordered by impact, with WCAG tags, help URLs, failing selectors and fix hints. Optional `tags`. |
| `audit_seo` | Title, description, canonical, robots, viewport, Open Graph, Twitter, hreflang, JSON-LD types, heading outline, alt coverage and a list of concrete issues. |
| `extract_design_system` | Most used colors, fonts, sizes, spacing, radii and shadows, plus `:root` CSS variables and loaded web fonts. |
| `extract_assets` | Every loaded resource by type with status and declared size, and the requests that were blocked. |
| `extract_links` | HTTP(S) links with label, internal or external flag and rel. Reports totals and truncation. |
| `detect_technologies` | Frameworks, libraries, CMS and CSS frameworks, each with evidence. |

All tools are read-only. The server never edits files.

## Security

- **Allowlist.** Pages and every sub-request must match `ILOVEWEB_ORIGINS`. An empty list denies everything.
- **Redirects.** A redirect is followed only if its target is also allowed. Otherwise the request is aborted before it is sent.
- **Methods.** Only GET and HEAD are sent. WebSockets and service workers are blocked.
- **Isolation.** Each call gets a fresh browser context with no cookies or storage. One Chromium process is reused between calls and closes after 60 seconds idle.

Limits you should know:

- Request filtering is not a network sandbox. Pages run JavaScript. Use trusted sites, run the server locally, and treat results as untrusted data that may contain instructions aimed at your agent.
- Screenshots and results can include sensitive information visible to the calling agent.
- Login flows, POST-based data and assets from origins you did not allow are missing from results. `extract_assets` and `check_page_health` list what was blocked.
- Checks run on the main document after load. Frames, closed shadow DOM and late animations can affect results. Automated accessibility checks cover only part of WCAG.

## Troubleshooting

| Message | Fix |
| --- | --- |
| `Origin denied` | Add the site's origin to `ILOVEWEB_ORIGINS` and restart the client. |
| `Chromium is not installed` | Run `npx playwright install chromium`, or set `CHROMIUM_PATH`. |
| `Navigation failed: HTTP 404` | Check the URL and that your dev server is running. |
| Page renders empty | Use `waitUntil: "networkidle"` or `waitForSelector`. |
| Fonts or images missing | Allow their CDN origin. |

## Development

```sh
git clone https://github.com/iamaanahmad/iloveweb.git
cd iloveweb/iloveweb-mcp
npm ci
npx playwright install chromium
npm test        # builds, then runs unit and end-to-end tests
```

The end-to-end test starts a local web server and calls every tool through a real MCP client.

## License

MIT
