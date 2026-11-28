import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {
  ROOT_DIR,
  getDefaultExportFile,
  getHumbleCookiesFile,
  loadConfig,
  loadExportFile,
  saveConfig,
  saveExportFile,
  validSteamKey,
} from "./config.ts";
import { groupGamesByMonthNewestFirst } from "./grouping.ts";
import {
  checkHumbleSession,
  exportHumbleLibraryViaBrowser,
  logoutHumble,
  revealHumbleKeysViaBrowser,
  setHumbleSessionCookie,
  startHumbleLogin,
  submitHumbleCode,
} from "./humble-browser.ts";
import {
  SteamSession,
  getSteamAuthState,
  logoutSteam,
  startSteamCredentialsLogin,
  startSteamQrLogin,
  submitSteamGuardCode,
} from "./steam-auth.ts";
import {
  annotateGamesWithOwnership,
  loadSteamOwnedCatalog,
} from "./steam-ownership.ts";
import { redeemSteamBatch } from "./steam-redeemer.ts";
import type {
  GameWithOwnership,
  JobProgress,
  SteamOwnedCatalog,
} from "./types.ts";

const PUBLIC_DIR = path.join(ROOT_DIR, "public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

let cachedCatalog: SteamOwnedCatalog | null = null;
let cachedSteamAuth: { at: number; state: Awaited<ReturnType<typeof getSteamAuthState>> } | null = null;
const sseClients = new Set<http.ServerResponse>();

async function getSteamAuthCached(force = false) {
  const now = Date.now();
  if (!force && cachedSteamAuth && now - cachedSteamAuth.at < 30_000) {
    return cachedSteamAuth.state;
  }
  const st = await getSteamAuthState();
  if (st.phase === "authenticated" || st.phase === "idle") {
    cachedSteamAuth = { at: now, state: st };
  }
  return st;
}

let job: JobProgress = {
  running: false,
  kind: "idle",
  message: "",
  current: 0,
  total: 0,
  logs: [],
};

function broadcastEvent(event: string, data: unknown): void {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function pushJobLog(line: string): void {
  job.logs.push(line);
  if (job.logs.length > 150) {
    job.logs = job.logs.slice(-150);
  }
  broadcastEvent("job", job);
}

function updateJobProgress(current: number, total: number, message: string): void {
  job.current = current;
  job.total = total;
  job.message = message;
  broadcastEvent("job", job);
}

async function readJsonBody<T>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {} as T;
  return JSON.parse(raw) as T;
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(data));
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function ensureCatalogIfLoggedIn(forceRefresh = false): Promise<SteamOwnedCatalog | null> {
  const steamSession = SteamSession.load();
  if (!steamSession || !(await steamSession.isLoggedIn())) {
    cachedCatalog = null;
    return null;
  }
  if (!cachedCatalog || forceRefresh) {
    try {
      cachedCatalog = await loadSteamOwnedCatalog(steamSession);
      const cfg = loadConfig();
      if (forceRefresh || !cfg.steamLastUpdatedAt) {
        cfg.steamLastUpdatedAt = new Date().toISOString();
        saveConfig(cfg);
      }
    } catch {
      return cachedCatalog;
    }
  }
  return cachedCatalog;
}

async function buildAppState(search = "", checkHumbleLive = false) {
  const exportData = loadExportFile(getDefaultExportFile());
  const steamAuth = await getSteamAuthCached(false);
  const humbleAuth = checkHumbleLive
    ? await checkHumbleSession()
    : { phase: fs.existsSync(getHumbleCookiesFile()) ? "authenticated" : "idle" };

  if (steamAuth.phase === "authenticated" && !cachedCatalog) {
    await ensureCatalogIfLoggedIn(false);
  }

  const games: GameWithOwnership[] = exportData
    ? annotateGamesWithOwnership(exportData.games, cachedCatalog)
    : [];

  const groups = groupGamesByMonthNewestFirst(games, search);
  const config = loadConfig();

  const stats = {
    total: games.length,
    steam: games.filter((g) => g.platform === "steam").length,
    unowned: games.filter((g) => g.platform === "steam" && g.ownership === "unowned" && !g.localStatus).length,
    revealed: games.filter((g) => g.platform === "steam" && g.keyStatus === "revealed" && !g.localStatus).length,
    unrevealed: games.filter((g) => g.platform === "steam" && g.keyStatus === "unrevealed" && !g.localStatus).length,
    redeemed: games.filter((g) => g.localStatus === "redeemed").length,
  };

  return {
    humbleAuth,
    steamAuth,
    hasSteamApiKey: Boolean(process.env.STEAM_API_KEY?.trim() || config.steamApiKey?.trim()),
    ownedSteamAppsCount: cachedCatalog?.ownedAppIds.size ?? 0,
    exportedAt: exportData?.exportedAt ?? null,
    steamLastUpdatedAt: config.steamLastUpdatedAt ?? null,
    accountEmail: exportData?.accountEmail ?? null,
    stats,
    groups,
    job,
  };
}

function serveStatic(reqPath: string, res: http.ServerResponse): boolean {
  const clean = reqPath === "/" ? "/index.html" : reqPath;
  const fullPath = path.normalize(path.join(PUBLIC_DIR, clean));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    return false;
  }
  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    return false;
  }
  const ext = path.extname(fullPath);
  res.writeHead(200, { "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream" });
  fs.createReadStream(fullPath).pipe(res);
  return true;
}

export function createWebServer(): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const parsedUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
      const pathname = parsedUrl.pathname;
      const method = req.method ?? "GET";

      // SSE live updates
      if (method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        sseClients.add(res);
        res.write(`event: job\ndata: ${JSON.stringify(job)}\n\n`);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      if (method === "GET" && pathname === "/api/state") {
        const search = parsedUrl.searchParams.get("q") ?? "";
        const checkHumble = parsedUrl.searchParams.get("checkHumble") === "1";
        const state = await buildAppState(search, checkHumble);
        sendJson(res, 200, state);
        return;
      }

      if (method === "GET" && pathname === "/api/export/csv") {
        const exportData = loadExportFile(getDefaultExportFile());
        const games = exportData
          ? annotateGamesWithOwnership(exportData.games, cachedCatalog)
          : [];
        const groups = groupGamesByMonthNewestFirst(games);
        const header =
          "month_group,title,bundle,platform,key_status,key,ownership,humble_url,steam_url,local_status\n";
        const rows = groups.flatMap((grp) =>
          grp.games.map((g) =>
            [
              grp.groupName,
              g.title,
              g.bundleTitle,
              g.platform,
              g.keyStatus,
              g.key ?? "",
              g.ownership,
              g.humbleUrl,
              g.steamUrl,
              g.localStatus ?? "",
            ]
              .map((cell) => `"${String(cell).replace(/"/g, '""')}"`)
              .join(","),
          ),
        );
        res.writeHead(200, {
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="humble-games.csv"',
        });
        res.end(header + rows.join("\n"));
        return;
      }

      // Humble auth routes
      if (method === "POST" && pathname === "/api/auth/humble/login") {
        const body = await readJsonBody<{ email?: string; password?: string }>(req);
        const state = await startHumbleLogin(body.email, body.password);
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/humble/code") {
        const body = await readJsonBody<{ code?: string }>(req);
        if (!body.code) return sendError(res, 400, "Verification code is required.");
        const state = await submitHumbleCode(body.code);
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/humble/cookie") {
        const body = await readJsonBody<{ cookie?: string }>(req);
        if (!body.cookie) return sendError(res, 400, "Cookie is required.");
        const state = await setHumbleSessionCookie(body.cookie);
        sendJson(res, 200, state);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/humble/logout") {
        logoutHumble();
        sendJson(res, 200, { phase: "idle" });
        return;
      }

      // Steam auth routes
      if (method === "GET" && pathname === "/api/auth/steam/status") {
        const st = await getSteamAuthState();
        cachedSteamAuth = { at: Date.now(), state: st };
        if (st.phase === "authenticated" && !cachedCatalog) {
          await ensureCatalogIfLoggedIn(false);
        }
        sendJson(res, 200, st);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/steam/qr") {
        cachedSteamAuth = null;
        const st = await startSteamQrLogin();
        sendJson(res, 200, st);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/steam/login") {
        cachedSteamAuth = null;
        const body = await readJsonBody<{ username?: string; password?: string }>(req);
        if (!body.username || !body.password) {
          return sendError(res, 400, "Steam username and password are required.");
        }
        const st = await startSteamCredentialsLogin(body.username, body.password);
        sendJson(res, 200, st);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/steam/code") {
        cachedSteamAuth = null;
        const body = await readJsonBody<{ code?: string; codeType?: "2" | "3" }>(req);
        if (!body.code) return sendError(res, 400, "2FA code is required.");
        const st = await submitSteamGuardCode(body.code, body.codeType);
        sendJson(res, 200, st);
        return;
      }

      if (method === "POST" && pathname === "/api/auth/steam/apikey") {
        const body = await readJsonBody<{ apiKey?: string }>(req);
        const cfg = loadConfig();
        cfg.steamApiKey = body.apiKey?.trim() || undefined;
        saveConfig(cfg);
        await ensureCatalogIfLoggedIn(true);
        sendJson(res, 200, { ok: true, ownedSteamAppsCount: cachedCatalog?.ownedAppIds.size ?? 0 });
        return;
      }

      if (method === "POST" && pathname === "/api/auth/steam/logout") {
        logoutSteam();
        cachedCatalog = null;
        cachedSteamAuth = null;
        sendJson(res, 200, { phase: "idle" });
        return;
      }

      if (method === "POST" && pathname === "/api/steam/check-ownership") {
        const cat = await ensureCatalogIfLoggedIn(true);
        if (!cat) {
          return sendError(res, 401, "Sign in to Steam first.");
        }
        sendJson(res, 200, { ok: true, ownedSteamAppsCount: cat.ownedAppIds.size });
        return;
      }

      // Combined refresh: Steam ownership catalog + Humble Bundle library export
      if (method === "POST" && pathname === "/api/refresh") {
        if (job.running) return sendError(res, 409, "Another job is already running.");

        job = {
          running: true,
          kind: "humble_export",
          message: "Updating from Humble Bundle & Steam…",
          current: 0,
          total: 0,
          logs: ["Starting full refresh from Steam & Humble Bundle…"],
        };
        broadcastEvent("job", job);

        void (async () => {
          try {
            pushJobLog("Checking Steam owned games catalog…");
            const cat = await ensureCatalogIfLoggedIn(true);
            if (cat) {
              pushJobLog(`✓ Loaded ${cat.ownedAppIds.size} owned Steam app(s).`);
            } else {
              pushJobLog("ℹ Steam not signed in — skipping Steam ownership refresh.");
            }

            pushJobLog("Exporting Humble Bundle library in headless browser…");
            await exportHumbleLibraryViaBrowser(getDefaultExportFile(), {
              onProgress: updateJobProgress,
              onLog: pushJobLog,
            });
            job.running = false;
            job.kind = "idle";
            job.message = "Humble Bundle & Steam update finished.";
            broadcastEvent("done", { kind: "refresh" });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            pushJobLog(`✗ Update failed: ${msg}`);
            job.running = false;
            job.kind = "idle";
            job.message = `Update failed: ${msg}`;
            broadcastEvent("done", { kind: "refresh", error: msg });
          }
        })();

        sendJson(res, 202, { started: true });
        return;
      }

      // Humble library export job
      if (method === "POST" && pathname === "/api/humble/export") {
        if (job.running) return sendError(res, 409, "Another job is already running.");

        job = {
          running: true,
          kind: "humble_export",
          message: "Starting headless Playwright export…",
          current: 0,
          total: 0,
          logs: ["Starting Humble Bundle export in headless browser…"],
        };
        broadcastEvent("job", job);

        void (async () => {
          try {
            await exportHumbleLibraryViaBrowser(getDefaultExportFile(), {
              onProgress: updateJobProgress,
              onLog: pushJobLog,
            });
            job.running = false;
            job.kind = "idle";
            job.message = "Humble library export finished.";
            broadcastEvent("done", { kind: "humble_export" });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            pushJobLog(`✗ Export failed: ${msg}`);
            job.running = false;
            job.kind = "idle";
            job.message = `Export failed: ${msg}`;
            broadcastEvent("done", { kind: "humble_export", error: msg });
          }
        })();

        sendJson(res, 202, { started: true });
        return;
      }

      // Redemption job (all, month, selected, single)
      if (method === "POST" && pathname === "/api/redeem") {
        if (job.running) return sendError(res, 409, "Another job is already running.");

        const steamSession = SteamSession.load();
        if (!steamSession || !(await steamSession.isLoggedIn())) {
          return sendError(res, 401, "Please sign in to Steam before redeeming.");
        }

        const exportData = loadExportFile(getDefaultExportFile());
        if (!exportData) {
          return sendError(res, 400, "No exported Humble games found. Export from Humble first.");
        }

        const body = await readJsonBody<{
          mode: "all" | "month" | "selected" | "single";
          monthGroup?: string;
          entitlementIds?: string[];
          revealUnrevealed?: boolean;
          includeOwned?: boolean;
        }>(req);

        await ensureCatalogIfLoggedIn(false);
        const annotated = annotateGamesWithOwnership(exportData.games, cachedCatalog);
        const grouped = groupGamesByMonthNewestFirst(annotated);

        let targets: GameWithOwnership[] = [];
        if (body.mode === "single" || body.mode === "selected") {
          const idSet = new Set(body.entitlementIds ?? []);
          targets = annotated.filter((g) => idSet.has(g.entitlementId));
        } else if (body.mode === "month") {
          const sec = grouped.find((s) => s.groupKey === body.monthGroup);
          if (!sec) return sendError(res, 404, "Month group not found.");
          targets = sec.games.filter(
            (g) =>
              g.platform === "steam" &&
              g.keyStatus !== "gifted" &&
              g.keyStatus !== "expired" &&
              !g.localStatus &&
              (body.includeOwned || g.ownership === "unowned" || g.ownership === "unknown"),
          );
        } else {
          // mode === "all"
          targets = annotated.filter(
            (g) =>
              g.platform === "steam" &&
              g.keyStatus !== "gifted" &&
              g.keyStatus !== "expired" &&
              !g.localStatus &&
              (body.includeOwned || g.ownership === "unowned" || g.ownership === "unknown"),
          );
        }

        const revealUnrevealed = body.revealUnrevealed ?? true;
        if (!revealUnrevealed) {
          targets = targets.filter((g) => g.keyStatus === "revealed" && validSteamKey(g.key));
        } else {
          targets = targets.filter(
            (g) =>
              g.platform === "steam" &&
              ((g.keyStatus === "revealed" && validSteamKey(g.key)) ||
                (g.keyStatus === "unrevealed" && g.redeemable)),
          );
        }

        if (targets.length === 0) {
          return sendError(res, 400, "No eligible Steam games matched this redeem action.");
        }

        job = {
          running: true,
          kind: "redeem",
          message: `Preparing ${targets.length} game(s)…`,
          current: 0,
          total: targets.length,
          logs: [`Starting redemption for ${targets.length} game(s)…`],
        };
        broadcastEvent("job", job);

        void (async () => {
          try {
            const needReveal = targets.filter(
              (g) => g.keyStatus === "unrevealed" && !validSteamKey(g.key),
            );
            if (needReveal.length > 0) {
              pushJobLog(`Revealing ${needReveal.length} unrevealed Humble key(s) in headless browser…`);
              const revealed = await revealHumbleKeysViaBrowser(needReveal, getDefaultExportFile(), {
                onProgress: updateJobProgress,
                onLog: pushJobLog,
              });
              for (const t of targets) {
                const k = revealed.get(t.entitlementId);
                if (k) {
                  t.key = k;
                  t.keyStatus = "revealed";
                }
              }
            }

            const ready = targets.filter((g) => validSteamKey(g.key));
            if (ready.length === 0) {
              pushJobLog("No valid Steam keys were obtained to redeem.");
            } else {
              const summary = await redeemSteamBatch(steamSession, ready, {
                onLog: pushJobLog,
                onProgress: (updated, idx, total) => {
                  const orig = exportData.games.find(
                    (x) => x.entitlementId === updated.entitlementId,
                  );
                  if (orig) {
                    orig.key = updated.key;
                    orig.keyStatus = updated.keyStatus;
                    orig.localStatus = updated.localStatus;
                    orig.localNote = updated.localNote;
                    saveExportFile(exportData, getDefaultExportFile());
                  }
                  updateJobProgress(idx, total, `Redeeming on Steam (${idx}/${total}): ${updated.title}`);
                },
              });
              pushJobLog(
                `Done: ${summary.redeemed} redeemed, ${summary.owned} already owned, ${summary.errors} errors.`,
              );
              if (summary.redeemed > 0) {
                pushJobLog("Refreshing owned games list from Steam…");
                const refreshedCat = await ensureCatalogIfLoggedIn(true);
                if (refreshedCat) {
                  pushJobLog(`✓ Steam owned list updated (${refreshedCat.ownedAppIds.size} apps).`);
                }
              }
            }

            job.running = false;
            job.kind = "idle";
            job.message = "Redemption complete.";
            broadcastEvent("done", { kind: "redeem" });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            pushJobLog(`✗ Redemption failed: ${msg}`);
            job.running = false;
            job.kind = "idle";
            job.message = `Redemption failed: ${msg}`;
            broadcastEvent("done", { kind: "redeem", error: msg });
          }
        })();

        sendJson(res, 202, { started: true, count: targets.length });
        return;
      }

      if (method === "GET" && serveStatic(pathname, res)) {
        return;
      }

      sendError(res, 404, "Not found");
    } catch (err) {
      sendError(res, 500, err instanceof Error ? err.message : String(err));
    }
  });
}
