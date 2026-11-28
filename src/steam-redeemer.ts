import fs from "node:fs";
import { ensureDataDirs, getRedeemLogFile, validSteamKey } from "./config.ts";
import { STEAM_KEYS_PAGE, STEAM_REDEEM_API, SteamSession } from "./steam-auth.ts";
import type { HumbleGameEntry, LocalRedeemStatus } from "./types.ts";

const SHORT_ERRORS: Record<number, string> = {
  4: "invalid key",
  5: "invalid key",
  8: "already registered",
  9: "already owned",
  13: "region locked",
  14: "invalid key",
  15: "used elsewhere",
  24: "requires base game",
  36: "requires PS3",
  49: "region locked",
  50: "wallet code",
  53: "rate limited",
};

export interface SteamRedeemOutcome {
  code: number;
  message: string;
}

export async function redeemSingleSteamKey(
  session: SteamSession,
  key: string,
): Promise<SteamRedeemOutcome> {
  if (!key) return { code: 14, message: "empty key" };

  let sessionId = session.getCookieValue("sessionid", "store.steampowered.com") ?? "";
  if (!sessionId) {
    await session.fetch(STEAM_KEYS_PAGE);
    sessionId = session.getCookieValue("sessionid", "store.steampowered.com") ?? "";
  }

  const resp = await session.fetch(STEAM_REDEEM_API, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      Accept: "application/json, text/javascript, */*; q=0.01",
      Referer: STEAM_KEYS_PAGE,
      Origin: "https://store.steampowered.com",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: new URLSearchParams({
      product_key: key.trim(),
      sessionid: sessionId,
    }),
  });

  if (!resp.ok) {
    if (resp.status === 429) {
      return { code: 53, message: "rate limited (HTTP 429)" };
    }
    return { code: resp.status, message: `Steam HTTP ${resp.status}` };
  }

  const rawText = await resp.text();
  let blob: {
    success?: number;
    purchase_result_details?: number;
    purchase_receipt_info?: {
      result_detail?: number;
      line_items?: Array<{ line_item_description?: string }>;
    };
  };
  try {
    blob = JSON.parse(rawText) as typeof blob;
  } catch {
    return { code: 53, message: "unexpected non-JSON response (rate limit or expired login)" };
  }

  if (blob.success === 1) {
    const pkgName = blob.purchase_receipt_info?.line_items?.[0]?.line_item_description;
    return {
      code: 0,
      message: pkgName ? `activated: ${pkgName}` : "activated",
    };
  }

  const code =
    blob.purchase_result_details ??
    blob.purchase_receipt_info?.result_detail ??
    53;
  const message = SHORT_ERRORS[code] ?? `error code ${code}`;
  return { code, message };
}

/** Append one game entry to data/<kind>.json (creates or grows a JSON array). */
function appendJsonLog(kind: "redeemed" | "already_owned" | "errored", game: HumbleGameEntry): void {
  ensureDataDirs();
  const file = getRedeemLogFile(kind);
  let arr: unknown[] = [];
  try {
    if (fs.existsSync(file)) arr = JSON.parse(fs.readFileSync(file, "utf8")) as unknown[];
  } catch {
    // start fresh on parse error
  }
  arr.push({
    entitlementId: game.entitlementId,
    title: game.title,
    platform: game.platform,
    key: game.key ?? null,
    note: game.localNote ?? null,
    redeemedAt: new Date().toISOString(),
  });
  fs.writeFileSync(file, JSON.stringify(arr, null, 2), "utf8");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface RedeemBatchSummary {
  redeemed: number;
  owned: number;
  errors: number;
}

export async function redeemSteamBatch(
  session: SteamSession,
  games: HumbleGameEntry[],
  callbacks?: {
    onProgress?: (updatedGame: HumbleGameEntry, index: number, total: number) => void;
    onLog?: (line: string) => void;
  },
): Promise<RedeemBatchSummary> {
  let redeemed = 0;
  let owned = 0;
  let errors = 0;

  for (let i = 0; i < games.length; i++) {
    const game = games[i]!;
    const tag = `[${i + 1}/${games.length}]`;

    if (!validSteamKey(game.key)) {
      game.localStatus = "errored";
      game.localNote = "invalid/missing key";
      appendJsonLog("errored", game);
      errors++;
      callbacks?.onLog?.(`${tag} ✗ ${game.title} — invalid/missing key`);
      callbacks?.onProgress?.(game, i + 1, games.length);
      continue;
    }

    let outcome = await redeemSingleSteamKey(session, game.key);

    if (outcome.code === 53) {
      callbacks?.onLog?.(
        `${tag} ⏳ Steam rate limit hit on ${game.title} (${outcome.message}). Waiting 60m before retrying…`,
      );
      let waited = 0;
      const waitSeconds = 3600;
      while (outcome.code === 53) {
        await sleep(1000);
        waited++;
        if (waited % 60 === 0) {
          const remainingMin = Math.ceil((waitSeconds - (waited % waitSeconds)) / 60);
          callbacks?.onLog?.(`   Still rate limited — retrying in ~${remainingMin}m…`);
        }
        if (waited % waitSeconds === 0) {
          outcome = await redeemSingleSteamKey(session, game.key);
        }
      }
    }

    let status: LocalRedeemStatus;
    if (outcome.code === 0) {
      status = "redeemed";
      redeemed++;
      game.localNote = outcome.message;
      appendJsonLog("redeemed", game);
      callbacks?.onLog?.(`${tag} ✓ ${game.title} — ${outcome.message}`);
    } else if (outcome.code === 8 || outcome.code === 9 || outcome.code === 15) {
      status = "already_owned";
      owned++;
      game.localNote = outcome.message;
      appendJsonLog("already_owned", game);
      callbacks?.onLog?.(`${tag} ⊘ ${game.title} — ${outcome.message}`);
    } else {
      status = "errored";
      errors++;
      game.localNote = outcome.message;
      appendJsonLog("errored", game);
      callbacks?.onLog?.(`${tag} ✗ ${game.title} — ${outcome.message}`);
    }

    game.localStatus = status;
    callbacks?.onProgress?.(game, i + 1, games.length);
  }

  return { redeemed, owned, errors };
}
