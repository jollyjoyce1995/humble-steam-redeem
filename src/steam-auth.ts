import crypto from "node:crypto";
import fs from "node:fs";
import QRCode from "qrcode";
import { ensureStateDir, getSteamCookiesFile } from "./config.ts";

const STEAM_API = "https://api.steampowered.com";
const STEAM_LOGIN_URL = "https://login.steampowered.com";
export const STEAM_KEYS_PAGE = "https://store.steampowered.com/account/registerkey";
export const STEAM_USERDATA_API = "https://store.steampowered.com/dynamicstore/userdata/";
export const STEAM_REDEEM_API = "https://store.steampowered.com/account/ajaxregisterkey/";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path?: string;
  secure?: boolean;
}

export class SteamSession {
  private cookies: StoredCookie[] = [];

  constructor(initialCookies: StoredCookie[] = []) {
    this.cookies = initialCookies;
  }

  static load(): SteamSession | null {
    try {
      const file = getSteamCookiesFile();
      if (!fs.existsSync(file)) return null;
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as StoredCookie[];
      return new SteamSession(raw);
    } catch {
      return null;
    }
  }

  static clear(): void {
    try {
      const file = getSteamCookiesFile();
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
      }
    } catch {
      // ignore
    }
  }

  save(): void {
    ensureStateDir();
    fs.writeFileSync(getSteamCookiesFile(), JSON.stringify(this.cookies, null, 2), "utf8");
  }

  setCookie(cookie: StoredCookie): void {
    const idx = this.cookies.findIndex(
      (c) => c.name === cookie.name && c.domain === cookie.domain,
    );
    if (idx >= 0) {
      this.cookies[idx] = cookie;
    } else {
      this.cookies.push(cookie);
    }
  }

  getCookieValue(name: string, domainSubstring?: string): string | undefined {
    return this.cookies.find(
      (c) =>
        c.name === name &&
        (!domainSubstring || c.domain.includes(domainSubstring)),
    )?.value;
  }

  getSteamId(): string | null {
    const val = this.getCookieValue("steamLoginSecure", "store.steampowered.com");
    if (!val) return null;
    return val.split("%7C%7C")[0] || null;
  }

  getCookieHeader(urlStr: string): string {
    const host = new URL(urlStr).hostname;
    const matched = this.cookies.filter((c) => {
      const dom = c.domain.startsWith(".") ? c.domain.slice(1) : c.domain;
      return host === dom || host.endsWith(`.${dom}`);
    });
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  private captureSetCookies(urlStr: string, headers: Headers): void {
    const host = new URL(urlStr).hostname;
    const setCookies = headers.getSetCookie ? headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const parts = raw.split(";").map((p) => p.trim());
      const [nameVal, ...attrs] = parts;
      if (!nameVal) continue;
      const eq = nameVal.indexOf("=");
      if (eq <= 0) continue;
      const name = nameVal.slice(0, eq);
      const value = nameVal.slice(eq + 1);
      let domain = host;
      let secure = false;
      for (const attr of attrs) {
        const lower = attr.toLowerCase();
        if (lower.startsWith("domain=")) {
          domain = attr.slice(7).replace(/^\./, "");
        } else if (lower === "secure") {
          secure = true;
        }
      }
      this.setCookie({ name, value, domain, secure });
    }
  }

  async fetch(urlStr: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    const cookieHeader = this.getCookieHeader(urlStr);
    if (cookieHeader && !headers.has("Cookie")) {
      headers.set("Cookie", cookieHeader);
    }
    if (!headers.has("User-Agent")) {
      headers.set(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
      );
    }
    const resp = await fetch(urlStr, { ...init, headers });
    this.captureSetCookies(urlStr, resp.headers);
    return resp;
  }

  async isLoggedIn(): Promise<boolean> {
    try {
      const resp = await this.fetch(STEAM_KEYS_PAGE, { redirect: "manual" });
      return resp.status !== 301 && resp.status !== 302 && resp.status < 400;
    } catch {
      return false;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function finalizeSession(
  session: SteamSession,
  refreshToken: string,
): Promise<SteamSession> {
  for (const initUrl of [
    "https://steamcommunity.com",
    "https://store.steampowered.com",
  ]) {
    await session.fetch(initUrl);
  }

  let sessionId = session.getCookieValue("sessionid", "steamcommunity.com");
  if (!sessionId) {
    sessionId = crypto.randomBytes(12).toString("hex");
  }
  for (const domain of [
    "store.steampowered.com",
    "help.steampowered.com",
    "steamcommunity.com",
  ]) {
    session.setCookie({ name: "sessionid", value: sessionId, domain });
  }

  const body = new URLSearchParams({
    nonce: refreshToken,
    sessionid: sessionId,
    redir: "https://store.steampowered.com/login/home/?goto=",
  });
  const finalizeResp = await session.fetch(`${STEAM_LOGIN_URL}/jwt/finalizelogin`, {
    method: "POST",
    body,
  });
  const finalizeJson = (await finalizeResp.json()) as {
    steamID?: string;
    transfer_info?: Array<{ url?: string; params?: Record<string, string> }>;
  };

  const steamIdStr = finalizeJson.steamID ?? "";
  for (const transfer of finalizeJson.transfer_info ?? []) {
    if (!transfer.url) continue;
    const params = new URLSearchParams({ ...(transfer.params ?? {}), steamID: steamIdStr });
    await session.fetch(transfer.url, { method: "POST", body: params });
  }

  const hasStoreLogin = Boolean(
    session.getCookieValue("steamLoginSecure", "store.steampowered.com"),
  );
  if (!hasStoreLogin) {
    for (const transfer of finalizeJson.transfer_info ?? []) {
      const authToken = transfer.params?.auth;
      if (!authToken || !transfer.url) continue;
      const host = new URL(transfer.url).hostname;
      session.setCookie({
        name: "steamLoginSecure",
        value: `${steamIdStr}%7C%7C${authToken}`,
        domain: host,
        secure: true,
      });
    }
  }

  session.save();
  return session;
}

export interface SteamAuthPendingState {
  phase: "idle" | "qr_waiting" | "needs_2fa" | "authenticated" | "error";
  qrDataUrl?: string;
  needsTotp?: boolean;
  needsEmail?: boolean;
  needsMobileConfirm?: boolean;
  message?: string;
  steamId?: string | null;
}

interface ActiveSteamAttempt {
  id: number;
  session: SteamSession;
  clientId: string;
  requestId: string;
  steamId: string;
  cancelled: boolean;
  state: SteamAuthPendingState;
}

let currentAttempt: ActiveSteamAttempt | null = null;
let attemptCounter = 0;

function cancelActiveAttempt(): void {
  if (currentAttempt) {
    currentAttempt.cancelled = true;
    currentAttempt = null;
  }
}

function startBackgroundPoll(attempt: ActiveSteamAttempt): void {
  (async () => {
    for (let i = 0; i < 90; i++) {
      if (attempt.cancelled) return;
      try {
        const pollResp = await attempt.session.fetch(
          `${STEAM_API}/IAuthenticationService/PollAuthSessionStatus/v1`,
          {
            method: "POST",
            body: new URLSearchParams({
              client_id: attempt.clientId,
              request_id: attempt.requestId,
            }),
          },
        );
        const pollJson = (await pollResp.json()) as {
          response?: { refresh_token?: string };
        };
        if (pollJson.response?.refresh_token) {
          if (attempt.cancelled) return;
          await finalizeSession(attempt.session, pollJson.response.refresh_token);
          attempt.state = {
            phase: "authenticated",
            steamId: attempt.session.getSteamId(),
            message: "Steam sign-in completed.",
          };
          return;
        }
      } catch {
        // transient network error, continue polling
      }
      await sleep(2000);
    }

    if (!attempt.cancelled && attempt.state.phase !== "authenticated") {
      attempt.state = {
        phase: "error",
        message: "Steam authentication timed out.",
      };
    }
  })().catch((err) => {
    if (!attempt.cancelled) {
      attempt.state = {
        phase: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

export async function getSteamAuthState(): Promise<SteamAuthPendingState> {
  if (currentAttempt && (currentAttempt.state.phase === "qr_waiting" || currentAttempt.state.phase === "needs_2fa")) {
    return currentAttempt.state;
  }
  const existing = SteamSession.load();
  if (existing && (await existing.isLoggedIn())) {
    return {
      phase: "authenticated",
      steamId: existing.getSteamId(),
      message: "Signed in to Steam.",
    };
  }
  if (currentAttempt) {
    return currentAttempt.state;
  }
  return { phase: "idle" };
}

export async function startSteamQrLogin(): Promise<SteamAuthPendingState> {
  cancelActiveAttempt();
  const session = new SteamSession();

  const beginResp = await session.fetch(
    `${STEAM_API}/IAuthenticationService/BeginAuthSessionViaQR/v1`,
    {
      method: "POST",
      body: new URLSearchParams({ device_friendly_name: "Humble Steam Redeemer" }),
    },
  );
  const beginJson = (await beginResp.json()) as {
    response?: {
      challenge_url?: string;
      client_id?: string;
      request_id?: string;
    };
  };
  const { challenge_url, client_id, request_id } = beginJson.response ?? {};
  if (!challenge_url || !client_id || !request_id) {
    throw new Error("Steam did not return a QR challenge.");
  }

  const qrDataUrl = await QRCode.toDataURL(challenge_url, {
    width: 240,
    margin: 2,
  });

  const attempt: ActiveSteamAttempt = {
    id: ++attemptCounter,
    session,
    clientId: client_id,
    requestId: request_id,
    steamId: "",
    cancelled: false,
    state: {
      phase: "qr_waiting",
      qrDataUrl,
      message: "Scan QR code with the Steam mobile app.",
    },
  };
  currentAttempt = attempt;
  startBackgroundPoll(attempt);
  return attempt.state;
}

export async function startSteamCredentialsLogin(
  username: string,
  pwd: string,
): Promise<SteamAuthPendingState> {
  cancelActiveAttempt();
  const session = new SteamSession();

  const rsaResp = await session.fetch(
    `${STEAM_API}/IAuthenticationService/GetPasswordRSAPublicKey/v1?account_name=${encodeURIComponent(username)}`,
  );
  const rsaData = (
    (await rsaResp.json()) as {
      response?: {
        publickey_mod: string;
        publickey_exp: string;
        timestamp: string;
      };
    }
  ).response;

  if (!rsaData?.publickey_mod) {
    throw new Error("Failed to fetch Steam RSA public key.");
  }

  const jwk = {
    kty: "RSA",
    n: Buffer.from(rsaData.publickey_mod, "hex").toString("base64url"),
    e: Buffer.from(
      rsaData.publickey_exp.length % 2 === 1
        ? `0${rsaData.publickey_exp}`
        : rsaData.publickey_exp,
      "hex",
    ).toString("base64url"),
  };
  const publicKey = crypto.createPublicKey({ key: jwk, format: "jwk" });
  const encryptedPassword = crypto
    .publicEncrypt(
      { key: publicKey, padding: crypto.constants.RSA_PKCS1_PADDING },
      Buffer.from(pwd, "utf8"),
    )
    .toString("base64");

  const beginResp = await session.fetch(
    `${STEAM_API}/IAuthenticationService/BeginAuthSessionViaCredentials/v1`,
    {
      method: "POST",
      body: new URLSearchParams({
        persistence: "1",
        encrypted_password: encryptedPassword,
        account_name: username,
        encryption_timestamp: rsaData.timestamp,
      }),
    },
  );
  const beginData = (
    (await beginResp.json()) as {
      response?: {
        client_id?: string;
        steamid?: string;
        request_id?: string;
        allowed_confirmations?: Array<{ confirmation_type?: number }>;
      };
    }
  ).response;

  if (!beginData?.client_id || !beginData.request_id || !beginData.steamid) {
    throw new Error("Steam login failed — check your username and password.");
  }

  const confTypes = new Set(
    (beginData.allowed_confirmations ?? []).map((c) => c.confirmation_type),
  );

  const attempt: ActiveSteamAttempt = {
    id: ++attemptCounter,
    session,
    clientId: beginData.client_id,
    requestId: beginData.request_id,
    steamId: beginData.steamid,
    cancelled: false,
    state: {
      phase: "needs_2fa",
      needsTotp: confTypes.has(3),
      needsMobileConfirm: confTypes.has(4),
      needsEmail: confTypes.has(2),
      message: confTypes.has(4)
        ? "Approve in Steam mobile app or enter your 2FA code."
        : confTypes.has(2)
          ? "Enter your Steam Guard email code."
          : "Enter your Steam 2FA code.",
    },
  };
  currentAttempt = attempt;
  startBackgroundPoll(attempt);
  return attempt.state;
}

export async function submitSteamGuardCode(
  code: string,
  codeType?: "2" | "3",
): Promise<SteamAuthPendingState> {
  if (!currentAttempt || currentAttempt.state.phase !== "needs_2fa") {
    throw new Error("No pending Steam 2FA login.");
  }
  const type =
    codeType ?? (currentAttempt.state.needsEmail && !currentAttempt.state.needsTotp ? "2" : "3");

  const resp = await currentAttempt.session.fetch(
    `${STEAM_API}/IAuthenticationService/UpdateAuthSessionWithSteamGuardCode/v1`,
    {
      method: "POST",
      body: new URLSearchParams({
        client_id: currentAttempt.clientId,
        steamid: currentAttempt.steamId,
        code: code.trim(),
        code_type: type,
      }),
    },
  );

  if (!resp.ok) {
    throw new Error(`Steam Guard code rejected (HTTP ${resp.status}).`);
  }

  // Wait briefly for poll to complete
  for (let i = 0; i < 6; i++) {
    const pollResp = await currentAttempt.session.fetch(
      `${STEAM_API}/IAuthenticationService/PollAuthSessionStatus/v1`,
      {
        method: "POST",
        body: new URLSearchParams({
          client_id: currentAttempt.clientId,
          request_id: currentAttempt.requestId,
        }),
      },
    );
    const pollJson = (await pollResp.json()) as {
      response?: { refresh_token?: string };
    };
    if (pollJson.response?.refresh_token) {
      currentAttempt.cancelled = true;
      await finalizeSession(currentAttempt.session, pollJson.response.refresh_token);
      currentAttempt.state = {
        phase: "authenticated",
        steamId: currentAttempt.session.getSteamId(),
        message: "Steam sign-in completed.",
      };
      return currentAttempt.state;
    }
    await sleep(1000);
  }

  return currentAttempt.state;
}

export function logoutSteam(): void {
  cancelActiveAttempt();
  SteamSession.clear();
}
