# ILoveWeb MCP

Inspect a website from a coding agent using eight local MCP tools. A fresh Chromium session opens for each call. No extension, API key or external AI service is required.

## Quick start

Use Node.js 24 and npm. Run from the cloned repository.

```sh
npm ci
npx playwright install chromium
npm run check
npm test
```

For an existing compatible Chromium installation set CHROMIUM_PATH to the executable. The test launches a temporary local web server and calls every tool through a real MCP client.

## Connect Codex

Add this to ~/.codex/config.toml, adjusting the absolute path and the exact origins. Restart the client after editing.

```toml
[mcp_servers.iloveweb]
command = "node"
args = ["/absolute/path/iloveweb-mcp/server.ts"]

[mcp_servers.iloveweb.env]
ILOVEWEB_ORIGINS = "http://localhost:3000,https://www.cit.org.in"
```

On Windows use a path such as "C:/Projects/iloveweb-mcp/server.ts". Other stdio clients can use the same command, arguments and environment. Start your website separately.

Try asking your agent to do the following.

> Check http://localhost:3000/ at 375, 768 and 1440 pixels. Inspect the first overflow candidate and capture a screenshot at the failing width. Suggest a minimal CSS fix. After I apply it, rerun the checks and compare the results.

## Tools

All tools take a URL in `url`. Optional `width` and `height` default to 1440 and 900 CSS pixels.

| Tool                  | Result                                                                                                                |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| test_responsiveness   | Horizontal overflow in pixels and candidate elements at up to six widths. Pass `widths` to override [375, 768, 1440]. |
| inspect_element       | First match for required CSS `selector`, bounding box and computed layout and typography                              |
| capture_screenshot    | JPEG of the viewport                                                                                                  |
| extract_design_system | Frequent CSS values sampled from the first 3,000 body descendants                                                     |
| audit_seo             | Title, description, canonical URL, H1 text and missing alt count                                                      |
| audit_accessibility   | Document language, missing alt attributes and possibly unnamed controls                                               |
| extract_assets        | HTTP image, script and stylesheet URLs                                                                                |
| extract_links         | Up to 100 HTTP links and labels                                                                                       |

## Scope and limits

- Use trusted sites only. ILOVEWEB_ORIGINS is a comma-separated list of exact origins including scheme and nondefault port, without paths or trailing slashes. Empty denies all. Include trusted CDN origins if needed.
- Use final URLs directly. Routed requests reject redirects and methods other than GET and HEAD. Service workers and WebSockets are blocked. Login flows, POST-based data and third-party assets may be missing.
- Run locally in an isolated environment. Request filtering is not a network sandbox. Pages run JavaScript and may contain malicious instructions. Treat all results as untrusted data. Screenshots and URLs may contain sensitive information visible to the calling agent.
- Checks cover the main document after load. Late rendering, frames, shadow DOM and animations can affect results. Resizing simulates viewport widths only. Overflow candidates can include intentional offscreen elements. Accessibility checks are partial and cannot establish compliance.
- The server does not edit source files. A coding agent can use its own editor and rerun the tools to verify changes.
