import fs from "node:fs";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
import {
  ensureStateDir,
  getDefaultExportFile,
  getHumbleCookiesFile,
  loadExportFile,
  saveExportFile,
} from "./config.ts";
import {
  collectNodes,
  extractFlightFromHtml,
  extractServerActions,
  parseFlightPayload,
} from "./flight.ts";
import type { HumbleExportFile, HumbleGameEntry, KeyStatus } from "./types.ts";

const HUMBLE_BASE = "https://www.humblebundle.com";
const HUMBLE_LIBRARY_URL = `${HUMBLE_BASE}/home/library`;
const HUMBLE_LOGIN_URL =
  "https://auth.humblebundle.com/login?return_to=https%3A%2F%2Fwww.humblebundle.com%2Fhome%2Flibrary";

// Use a standard non-HeadlessChrome UA so Cloudflare treats headless Chromium normally.
const CLEAN_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

function isHeadless(): boolean {
  return process.env.HUMBLE_HEADLESS !== "false";
}

interface RawEntitlementKey {
  id?: string;
  title?: string;
  subTitle?: string;
  type?: string;
  redeemable?: boolean;
  expired?: boolean;
  notGiftable?: boolean;
  outOfStock?: boolean;
  giftStatus?: string;
  keyIntegrationId?: string | null;
  redeemedAt?: string | null;
  steamAppId?: number | null;
  steam_app_id?: number | null;
  redemptionData?: {
    keyFormatted?: string | null;
  };
}

interface RawLibraryItem {
  id?: string;
  productEntitlementId?: string;
  title?: string;
  subTitle?: string;
  itemType?: string;
  type?: string;
  choiceDate?: string | null;
  deliveryMethods?: string[];
  entitlements?: {
    keys?: RawEntitlementKey[];
  };
}

interface FilterLibraryResult {
  success?: boolean;
  error?: string;
  results?: RawLibraryItem[];
  pagination?: {
    page?: number;
    totalPages?: number;
    totalDocs?: number;
  };
}

export interface HumbleAuthState {
  phase: "idle" | "needs_code" | "authenticated" | "error";
  email?: string;
  message?: string;
}

interface PendingHumbleLogin {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  email: string;
}

let pendingLogin: PendingHumbleLogin | null = null;

async function closePendingLogin(): Promise<void> {
  if (pendingLogin) {
    try {
      await pendingLogin.browser.close();
    } catch {
      // ignore
    }
    pendingLogin = null;
  }
}

function hasSavedCookies(): boolean {
  return fs.existsSync(getHumbleCookiesFile());
}

async function createContext(): Promise<{
  browser: Browser;
  context: BrowserContext;
  page: Page;
}> {
  const browser = await chromium.launch({
    headless: isHeadless(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const cookiesFile = getHumbleCookiesFile();
  const contextOptions: Parameters<Browser["newContext"]>[0] = {
    userAgent: CLEAN_USER_AGENT,
    ...(fs.existsSync(cookiesFile) ? { storageState: cookiesFile } : {}),
  };
  const context = await browser.newContext(contextOptions);
  const page = await context.newPage();
  return { browser, context, page };
}

async function getSessionStatus(page: Page): Promise<{
  authenticated: boolean;
  email?: string;
}> {
  try {
    const res = await page.evaluate(async () => {
      const r = await fetch("/api/auth/session-status", { credentials: "include" });
      if (!r.ok) return { status: "anonymous" };
      return r.json();
    });
    const status = String((res as { status?: string }).status ?? "anonymous");
    const email =
      (res as { email?: string; user?: { email?: string } }).email ??
      (res as { user?: { email?: string } }).user?.email;
    return { authenticated: status !== "anonymous", email };
  } catch {
    return { authenticated: false };
  }
}

export async function checkHumbleSession(): Promise<HumbleAuthState> {
  if (pendingLogin) {
    return {
      phase: "needs_code",
      email: pendingLogin.email,
      message: "Enter the Humble Guard / verification code sent to your email.",
    };
  }
  if (!hasSavedCookies()) {
    return { phase: "idle" };
  }

  const { browser, page } = await createContext();
  try {
    await page.goto(HUMBLE_LIBRARY_URL, { waitUntil: "domcontentloaded", timeout: 25000 });
    const st = await getSessionStatus(page);
    if (st.authenticated) {
      return {
        phase: "authenticated",
        email: st.email,
        message: "Signed in to Humble Bundle.",
      };
    }
    return { phase: "idle", message: "Saved Humble session expired." };
  } catch (err) {
    return {
      phase: "idle",
      message: err instanceof Error ? err.message : String(err),
    };
  } finally {
    await browser.close();
  }
}

async function readAuthErrorText(page: Page): Promise<string | null> {
  try {
    const msg = await page.evaluate(() => {
      const el = document.querySelector('[role="alert"], [data-testid*="error"], .text-destructive');
      return el?.textContent?.trim() || null;
    });
    return msg;
  } catch {
    return null;
  }
}

async function finishOrAwaitCode(
  browser: Browser,
  context: BrowserContext,
  page: Page,
  email: string,
): Promise<HumbleAuthState> {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    if (page.url().startsWith(HUMBLE_BASE)) {
      const st = await getSessionStatus(page);
      if (st.authenticated) {
        ensureStateDir();
        await context.storageState({ path: getHumbleCookiesFile() });
        await browser.close();
        return {
          phase: "authenticated",
          email: st.email || email,
          message: "Signed in to Humble Bundle.",
        };
      }
    }

    const hasCodeInput = (await page.locator('input[name="code"]').count()) > 0;
    if (hasCodeInput) {
      pendingLogin = { browser, context, page, email };
      return {
        phase: "needs_code",
        email,
        message: "Humble Bundle requested a verification / Humble Guard code.",
      };
    }

    const errText = await readAuthErrorText(page);
    if (errText) {
      await browser.close();
      throw new Error(errText);
    }

    await new Promise((r) => setTimeout(r, 500));
  }

  await browser.close();
  throw new Error(
    "Humble login timed out or encountered a challenge. You can also paste your ory_session cookie directly.",
  );
}

export async function startHumbleLogin(
  email?: string,
  password?: string,
): Promise<HumbleAuthState> {
  await closePendingLogin();

  if (!email && !password) {
    const existing = await checkHumbleSession();
    if (existing.phase === "authenticated") return existing;
    throw new Error("No valid saved Humble session. Enter your Humble credentials or session cookie.");
  }

  if (!email || !password) {
    throw new Error("Both Humble email and password are required (or leave both blank to reuse saved session).");
  }

  ensureStateDir();
  const { browser, context, page } = await createContext();

  try {
    await page.goto(HUMBLE_LOGIN_URL, { waitUntil: "networkidle", timeout: 30000 });

    // If saved cookies already signed us in and redirected back to /home/library
    if (page.url().startsWith(HUMBLE_BASE)) {
      const st = await getSessionStatus(page);
      if (st.authenticated) {
        await context.storageState({ path: getHumbleCookiesFile() });
        await browser.close();
        return {
          phase: "authenticated",
          email: st.email || email,
          message: "Signed in to Humble Bundle.",
        };
      }
    }

    const idInput = page.locator('input[name="identifier"]');
    await idInput.waitFor({ state: "visible", timeout: 15000 });
    await idInput.fill(email.trim());

    const submitBtn = page.locator('button[name="method"][type="submit"], button[type="submit"]').first();
    await submitBtn.click();

    // Wait for password input, code input, or error
    await Promise.race([
      page.locator('input[name="password"]').waitFor({ state: "visible", timeout: 15000 }),
      page.locator('input[name="code"]').waitFor({ state: "visible", timeout: 15000 }),
    ]).catch(() => undefined);

    if ((await page.locator('input[name="password"]').count()) > 0) {
      await page.locator('input[name="password"]').fill(password);
      await page.locator('button[type="submit"]').first().click();
    }

    return await finishOrAwaitCode(browser, context, page, email.trim());
  } catch (err) {
    if (!pendingLogin) {
      await browser.close().catch(() => undefined);
    }
    throw err;
  }
}

export async function submitHumbleCode(code: string): Promise<HumbleAuthState> {
  if (!pendingLogin) {
    throw new Error("No pending Humble verification code step.");
  }
  const { browser, context, page, email } = pendingLogin;
  pendingLogin = null;

  try {
    const codeInput = page.locator('input[name="code"]');
    await codeInput.fill(code.trim());
    await page.locator('button[type="submit"]').first().click();
    return await finishOrAwaitCode(browser, context, page, email);
  } catch (err) {
    if (!pendingLogin) {
      await browser.close().catch(() => undefined);
    }
    throw err;
  }
}

export async function setHumbleSessionCookie(rawCookie: string): Promise<HumbleAuthState> {
  await closePendingLogin();
  const trimmed = rawCookie.trim();
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx <= 0) {
    throw new Error("Paste cookie as name=value (e.g. ory_session_...=...).");
  }
  const name = trimmed.slice(0, eqIdx).trim();
  const value = trimmed.slice(eqIdx + 1).trim();

  ensureStateDir();
  const storageState = {
    cookies: [
      {
        name,
        value,
        domain: ".humblebundle.com",
        path: "/",
        expires: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
        httpOnly: true,
        secure: true,
        sameSite: "Lax" as const,
      },
    ],
    origins: [],
  };
  fs.writeFileSync(getHumbleCookiesFile(), JSON.stringify(storageState, null, 2), "utf8");

  const st = await checkHumbleSession();
  if (st.phase !== "authenticated") {
    logoutHumble();
    throw new Error("That cookie was not accepted by Humble Bundle.");
  }
  return st;
}

export function logoutHumble(): void {
  void closePendingLogin();
  try {
    const file = getHumbleCookiesFile();
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  } catch {
    // ignore
  }
}

async function discoverActionIds(
  page: Page,
  extraPaths: string[] = [],
): Promise<Record<string, string>> {
  const chunkUrls = new Set<string>();

  const collectFromPage = async (urlPath?: string) => {
    const html = urlPath
      ? await (await page.request.get(`${HUMBLE_BASE}${urlPath}`)).text()
      : await page.content();
    const re = /\/_next\/static\/chunks\/[^"'\\\s]+\.js/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
      chunkUrls.add(m[0]);
    }
  };

  await collectFromPage();
  for (const p of extraPaths) {
    try {
      await collectFromPage(p);
    } catch {
      // Ignore
    }
  }

  const actions: Record<string, string> = {};
  const urls = [...chunkUrls];

  for (let i = 0; i < urls.length; i += 8) {
    const batch = urls.slice(i, i + 8);
    const sources = await Promise.all(
      batch.map(async (u) => {
        try {
          const r = await page.request.get(`${HUMBLE_BASE}${u}`);
          return r.ok() ? await r.text() : "";
        } catch {
          return "";
        }
      }),
    );

    for (const src of sources) {
      Object.assign(actions, extractServerActions(src));
    }
  }

  return actions;
}

function unescapeHtmlEntities(str: string): string {
  return str
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x2F;/g, "/")
    .replace(/&amp;/g, "&");
}

function deriveKeyStatus(k: RawEntitlementKey): KeyStatus {
  if (k.giftStatus === "gifted") return "gifted";
  if (k.expired) return "expired";
  if (k.outOfStock) return "out_of_stock";
  if (k.redeemedAt || k.redemptionData?.keyFormatted) return "revealed";
  if (k.redeemable === false) return "unavailable";
  return "unrevealed";
}

function normalizeEntitlementKeys(
  item: RawLibraryItem,
  sourceUrl: string,
): HumbleGameEntry[] {
  const keys = item.entitlements?.keys ?? [];
  const entries: HumbleGameEntry[] = [];

  for (const k of keys) {
    const entitlementId = k.id ?? "";
    if (!entitlementId) continue;

    const rawKey = k.redemptionData?.keyFormatted
      ? unescapeHtmlEntities(k.redemptionData.keyFormatted).trim()
      : null;

    const bundleTitle =
      item.itemType === "content-entitlement"
        ? k.subTitle || item.subTitle || ""
        : item.title || k.subTitle || item.subTitle || "";

    entries.push({
      entitlementId,
      libraryItemId: item.productEntitlementId ?? item.id ?? entitlementId,
      title: (k.title || item.title || "Untitled").trim(),
      bundleTitle: bundleTitle.trim(),
      platform: (k.type || item.deliveryMethods?.[0] || "unknown").toLowerCase(),
      itemType: item.type || item.itemType || "unknown",
      keyStatus: deriveKeyStatus(k),
      key: rawKey,
      redeemable: Boolean(k.redeemable ?? true),
      expired: Boolean(k.expired),
      notGiftable: Boolean(k.notGiftable),
      keyIntegrationId: k.keyIntegrationId ?? null,
      steamAppId: k.steamAppId ?? k.steam_app_id ?? null,
      choiceDate: item.choiceDate ?? null,
      sourceUrl,
    });
  }

  return entries;
}

async function fetchFilterLibraryPage(
  page: Page,
  actionId: string,
  pageNum: number,
  limit: number,
): Promise<FilterLibraryResult | null> {
  const flightText = await page.evaluate(
    async ({ actionId, pageNum, limit }) => {
      const prevState = {
        results: [],
        pagination: { page: 1, totalPages: 1, totalDocs: 0 },
        success: true,
      };
      const fd = new FormData();
      fd.append("_1_requestId", String(pageNum));
      fd.append("_1_query", "");
      fd.append("_1_sort", "mostRecent");
      fd.append("_1_cursor", String(limit * pageNum));
      fd.append("_1_page", String(pageNum));
      fd.append("_1_limit", String(limit));
      fd.append("_1_hideRevealed", "false");
      fd.append("_1_hideExpired", "false");
      fd.append("_1_dateExpires", "");
      fd.append("0", JSON.stringify([prevState, "$K1"]));

      const resp = await fetch("/home/library", {
        method: "POST",
        credentials: "include",
        headers: {
          Accept: "text/x-component",
          "Next-Action": actionId,
        },
        body: fd,
      });

      if (!resp.ok) {
        throw new Error(`filterUserLibrary HTTP ${resp.status}`);
      }
      return resp.text();
    },
    { actionId, pageNum, limit },
  );

  const parsed = parseFlightPayload(flightText);
  const matches = collectNodes<FilterLibraryResult>(
    parsed,
    (node): node is Record<string, unknown> & FilterLibraryResult =>
      Array.isArray(node.results) && typeof node.pagination === "object",
  );
  return matches[0] ?? null;
}

async function fetchDetailItem(
  page: Page,
  detailPath: string,
): Promise<RawLibraryItem[]> {
  const rscText = await page.evaluate(async (p) => {
    const r = await fetch(p, {
      credentials: "include",
      headers: { RSC: "1" },
    });
    if (r.ok) {
      const ct = r.headers.get("content-type") ?? "";
      const body = await r.text();
      if (ct.includes("text/x-component")) {
        return { kind: "rsc" as const, body };
      }
      return { kind: "html" as const, body };
    }
    return null;
  }, detailPath);

  if (!rscText) return [];
  const flightPayload =
    rscText.kind === "rsc" ? rscText.body : extractFlightFromHtml(rscText.body);
  const parsed = parseFlightPayload(flightPayload);

  return collectNodes<RawLibraryItem>(
    parsed,
    (node): node is Record<string, unknown> & RawLibraryItem => {
      const ents = node.entitlements as { keys?: unknown } | undefined;
      return Boolean(ents && Array.isArray(ents.keys));
    },
  );
}

export interface ExportCallbacks {
  onProgress?: (current: number, total: number, message: string) => void;
  onLog?: (line: string) => void;
}

export async function exportHumbleLibraryViaBrowser(
  outputPath = getDefaultExportFile(),
  callbacks?: ExportCallbacks,
): Promise<HumbleExportFile> {
  ensureStateDir();
  const { browser, context, page } = await createContext();

  try {
    await page.goto(HUMBLE_LIBRARY_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    const status = await getSessionStatus(page);
    if (!status.authenticated) {
      throw new Error("Not signed in to Humble Bundle. Please sign in first.");
    }

    await context.storageState({ path: getHumbleCookiesFile() });
    callbacks?.onLog?.("Discovering Humble Bundle endpoints…");

    const actions = await discoverActionIds(page);
    const filterActionId = actions.filterUserLibrary;
    if (!filterActionId) {
      throw new Error("Could not locate filterUserLibrary action on /home/library.");
    }

    const allLibraryItems = new Map<string, RawLibraryItem>();

    const initialHtml = await page.content();
    const initialFlight = parseFlightPayload(extractFlightFromHtml(initialHtml));
    const initialBundleItems = collectNodes<RawLibraryItem>(
      initialFlight,
      (node): node is Record<string, unknown> & RawLibraryItem =>
        typeof node.id === "string" &&
        typeof node.title === "string" &&
        (typeof node.productEntitlementId === "string" ||
          Boolean(
            node.entitlements &&
              Array.isArray((node.entitlements as { keys?: unknown }).keys),
          )),
    );
    for (const item of initialBundleItems) {
      if (item.id) allLibraryItems.set(item.id, item);
    }

    let currentPage = 1;
    let totalPages = 1;
    let limit = 100;

    while (currentPage <= totalPages) {
      let pageData: FilterLibraryResult | null = null;
      try {
        pageData = await fetchFilterLibraryPage(page, filterActionId, currentPage, limit);
      } catch (err) {
        if (currentPage === 1 && limit !== 5) {
          limit = 5;
          pageData = await fetchFilterLibraryPage(page, filterActionId, currentPage, limit);
        } else {
          throw err;
        }
      }

      if (
        (!pageData || !pageData.results || pageData.success === false) &&
        currentPage === 1 &&
        limit !== 5
      ) {
        limit = 5;
        pageData = await fetchFilterLibraryPage(page, filterActionId, currentPage, limit);
      }

      if (!pageData || !pageData.results) {
        if (currentPage === 1) {
          throw new Error("filterUserLibrary returned an unexpected response.");
        }
        break;
      }

      totalPages = pageData.pagination?.totalPages ?? totalPages;
      for (const item of pageData.results) {
        if (item.id) allLibraryItems.set(item.id, item);
      }
      callbacks?.onProgress?.(
        currentPage,
        totalPages,
        `Fetching Humble library pages (${currentPage}/${totalPages}, ${allLibraryItems.size} items)…`,
      );
      currentPage++;
    }

    const detailQueue: Array<{ url: string; fallbackItem: RawLibraryItem }> = [];
    const seenDetailUrls = new Set<string>();
    const gamesByEntitlementId = new Map<string, HumbleGameEntry>();

    for (const item of allLibraryItems.values()) {
      const isGroup = item.itemType === "entitlement-group";
      const detailPath = isGroup
        ? `/home/library/group/${item.id}`
        : `/home/library/${item.productEntitlementId ?? item.id}`;
      const fullUrl = `${HUMBLE_BASE}${detailPath}`;

      const inlineKeys = normalizeEntitlementKeys(item, fullUrl);
      for (const entry of inlineKeys) {
        gamesByEntitlementId.set(entry.entitlementId, entry);
      }

      const needsDetailFetch =
        isGroup ||
        (inlineKeys.length === 0 &&
          (Boolean(item.productEntitlementId) || item.type === "bundle"));

      if (needsDetailFetch && !seenDetailUrls.has(detailPath)) {
        seenDetailUrls.add(detailPath);
        detailQueue.push({ url: detailPath, fallbackItem: item });
      }
    }

    for (let i = 0; i < detailQueue.length; i++) {
      const { url, fallbackItem } = detailQueue[i]!;
      callbacks?.onProgress?.(
        i + 1,
        detailQueue.length,
        `Scanning bundle/group details (${i + 1}/${detailQueue.length})…`,
      );
      try {
        const detailItems = await fetchDetailItem(page, url);
        for (const dItem of detailItems) {
          const normalized = normalizeEntitlementKeys(
            {
              ...dItem,
              title: dItem.title || fallbackItem.title,
              choiceDate: dItem.choiceDate ?? fallbackItem.choiceDate,
            },
            `${HUMBLE_BASE}${url}`,
          );
          for (const entry of normalized) {
            if (!entry.bundleTitle && fallbackItem.title) {
              entry.bundleTitle = fallbackItem.title;
            }
            gamesByEntitlementId.set(entry.entitlementId, entry);
          }
        }
      } catch {
        // Keep inline items already found
      }
    }

    const previous = loadExportFile(outputPath);
    const prevByEntitlement = new Map(
      (previous?.games ?? []).map((g) => [g.entitlementId, g]),
    );

    const games = [...gamesByEntitlementId.values()].map((entry) => {
      const prev = prevByEntitlement.get(entry.entitlementId);
      if (prev?.localStatus) {
        return {
          ...entry,
          localStatus: prev.localStatus,
          localNote: prev.localNote,
        };
      }
      return entry;
    });

    const exportPayload: HumbleExportFile = {
      version: 1,
      exportedAt: new Date().toISOString(),
      accountEmail: status.email,
      totalLibraryItems: allLibraryItems.size,
      games,
    };

    saveExportFile(exportPayload, outputPath);
    await context.storageState({ path: getHumbleCookiesFile() });
    callbacks?.onLog?.(
      `✓ Exported ${games.length} keys/entitlements from ${allLibraryItems.size} library items.`,
    );

    return exportPayload;
  } finally {
    await browser.close();
  }
}

export async function revealHumbleKeysViaBrowser(
  gamesToReveal: HumbleGameEntry[],
  exportFilePath = getDefaultExportFile(),
  callbacks?: ExportCallbacks,
): Promise<Map<string, string>> {
  const revealedKeys = new Map<string, string>();
  if (gamesToReveal.length === 0) return revealedKeys;

  ensureStateDir();
  const { browser, context, page } = await createContext();

  try {
    await page.goto(HUMBLE_LIBRARY_URL, { waitUntil: "domcontentloaded", timeout: 30000 });
    const status = await getSessionStatus(page);
    if (!status.authenticated) {
      throw new Error("Humble session expired. Please sign in to Humble Bundle first.");
    }

    const byUrl = new Map<string, HumbleGameEntry[]>();
    for (const g of gamesToReveal) {
      const url = g.sourceUrl || `${HUMBLE_BASE}/home/library/test`;
      const list = byUrl.get(url) ?? [];
      list.push(g);
      byUrl.set(url, list);
    }

    let redeemActionId: string | undefined;
    let doneCount = 0;

    for (const [targetUrl, groupGames] of byUrl) {
      await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30000 });

      if (!redeemActionId) {
        const actions = await discoverActionIds(page, ["/home/library/test"]);
        redeemActionId = actions.redeemEntitlementAction;
      }
      if (!redeemActionId) {
        throw new Error("Could not locate redeemEntitlementAction on Humble Bundle.");
      }

      const targetPath = new URL(targetUrl).pathname;

      for (const game of groupGames) {
        doneCount++;
        callbacks?.onProgress?.(
          doneCount,
          gamesToReveal.length,
          `Revealing key on Humble (${doneCount}/${gamesToReveal.length}): ${game.title}`,
        );

        try {
          const outcome = await page.evaluate(
            async ({ redeemActionId, entitlementId, keyIntegrationId, targetPath }) => {
              const resp = await fetch(targetPath, {
                method: "POST",
                credentials: "include",
                headers: {
                  Accept: "text/x-component",
                  "Content-Type": "text/plain;charset=UTF-8",
                  "Next-Action": redeemActionId,
                },
                body: JSON.stringify([entitlementId, keyIntegrationId]),
              });
              const text = await resp.text();
              return { status: resp.status, ok: resp.ok, text };
            },
            {
              redeemActionId,
              entitlementId: game.entitlementId,
              keyIntegrationId: game.keyIntegrationId,
              targetPath,
            },
          );

          if (!outcome.ok) {
            callbacks?.onLog?.(`✗ Humble reveal failed for ${game.title}: HTTP ${outcome.status}`);
            continue;
          }

          const parsed = parseFlightPayload(outcome.text);
          const results = collectNodes<{
            success?: boolean;
            key?: string;
            errorKind?: string;
          }>(
            parsed,
            (
              n,
            ): n is Record<string, unknown> & {
              success?: boolean;
              key?: string;
              errorKind?: string;
            } => typeof n.success === "boolean",
          );

          const first = results[0];
          if (first?.success && first.key) {
            const cleanKey = unescapeHtmlEntities(first.key).trim();
            revealedKeys.set(game.entitlementId, cleanKey);
            game.key = cleanKey;
            game.keyStatus = "revealed";
            callbacks?.onLog?.(`✓ Revealed Humble key for ${game.title}`);
          } else {
            const refreshedItems = await fetchDetailItem(page, targetPath);
            let foundKey: string | null = null;
            for (const item of refreshedItems) {
              for (const k of item.entitlements?.keys ?? []) {
                if (k.id === game.entitlementId && k.redemptionData?.keyFormatted) {
                  foundKey = unescapeHtmlEntities(k.redemptionData.keyFormatted).trim();
                }
              }
            }

            if (foundKey) {
              revealedKeys.set(game.entitlementId, foundKey);
              game.key = foundKey;
              game.keyStatus = "revealed";
              callbacks?.onLog?.(`✓ Revealed Humble key for ${game.title}`);
            } else {
              callbacks?.onLog?.(
                `✗ Humble did not return key for ${game.title}` +
                  (first?.errorKind ? ` (${first.errorKind})` : ""),
              );
            }
          }
        } catch (err) {
          callbacks?.onLog?.(
            `✗ Error revealing ${game.title}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const currentExport = loadExportFile(exportFilePath);
    if (currentExport) {
      for (const g of currentExport.games) {
        const k = revealedKeys.get(g.entitlementId);
        if (k) {
          g.key = k;
          g.keyStatus = "revealed";
        }
      }
      saveExportFile(currentExport, exportFilePath);
    }

    await context.storageState({ path: getHumbleCookiesFile() });
  } finally {
    await browser.close();
  }

  return revealedKeys;
}
