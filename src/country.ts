export type AhCountry = "NL" | "BE";

export const COUNTRY_ENV_VAR = "APPIE_COUNTRY";
export const LEGACY_COUNTRY_ENV_VAR = "AH_COUNTRY";

export interface AhCountryConfig {
  readonly country: AhCountry;
  readonly domain: string;
  readonly apiBase: string;
  readonly webBase: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly userAgent: string;
  readonly clientName: string;
  readonly clientVersion: string;
  readonly application: string;
  readonly locale: string;
  readonly timeZone: string;
}

const SHARED_CLIENT_CONFIG = {
  redirectUri: "appie://login-exit",
  userAgent: "Appie/9.47.3",
  clientName: "Appie",
  clientVersion: "9.47.3",
} as const;

export const COUNTRY_CONFIGS: Readonly<Record<AhCountry, AhCountryConfig>> = {
  NL: {
    ...SHARED_CLIENT_CONFIG,
    country: "NL",
    domain: "login.ah.nl",
    apiBase: "https://api.ah.nl",
    webBase: "https://www.ah.nl",
    clientId: "appie-android",
    application: "AHWEBSHOP",
    locale: "nl-NL",
    timeZone: "Europe/Amsterdam",
  },
  BE: {
    ...SHARED_CLIENT_CONFIG,
    country: "BE",
    domain: "login.ah.be",
    apiBase: "https://api.ah.be",
    webBase: "https://www.ah.be",
    clientId: "appie-be-android",
    application: "AHBEWEBSHOP",
    locale: "nl-BE",
    timeZone: "Europe/Brussels",
  },
} as const;

let activeCountryOverride: AhCountry | null = null;

/**
 * Parse and validate a country code ("NL" or "BE", case-insensitive).
 */
export function parseCountry(value: string): AhCountry {
  const normalized = value.trim().toUpperCase();
  if (normalized === "NL" || normalized === "BE") {
    return normalized;
  }
  throw new Error(
    `Unsupported Albert Heijn country "${value}". Supported countries are: NL, BE.`
  );
}

/**
 * Override the process-wide default country (e.g. from `--country be`).
 * Pass `null` to clear the override and fall back to environment variables / "NL".
 */
export function setActiveCountry(country: AhCountry | null): void {
  activeCountryOverride = country ? parseCountry(country) : null;
}

/**
 * Resolve the effective Albert Heijn country.
 *
 * Priority:
 * 1. Explicit `override` argument
 * 2. Process-wide CLI override set via `setActiveCountry()`
 * 3. `APPIE_COUNTRY` or `AH_COUNTRY` environment variable
 * 4. Default: `"NL"`
 */
export function resolveCountry(override?: string | null): AhCountry {
  if (override !== undefined && override !== null && override.trim() !== "") {
    return parseCountry(override);
  }
  if (activeCountryOverride) {
    return activeCountryOverride;
  }
  const envValue = process.env[COUNTRY_ENV_VAR] || process.env[LEGACY_COUNTRY_ENV_VAR];
  if (envValue && envValue.trim() !== "") {
    return parseCountry(envValue);
  }
  return "NL";
}

export function getActiveCountry(): AhCountry {
  return resolveCountry();
}

export function getCountryConfig(country?: AhCountry): AhCountryConfig {
  return COUNTRY_CONFIGS[country ? parseCountry(country) : getActiveCountry()];
}
