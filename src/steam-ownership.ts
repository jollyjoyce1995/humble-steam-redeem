import fs from "node:fs";
import path from "node:path";
import { ensureStateDir, getStateDir, loadConfig } from "./config.ts";
import { matchSteamTitle } from "./fuzzy.ts";
import { STEAM_USERDATA_API, SteamSession } from "./steam-auth.ts";
import type {
  GameWithOwnership,
  HumbleGameEntry,
  SteamOwnedCatalog,
} from "./types.ts";

interface SteamStoreApp {
  appid: number;
  name: string;
}

const APPLIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

interface CachedAppList {
  fetchedAt: number;
  apps: SteamStoreApp[];
}

function getAppListCacheFile(): string {
  return path.join(getStateDir(), "steam-applist-cache.json");
}

function loadCachedAppList(allowStale = false): SteamStoreApp[] | null {
  try {
    const file = getAppListCacheFile();
    if (!fs.existsSync(file)) return null;
    const cached = JSON.parse(fs.readFileSync(file, "utf8")) as CachedAppList;
    if (!allowStale && Date.now() - cached.fetchedAt > APPLIST_CACHE_TTL_MS) return null;
    return cached.apps;
  } catch {
    return null;
  }
}

function saveCachedAppList(apps: SteamStoreApp[]): void {
  try {
    ensureStateDir();
    const payload: CachedAppList = { fetchedAt: Date.now(), apps };
    fs.writeFileSync(getAppListCacheFile(), JSON.stringify(payload), "utf8");
  } catch {
    // Non-fatal
  }
}

async function fetchStoreAppList(apiKey: string): Promise<SteamStoreApp[]> {
  const cached = loadCachedAppList();
  if (cached) return cached;

  const allApps: SteamStoreApp[] = [];
  let lastAppId = 0;

  while (true) {
    const params = new URLSearchParams({
      key: apiKey,
      include_games: "true",
      include_dlc: "true",
      include_software: "true",
      max_results: "50000",
    });
    if (lastAppId > 0) {
      params.set("last_appid", String(lastAppId));
    }

    const resp = await fetch(
      `https://api.steampowered.com/IStoreService/GetAppList/v1/?${params.toString()}`,
    );
    if (!resp.ok) {
      throw new Error(`IStoreService/GetAppList returned HTTP ${resp.status}`);
    }

    const json = (await resp.json()) as {
      response?: {
        apps?: SteamStoreApp[];
        have_more_results?: boolean;
        last_appid?: number;
      };
    };

    const apps = json.response?.apps ?? [];
    allApps.push(...apps);

    if (!json.response?.have_more_results || !json.response.last_appid) {
      break;
    }
    lastAppId = json.response.last_appid;
  }

  saveCachedAppList(allApps);
  return allApps;
}

async function fetchOwnedGamesViaApi(
  apiKey: string,
  steamId: string,
): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  const url =
    `https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/` +
    `?key=${encodeURIComponent(apiKey)}&steamid=${encodeURIComponent(steamId)}` +
    `&include_appinfo=1&include_played_free_games=1`;
  const resp = await fetch(url);
  if (!resp.ok) return map;
  const json = (await resp.json()) as {
    response?: { games?: Array<{ appid: number; name?: string }> };
  };
  for (const g of json.response?.games ?? []) {
    if (g.appid && g.name) {
      map.set(g.appid, g.name);
    }
  }
  return map;
}

async function fetchCommunityOwnedGames(
  session: SteamSession,
): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  const steamId = session.getSteamId();
  if (!steamId) return map;

  try {
    const resp = await session.fetch(`https://steamcommunity.com/profiles/${steamId}/games/?tab=all`);
    if (!resp.ok) return map;
    const html = await resp.text();

    // Parse SSR-escaped JSON pairs (e.g. \"appid\":123,\"name\":\"Foo\") and unescaped JSON pairs
    for (const re of [
      /\\"appid\\":(\d+),\\"name\\":\\"([^"\\]+(?:\\\\.[^"\\]*)*)\\"/g,
      /"appid":(\d+),"name":"([^"\\]+(?:\\.[^"\\]*)*)"/g,
    ]) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(html)) !== null) {
        const appId = Number(m[1]);
        if (!(appId > 0)) continue;
        try {
          const raw = m[2]!.replace(/\\\\/g, "\\");
          const name = JSON.parse(`"${raw}"`) as string;
          if (name.trim()) map.set(appId, name.trim());
        } catch {
          if (m[2]!.trim()) map.set(appId, m[2]!.trim());
        }
      }
    }
  } catch {
    // Profile may be private or unreachable
  }
  return map;
}

export async function loadSteamOwnedCatalog(
  session: SteamSession,
  overrideApiKey?: string,
): Promise<SteamOwnedCatalog> {
  const userdataResp = await session.fetch(STEAM_USERDATA_API);
  if (!userdataResp.ok) {
    throw new Error(`Failed to fetch Steam userdata (HTTP ${userdataResp.status})`);
  }

  const userdata = (await userdataResp.json()) as {
    rgOwnedApps?: number[];
    rgOwnedPackages?: number[];
  };

  const ownedAppIds = new Set<number>(userdata.rgOwnedApps ?? []);
  const ownedPackageIds = new Set<number>(userdata.rgOwnedPackages ?? []);
  const ownedAppNames = new Map<number, string>();

  const communityGames = await fetchCommunityOwnedGames(session);
  for (const [appId, name] of communityGames) {
    ownedAppIds.add(appId);
    ownedAppNames.set(appId, name);
  }

  const config = loadConfig();
  const apiKey =
    overrideApiKey?.trim() ||
    process.env.STEAM_API_KEY?.trim() ||
    config.steamApiKey?.trim() ||
    "";

  if (apiKey) {
    const steamId = session.getSteamId();
    if (steamId) {
      try {
        const fastOwned = await fetchOwnedGamesViaApi(apiKey, steamId);
        for (const [appId, name] of fastOwned) {
          ownedAppIds.add(appId);
          ownedAppNames.set(appId, name);
        }
      } catch {
        // fallback below
      }
    }

    try {
      const apps = await fetchStoreAppList(apiKey);
      for (const app of apps) {
        if (ownedAppIds.has(app.appid)) {
          ownedAppNames.set(app.appid, app.name);
        }
      }
    } catch {
      // keep whatever fastOwned/communityGames resolved
    }
  } else {
    // Even without a Steam Web API key, use any existing cached app list to resolve ownedAppIds
    const cachedApps = loadCachedAppList(true);
    if (cachedApps) {
      for (const app of cachedApps) {
        if (ownedAppIds.has(app.appid) && !ownedAppNames.has(app.appid)) {
          ownedAppNames.set(app.appid, app.name);
        }
      }
    }
  }

  return {
    ownedAppIds,
    ownedPackageIds,
    ownedAppNames,
    hasAppNames: ownedAppNames.size > 0,
  };
}

function buildSteamUrl(title: string, appId?: number | null): string {
  if (appId && appId > 0) {
    return `https://store.steampowered.com/app/${appId}/`;
  }
  return `https://store.steampowered.com/search/?term=${encodeURIComponent(title)}`;
}

export function annotateGamesWithOwnership(
  games: HumbleGameEntry[],
  catalog?: SteamOwnedCatalog | null,
): GameWithOwnership[] {
  return games.map((game) => {
    const humbleUrl = game.sourceUrl || "https://www.humblebundle.com/home/library";

    if (game.platform !== "steam") {
      return {
        ...game,
        ownership: "unknown",
        steamUrl: buildSteamUrl(game.title, game.steamAppId),
        humbleUrl,
      };
    }

    if (!catalog) {
      return {
        ...game,
        ownership: "unknown",
        steamUrl: buildSteamUrl(game.title, game.steamAppId),
        humbleUrl,
      };
    }

    if (game.steamAppId !== null && catalog.ownedAppIds.has(game.steamAppId)) {
      return {
        ...game,
        ownership: "owned_exact",
        matchedSteamAppId: game.steamAppId,
        matchedSteamName: catalog.ownedAppNames.get(game.steamAppId) ?? game.title,
        matchScore: 100,
        steamUrl: buildSteamUrl(game.title, game.steamAppId),
        humbleUrl,
      };
    }

    if (!catalog.hasAppNames) {
      return {
        ...game,
        ownership: "unknown",
        steamUrl: buildSteamUrl(game.title, game.steamAppId),
        humbleUrl,
      };
    }

    const fuzzy = matchSteamTitle(catalog.ownedAppNames, game.title);
    if (fuzzy.exact && fuzzy.appId !== null) {
      return {
        ...game,
        ownership: "owned_exact",
        matchedSteamAppId: fuzzy.appId,
        matchedSteamName: fuzzy.appName ?? undefined,
        matchScore: fuzzy.score,
        steamUrl: buildSteamUrl(game.title, fuzzy.appId),
        humbleUrl,
      };
    }

    if (fuzzy.appId !== null) {
      return {
        ...game,
        ownership: "owned_likely",
        matchedSteamAppId: fuzzy.appId,
        matchedSteamName: fuzzy.appName ?? undefined,
        matchScore: fuzzy.score,
        steamUrl: buildSteamUrl(game.title, fuzzy.appId),
        humbleUrl,
      };
    }

    return {
      ...game,
      ownership: "unowned",
      steamUrl: buildSteamUrl(game.title, game.steamAppId),
      humbleUrl,
    };
  });
}
