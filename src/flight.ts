/**
 * Utilities for parsing Next.js Server Action IDs from JS chunks
 * and decoding Next.js React Flight (`text/x-component` / `__next_f`) payloads.
 */

export function extractServerActions(jsSource: string): Record<string, string> {
  const actions: Record<string, string> = {};
  const re =
    /createServerReference\)\(\s*["']([0-9a-f]{32,64})["']\s*,[^,]+,[^,]+,[^,]+,\s*["']([^"']+)["']\s*\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(jsSource)) !== null) {
    const [, id, name] = match;
    if (id && name) {
      actions[name] = id;
    }
  }
  return actions;
}

/**
 * Extract the concatenated Flight string from HTML containing `self.__next_f.push([1,"..."])`.
 */
export function extractFlightFromHtml(html: string): string {
  const chunks: string[] = [];
  const re = /self\.__next_f\.push\(\[1,"((?:\\.|[^"\\])*)"\]\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(html)) !== null) {
    try {
      chunks.push(JSON.parse(`"${match[1]}"`) as string);
    } catch {
      // Ignore malformed chunk
    }
  }
  return chunks.join("");
}

/**
 * Parse a Next.js Flight payload into a map of chunk ID -> raw parsed JSON/string value,
 * and resolve Flight `$` references (`$xx`, `$@xx`, `$undefined`, `$D...`, etc.).
 */
export function parseFlightRows(payload: string): Map<string, unknown> {
  const rawRows = new Map<string, unknown>();
  const lines = payload.split(/\r?\n/);

  for (const line of lines) {
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    if (colonIdx <= 0) continue;

    const id = line.slice(0, colonIdx).trim();
    if (!/^[0-9a-zA-Z_-]+$/.test(id)) continue;

    const body = line.slice(colonIdx + 1);
    // Skip module import / hint / error / text rows that aren't JSON data
    if (
      body.startsWith("I[") ||
      body.startsWith("HL[") ||
      body.startsWith("E{") ||
      body.startsWith("T")
    ) {
      continue;
    }

    try {
      rawRows.set(id, JSON.parse(body));
    } catch {
      rawRows.set(id, body);
    }
  }

  return rawRows;
}

export function resolveFlightValue(
  value: unknown,
  rows: Map<string, unknown>,
  seen = new Set<string>(),
): unknown {
  if (typeof value === "string") {
    if (value === "$undefined") return undefined;
    if (value === "$NaN") return Number.NaN;
    if (value === "$Infinity") return Number.POSITIVE_INFINITY;
    if (value === "$-Infinity") return Number.NEGATIVE_INFINITY;
    if (value.startsWith("$D")) return value.slice(2);
    if (value.startsWith("$n")) return value.slice(2);
    if (value.startsWith("$$")) return value.slice(1);

    const refMatch = /^\$@?([0-9a-fA-F]+)$/.exec(value);
    if (refMatch) {
      const refId = refMatch[1]!;
      if (rows.has(refId) && !seen.has(refId)) {
        const nextSeen = new Set(seen);
        nextSeen.add(refId);
        return resolveFlightValue(rows.get(refId), rows, nextSeen);
      }
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => resolveFlightValue(item, rows, seen));
  }

  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = resolveFlightValue(v, rows, seen);
    }
    return out;
  }

  return value;
}

export function parseFlightPayload(payload: string): unknown[] {
  const rows = parseFlightRows(payload);
  const resolved: unknown[] = [];
  for (const [id, val] of rows) {
    resolved.push(resolveFlightValue(val, rows, new Set([id])));
  }
  return resolved;
}

/**
 * Recursively walk any parsed Flight object tree and collect nodes matching a predicate.
 */
export function collectNodes<T>(
  root: unknown,
  predicate: (node: Record<string, unknown>) => node is Record<string, unknown> & T,
): T[] {
  const found: T[] = [];
  const visited = new Set<object>();

  function walk(node: unknown): void {
    if (node === null || typeof node !== "object") return;
    if (visited.has(node)) return;
    visited.add(node);

    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    const obj = node as Record<string, unknown>;
    if (predicate(obj)) {
      found.push(obj as T);
    }
    for (const val of Object.values(obj)) {
      walk(val);
    }
  }

  walk(root);
  return found;
}
