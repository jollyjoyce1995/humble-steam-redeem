/**
 * Token-based fuzzy string matching (Levenshtein ratio, tokenSortRatio, tokenSetRatio)
 * used for matching Humble Bundle game titles against owned Steam apps.
 */

export function normalizeTitle(input: string): string {
  return input
    .toLowerCase()
    .replace(/[™®©]/g, "")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j]!;
  }
  return prev[b.length]!;
}

/** Standard similarity ratio 0..100 */
export function ratio(a: string, b: string): number {
  if (!a && !b) return 100;
  if (!a || !b) return 0;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 100;
  const dist = levenshtein(a, b);
  return Math.round(((maxLen - dist) / maxLen) * 100);
}

export function tokenSortRatio(a: string, b: string): number {
  const ta = normalizeTitle(a).split(" ").filter(Boolean).sort().join(" ");
  const tb = normalizeTitle(b).split(" ").filter(Boolean).sort().join(" ");
  return ratio(ta, tb);
}

export function tokenSetRatio(a: string, b: string): number {
  const tokensA = new Set(normalizeTitle(a).split(" ").filter(Boolean));
  const tokensB = new Set(normalizeTitle(b).split(" ").filter(Boolean));
  if (tokensA.size === 0 || tokensB.size === 0) return 0;

  const intersection = [...tokensA].filter((t) => tokensB.has(t)).sort();
  const diffA = [...tokensA].filter((t) => !tokensB.has(t)).sort();
  const diffB = [...tokensB].filter((t) => !tokensA.has(t)).sort();

  const sortedInter = intersection.join(" ");
  const combinedA = [sortedInter, ...diffA].filter(Boolean).join(" ").trim();
  const combinedB = [sortedInter, ...diffB].filter(Boolean).join(" ").trim();

  return Math.max(
    ratio(sortedInter, combinedA),
    ratio(sortedInter, combinedB),
    ratio(combinedA, combinedB),
  );
}

const DLC_OR_EXPANSION_RE =
  /\b(dlc|pack|soundtrack|ost|season pass|expansion|upgrade|artbook|playtest|demo|cosmetic|skin|bundle)\b/i;

export interface FuzzyMatchResult {
  score: number;
  appId: number | null;
  appName: string | null;
  exact: boolean;
}

export function matchSteamTitle(
  ownedAppNames: Map<number, string>,
  humbleTitle: string,
): FuzzyMatchResult {
  const normTarget = normalizeTitle(humbleTitle);
  if (!normTarget) {
    return { score: 0, appId: null, appName: null, exact: false };
  }

  // Exact normalized title check first
  for (const [appId, appName] of ownedAppNames) {
    if (normalizeTitle(appName) === normTarget) {
      return { score: 100, appId, appName, exact: true };
    }
  }

  const targetLooksLikeAddon = DLC_OR_EXPANSION_RE.test(humbleTitle);

  // Two-pass fuzzy match: filter with tokenSetRatio > 75, then rank with tokenSortRatio >= 75.
  // Require a high sort score so DLCs like "Game - Gatto Nero Pack" don't falsely match "Game".
  const candidates: Array<{ appId: number; appName: string; sortScore: number }> = [];
  for (const [appId, appName] of ownedAppNames) {
    const appLooksLikeAddon = DLC_OR_EXPANSION_RE.test(appName);
    if (targetLooksLikeAddon !== appLooksLikeAddon) {
      continue;
    }
    if (tokenSetRatio(appName, humbleTitle) > 75) {
      candidates.push({
        appId,
        appName,
        sortScore: tokenSortRatio(appName, humbleTitle),
      });
    }
  }

  if (candidates.length === 0) {
    return { score: 0, appId: null, appName: null, exact: false };
  }

  let best = candidates[0]!;
  for (const cand of candidates) {
    if (cand.sortScore > best.sortScore) best = cand;
  }

  if (best.sortScore < 70) {
    return { score: 0, appId: null, appName: null, exact: false };
  }

  return {
    score: best.sortScore,
    appId: best.appId,
    appName: best.appName,
    exact: false,
  };
}
