import type { GameWithOwnership, MonthGroupSection } from "./types.ts";

const MONTH_INDEX: Record<string, number> = {
  january: 1,
  february: 2,
  march: 3,
  april: 4,
  may: 5,
  june: 6,
  july: 7,
  august: 8,
  september: 9,
  october: 10,
  november: 11,
  december: 12,
};

export interface MonthGroupInfo {
  monthSortKey: number;
  groupKey: string;
  groupName: string;
}

export function extractMonthGroup(
  bundleTitle: string,
  choiceDate?: string | null,
): MonthGroupInfo {
  const m =
    /\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i.exec(
      bundleTitle,
    );
  if (m) {
    const monthName = m[1]!.toLowerCase();
    const year = Number(m[2]);
    const monthNum = MONTH_INDEX[monthName] ?? 0;
    const capMonth = monthName.charAt(0).toUpperCase() + monthName.slice(1);
    return {
      monthSortKey: year * 100 + monthNum,
      groupKey: `${year}-${String(monthNum).padStart(2, "0")}`,
      groupName: `${capMonth} ${year}`,
    };
  }

  if (choiceDate) {
    const d = new Date(choiceDate);
    if (!Number.isNaN(d.getTime())) {
      const year = d.getUTCFullYear();
      const month = d.getUTCMonth() + 1;
      const monthLabel = d.toLocaleString("en-US", {
        month: "long",
        year: "numeric",
        timeZone: "UTC",
      });
      return {
        monthSortKey: year * 100 + month,
        groupKey: `${year}-${String(month).padStart(2, "0")}`,
        groupName: monthLabel,
      };
    }
  }

  const label = bundleTitle.trim() || "Other Bundles & Store";
  return {
    monthSortKey: 0,
    groupKey: `bundle:${label}`,
    groupName: label,
  };
}

/**
 * Group games by month (newest first), then non-monthly bundles alphabetically.
 */
export function groupGamesByMonthNewestFirst(
  games: GameWithOwnership[],
  searchQuery = "",
): MonthGroupSection[] {
  const q = searchQuery.trim().toLowerCase();
  const filtered = q
    ? games.filter((g) => {
        const hay = `${g.title} ${g.bundleTitle} ${g.platform} ${g.keyStatus} ${g.ownership}`.toLowerCase();
        return hay.includes(q);
      })
    : games;

  const map = new Map<string, MonthGroupSection>();
  for (const game of filtered) {
    const info = extractMonthGroup(game.bundleTitle, game.choiceDate);
    let section = map.get(info.groupKey);
    if (!section) {
      section = {
        groupKey: info.groupKey,
        groupName: info.groupName,
        monthSortKey: info.monthSortKey,
        games: [],
      };
      map.set(info.groupKey, section);
    }
    section.games.push(game);
  }

  const sections = [...map.values()];
  sections.sort((a, b) => {
    if (a.monthSortKey !== b.monthSortKey) {
      return b.monthSortKey - a.monthSortKey;
    }
    return a.groupName.localeCompare(b.groupName);
  });

  for (const section of sections) {
    section.games.sort((a, b) => a.title.localeCompare(b.title));
  }

  return sections;
}
