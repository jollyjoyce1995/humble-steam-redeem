export type KeyStatus =
  | "revealed"
  | "unrevealed"
  | "gifted"
  | "expired"
  | "out_of_stock"
  | "unavailable";

export type LocalRedeemStatus = "redeemed" | "already_owned" | "errored";

export interface HumbleGameEntry {
  /** Humble entitlement ID (used by redeemEntitlementAction) */
  entitlementId: string;
  /** Parent library item / product entitlement ID */
  libraryItemId: string;
  /** Game title */
  title: string;
  /** Subtitle or bundle/order title */
  bundleTitle: string;
  /** Key delivery platform/type, e.g. "steam", "epic", "gog", "external_key" */
  platform: string;
  /** Humble item type, e.g. "bundle", "storefront", "subscriptioncontent" */
  itemType: string;
  /** Current key status on Humble */
  keyStatus: KeyStatus;
  /** Revealed key string (e.g. XXXXX-XXXXX-XXXXX), or null if unrevealed */
  key: string | null;
  /** Whether the key is redeemable on Humble */
  redeemable: boolean;
  /** Whether the key is expired */
  expired: boolean;
  /** Whether gifting is disabled */
  notGiftable: boolean;
  /** Optional Humble keyIntegrationId passed to redeemEntitlementAction */
  keyIntegrationId: string | null;
  /** Steam App ID if exposed by Humble metadata */
  steamAppId: number | null;
  /** Humble Choice date if applicable */
  choiceDate: string | null;
  /** Direct Humble library URL for this item/group */
  sourceUrl: string;
  /** Local redemption tracking status from previous runs */
  localStatus?: LocalRedeemStatus;
  /** Local error/status message */
  localNote?: string;
}

export interface HumbleExportFile {
  version: number;
  exportedAt: string;
  accountEmail?: string;
  totalLibraryItems: number;
  games: HumbleGameEntry[];
}

export type OwnershipStatus =
  | "owned_exact"
  | "owned_likely"
  | "unowned"
  | "unknown";

export interface GameWithOwnership extends HumbleGameEntry {
  ownership: OwnershipStatus;
  matchedSteamAppId?: number;
  matchedSteamName?: string;
  matchScore?: number;
  steamUrl: string;
  humbleUrl: string;
}

export interface MonthGroupSection {
  groupKey: string;
  groupName: string;
  monthSortKey: number;
  games: GameWithOwnership[];
}

export interface SteamOwnedCatalog {
  ownedAppIds: Set<number>;
  ownedPackageIds: Set<number>;
  /** Map of appId -> app name for owned apps */
  ownedAppNames: Map<number, string>;
  /** Whether we have app names to perform title/fuzzy checks */
  hasAppNames: boolean;
}

export interface AppConfig {
  steamApiKey?: string;
  humbleExportPath?: string;
  steamLastUpdatedAt?: string;
}

export interface JobProgress {
  running: boolean;
  kind: "idle" | "humble_export" | "redeem";
  message: string;
  current: number;
  total: number;
  logs: string[];
}
