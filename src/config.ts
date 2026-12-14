/**
 * Origin allowlist. Everything is denied unless listed in ILOVEWEB_ORIGINS.
 *
 * Entries are comma-separated exact origins, e.g. `https://example.com`.
 * A port wildcard is allowed for local development: `http://localhost:*`.
 */

export interface OriginMatcher {
  allows(raw: string): boolean;
  describe(): string[];
}

export function parseOrigins(
  value: string,
  warn: (message: string) => void = (m) => console.error(m),
): OriginMatcher {
  const exact = new Set<string>();
  const wildcards: { protocol: string; hostname: string }[] = [];

  for (const entry of value.split(",").map((s) => s.trim()).filter(Boolean)) {
    try {
      if (entry.endsWith(":*")) {
        const u = new URL(entry.slice(0, -2));
        if (!["http:", "https:"].includes(u.protocol) || u.pathname !== "/") {
          throw new Error("bad wildcard");
        }
        wildcards.push({ protocol: u.protocol, hostname: u.hostname });
      } else {
        const u = new URL(entry);
        if (!["http:", "https:"].includes(u.protocol) || u.origin === "null") {
          throw new Error("bad origin");
        }
        exact.add(u.origin);
      }
    } catch {
      warn(`iloveweb: ignoring invalid ILOVEWEB_ORIGINS entry "${entry}"`);
    }
  }

  return {
    allows(raw) {
      let u: URL;
      try {
        u = new URL(raw);
      } catch {
        return false;
      }
      if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) {
        return false;
      }
      if (exact.has(u.origin)) return true;
      return wildcards.some(
        (w) => w.protocol === u.protocol && w.hostname === u.hostname,
      );
    },
    describe() {
      return [...exact, ...wildcards.map((w) => `${w.protocol}//${w.hostname}:*`)];
    },
  };
}

const matcher = parseOrigins(process.env.ILOVEWEB_ORIGINS ?? "");

export const isAllowed = (raw: string) => matcher.allows(raw);
export const allowedOrigins = () => matcher.describe();
