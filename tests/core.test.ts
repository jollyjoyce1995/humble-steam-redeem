import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "bun:test";

import { validSteamKey } from "../src/config.ts";
import {
  collectNodes,
  extractFlightFromHtml,
  extractServerActions,
  parseFlightPayload,
} from "../src/flight.ts";
import { matchSteamTitle, tokenSetRatio, tokenSortRatio } from "../src/fuzzy.ts";
import { extractMonthGroup, groupGamesByMonthNewestFirst } from "../src/grouping.ts";
import { annotateGamesWithOwnership } from "../src/steam-ownership.ts";
import type { GameWithOwnership, HumbleGameEntry } from "../src/types.ts";

describe("Flight & Server Action parser", () => {
  it("extracts createServerReference action IDs from minified chunks", () => {
    const js = `
      let a=(0,x.createServerReference)("6079bbb226aa7e8fee3b907cb491f8919534afb7d2",x.callServer,void 0,x.findSourceMapURL,"filterUserLibrary");
      let b=(0,x.createServerReference)("70833b3cd25982a85be38d6173ae7816c2da7c9d93",x.callServer,void 0,x.findSourceMapURL,"redeemEntitlementAction");
    `;
    const actions = extractServerActions(js);
    expect(actions.filterUserLibrary).toBe("6079bbb226aa7e8fee3b907cb491f8919534afb7d2");
    expect(actions.redeemEntitlementAction).toBe("70833b3cd25982a85be38d6173ae7816c2da7c9d93");
  });

  it("parses Flight rows and resolves $ references", () => {
    const flight = [
      `1:{"results":"$2","pagination":{"page":1,"totalPages":3,"totalDocs":12},"success":true}`,
      `2:[{"id":"item-1","title":"Hollow Knight","entitlements":{"keys":"$3"}}]`,
      `3:[{"id":"ent-1","type":"steam","redeemable":true,"redemptionData":{"keyFormatted":"AAAAA-BBBBB-CCCCC"}}]`,
    ].join("\n");

    const parsed = parseFlightPayload(flight);
    const items = collectNodes<{ results?: unknown[]; pagination?: { totalPages: number } }>(
      parsed,
      (n): n is Record<string, unknown> & { results?: unknown[]; pagination?: { totalPages: number } } =>
        Array.isArray(n.results) && typeof n.pagination === "object",
    );
    expect(items.length).toBe(1);
    expect(items[0]?.pagination?.totalPages).toBe(3);
    const firstItem = items[0]?.results?.[0] as {
      title: string;
      entitlements: { keys: Array<{ redemptionData: { keyFormatted: string } }> };
    };
    expect(firstItem.title).toBe("Hollow Knight");
    expect(firstItem.entitlements.keys[0]?.redemptionData.keyFormatted).toBe("AAAAA-BBBBB-CCCCC");
  });

  it("extracts Flight payload from self.__next_f.push scripts", () => {
    const html = `<script>self.__next_f.push([1,"1:{\\"hello\\":\\"world\\"}\\n"])</script>`;
    expect(extractFlightFromHtml(html)).toBe('1:{"hello":"world"}\n');
  });
});

describe("Fuzzy matching & ownership annotation", () => {
  it("matches exact and variant game titles", () => {
    const owned = new Map<number, string>([
      [367520, "Hollow Knight"],
      [620, "Portal 2"],
    ]);
    expect(tokenSetRatio("Portal 2", "Portal 2 - Soundtrack")).toBe(100);
    expect(tokenSortRatio("Hollow Knight", "Hollow Knight")).toBe(100);

    const exact = matchSteamTitle(owned, "Hollow Knight™");
    expect(exact.exact).toBe(true);
    expect(exact.appId).toBe(367520);

    const closeVariant = matchSteamTitle(owned, "Hollow Knight GOTY");
    expect(closeVariant.appId).toBe(367520);
    expect(closeVariant.score).toBeGreaterThanOrEqual(70);

    const dlcNotFalsePositive = matchSteamTitle(owned, "Hollow Knight - Voidheart Pack");
    expect(dlcNotFalsePositive.appId).toBeNull();

    const miss = matchSteamTitle(owned, "Celeste");
    expect(miss.appId).toBeNull();
  });

  it("annotates Humble entries with Steam & Humble links", () => {
    const games: HumbleGameEntry[] = [
      {
        entitlementId: "e1",
        libraryItemId: "l1",
        title: "Hollow Knight",
        bundleTitle: "Indie Bundle",
        platform: "steam",
        itemType: "bundle",
        keyStatus: "unrevealed",
        key: null,
        redeemable: true,
        expired: false,
        notGiftable: false,
        keyIntegrationId: null,
        steamAppId: null,
        choiceDate: null,
        sourceUrl: "https://www.humblebundle.com/home/library/l1",
      },
      {
        entitlementId: "e2",
        libraryItemId: "l2",
        title: "Celeste",
        bundleTitle: "Indie Bundle",
        platform: "steam",
        itemType: "bundle",
        keyStatus: "revealed",
        key: "AAAAA-BBBBB-CCCCC",
        redeemable: true,
        expired: false,
        notGiftable: false,
        keyIntegrationId: null,
        steamAppId: null,
        choiceDate: null,
        sourceUrl: "https://www.humblebundle.com/home/library/l2",
      },
    ];

    const annotated = annotateGamesWithOwnership(games, {
      ownedAppIds: new Set([367520]),
      ownedPackageIds: new Set(),
      ownedAppNames: new Map([[367520, "Hollow Knight"]]),
      hasAppNames: true,
    });

    expect(annotated[0]?.ownership).toBe("owned_exact");
    expect(annotated[0]?.steamUrl).toBe("https://store.steampowered.com/app/367520/");
    expect(annotated[0]?.humbleUrl).toBe("https://www.humblebundle.com/home/library/l1");
    expect(annotated[1]?.ownership).toBe("unowned");
    expect(annotated[1]?.steamUrl).toBe("https://store.steampowered.com/search/?term=Celeste");
  });
});

describe("Monthly grouping, search, and Steam key validation", () => {
  it("validates Steam key format", () => {
    expect(validSteamKey("AAAAA-BBBBB-CCCCC")).toBe(true);
    expect(validSteamKey("not-a-key")).toBe(false);
    expect(validSteamKey(null)).toBe(false);
  });

  it("groups games by month newest-first and filters by search query", () => {
    expect(extractMonthGroup("November 2026 Humble Choice")).toEqual({
      monthSortKey: 202611,
      groupKey: "2026-11",
      groupName: "November 2026",
    });

    const mk = (id: string, title: string, bundleTitle: string): GameWithOwnership => ({
      entitlementId: id,
      libraryItemId: id,
      title,
      bundleTitle,
      platform: "steam",
      itemType: "bundle",
      keyStatus: "unrevealed",
      key: null,
      redeemable: true,
      expired: false,
      notGiftable: false,
      keyIntegrationId: null,
      steamAppId: null,
      choiceDate: null,
      sourceUrl: "https://www.humblebundle.com/home/library/test",
      humbleUrl: "https://www.humblebundle.com/home/library/test",
      steamUrl: "https://store.steampowered.com/search/?term=" + encodeURIComponent(title),
      ownership: "unowned",
    });

    const groups = groupGamesByMonthNewestFirst([
      mk("1", "Old Game", "January 2020 Humble Choice"),
      mk("2", "Bundle Game", "Humble Telltale Games Bundle"),
      mk("3", "Newest Game", "November 2026 Humble Choice"),
      mk("4", "Mid Game", "March 2024 Humble Choice"),
    ]);

    expect(groups.map((g) => g.groupName)).toEqual([
      "November 2026",
      "March 2024",
      "January 2020",
      "Humble Telltale Games Bundle",
    ]);

    const searched = groupGamesByMonthNewestFirst(
      groups.flatMap((g) => g.games),
      "newest",
    );
    expect(searched.length).toBe(1);
    expect(searched[0]?.games[0]?.title).toBe("Newest Game");
  });
});

describe("Web GUI HTTP server", () => {
  it("serves index.html and /api/state", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "humble-redeem-test-"));
    process.env.DATA_DIR = tmpDir;
    const { createWebServer } = await import("../src/server.ts");
    const server = createWebServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Unexpected address");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const htmlResp = await fetch(`${base}/`);
      expect(htmlResp.status).toBe(200);
      const html = await htmlResp.text();
      expect(html).toContain("Humble Steam Redeemer");

      const stateResp = await fetch(`${base}/api/state`);
      expect(stateResp.status).toBe(200);
      const stateJson = (await stateResp.json()) as { groups: unknown[]; stats: { total: number } };
      expect(Array.isArray(stateJson.groups)).toBe(true);
      expect(typeof stateJson.stats.total).toBe("number");
    } finally {
      delete process.env.DATA_DIR;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
