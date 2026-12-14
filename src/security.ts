const SENSITIVE_HEADER_NAMES = new Set([
  "apikey",
  "api-key",
  "x-api-key",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-amz-security-token",
]);

const MAX_ERROR_BODY_LENGTH = 1024;

/**
 * Strips credentials, query parameters (such as presigned signatures/tokens), and fragments from a URL
 * before it is written to logs or error messages.
 */
export function sanitizeUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = "";
    parsed.password = "";
    const hadQuery = parsed.search.length > 0;
    parsed.search = "";
    parsed.hash = "";
    return hadQuery ? `${parsed.toString()}?[REDACTED]` : parsed.toString();
  } catch {
    let fallback = rawUrl.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, "$1");
    const hashIndex = fallback.indexOf("#");
    if (hashIndex !== -1) {
      fallback = fallback.slice(0, hashIndex);
    }
    const queryIndex = fallback.indexOf("?");
    if (queryIndex !== -1) {
      return `${fallback.slice(0, queryIndex)}?[REDACTED]`;
    }
    return fallback;
  }
}

/**
 * Returns a copy of HTTP headers with sensitive authentication values redacted.
 */
export function sanitizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) {
    return result;
  }

  const normalized = new Headers(headers);
  normalized.forEach((value, key) => {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      result[key] = "[REDACTED]";
    } else {
      result[key] = value;
    }
  });

  return result;
}

/**
 * Redacts known secret values, common auth headers, and presigned URL query parameters from arbitrary text
 * (e.g., error messages or HTTP response bodies) and truncates excessively long payloads.
 */
export function sanitizeText(text: string, secrets: readonly string[] = [], maxLength = MAX_ERROR_BODY_LENGTH): string {
  let sanitized = text;

  for (const secret of secrets) {
    if (!secret) continue;
    sanitized = sanitized.split(secret).join("[REDACTED]");
    const encoded = encodeURIComponent(secret);
    if (encoded !== secret) {
      sanitized = sanitized.split(encoded).join("[REDACTED]");
    }
  }

  // Redact any presigned or query-bearing URLs embedded in error text
  sanitized = sanitized.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => sanitizeUrl(match));

  // Redact echoed Authorization / apikey header values (plain or JSON-quoted) if present in error bodies
  sanitized = sanitized.replace(
    /(["']?(?:apikey|api-key|x-api-key|authorization|proxy-authorization)["']?\s*[:=]\s*["']?)(?:(?:Bearer|Basic)\s+)?[^\s"',;}]+/gi,
    "$1[REDACTED]",
  );

  if (maxLength > 0 && sanitized.length > maxLength) {
    return `${sanitized.slice(0, maxLength)}...[truncated]`;
  }

  return sanitized;
}
