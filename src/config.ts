import fs from "node:fs";
import path from "node:path";
import type { AppConfig, HumbleExportFile } from "./types.ts";

export const ROOT_DIR = process.cwd();

/** All runtime data lives in <project>/data (overridable via DATA_DIR env). */
export function getDataDir(): string {
  return process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, "data");
}

export function getStateDir(): string {
  return path.join(getDataDir(), ".state");
}

export function getConfigFile(): string {
  return path.join(getDataDir(), "config.json");
}

export function getDefaultExportFile(): string {
  return path.join(getDataDir(), "humble-games.json");
}

export function getHumbleCookiesFile(): string {
  return path.join(getStateDir(), "humble-cookies.json");
}

export function getSteamCookiesFile(): string {
  return path.join(getStateDir(), "steam-cookies.json");
}

/** JSON log files for redemption results (inside data/). */
export function getRedeemLogFile(kind: "redeemed" | "already_owned" | "errored"): string {
  return path.join(getDataDir(), `${kind}.json`);
}

export function ensureDataDirs(): void {
  fs.mkdirSync(getDataDir(), { recursive: true });
  fs.mkdirSync(getStateDir(), { recursive: true });
}

export function ensureStateDir(): void {
  ensureDataDirs();
}

export function loadConfig(): AppConfig {
  try {
    const file = getConfigFile();
    if (!fs.existsSync(file)) return {};
    return JSON.parse(fs.readFileSync(file, "utf8")) as AppConfig;
  } catch {
    return {};
  }
}

export function saveConfig(config: AppConfig): void {
  ensureDataDirs();
  fs.writeFileSync(getConfigFile(), JSON.stringify(config, null, 2), "utf8");
}

export function loadExportFile(filePath = getDefaultExportFile()): HumbleExportFile | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as HumbleExportFile;
  } catch {
    return null;
  }
}

export function saveExportFile(
  data: HumbleExportFile,
  filePath = getDefaultExportFile(),
): void {
  ensureDataDirs();
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
}

export function validSteamKey(key: string | null | undefined): key is string {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  const parts = trimmed.split("-");
  return trimmed.length === 17 && parts.length === 3 && parts.every((p) => p.length === 5);
}
