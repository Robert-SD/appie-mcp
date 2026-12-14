import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline/promises";
import { exec } from "node:child_process";
import * as https from "node:https";
import {
  AhCountry,
  COUNTRY_CONFIGS,
  getCountryConfig,
  resolveCountry,
} from "./country.js";
import { TokensData } from "./types.js";
import {
  AhAuthError,
  getTokensFilePath,
  loadTokens,
  saveTokens,
  assertTokensPathWritable,
  resolveRefreshToken,
  getTokenStore,
  setTokenStore,
  TOKENS_FILE_ENV_VAR,
  LEGACY_TOKENS_FILE_ENV_VAR,
  TokenStore,
  FileTokenStore,
  MemoryTokenStore,
  HttpTokenStore,
} from "./token-store.js";

export * from "./token-store.js";
export * from "./country.js";

/**
 * @deprecated Albert Heijn Netherlands constants, kept for backwards compatibility.
 * Country-specific values live in {@link COUNTRY_CONFIGS}; read those instead so
 * Belgium deployments cannot accidentally resolve Dutch defaults.
 */
export const AUTH_CONFIG = {
  domain: COUNTRY_CONFIGS.NL.domain,
  api_base: COUNTRY_CONFIGS.NL.apiBase,
  client_id: COUNTRY_CONFIGS.NL.clientId,
  redirect_uri: COUNTRY_CONFIGS.NL.redirectUri,
  user_agent: COUNTRY_CONFIGS.NL.userAgent,
  client_name: COUNTRY_CONFIGS.NL.clientName,
  client_version: COUNTRY_CONFIGS.NL.clientVersion,
  application: "NL",
  locale: COUNTRY_CONFIGS.NL.locale,
} as const;

export function buildAuthorizeUrl(country?: AhCountry): string {
  const cfg = getCountryConfig(country);
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: "code",
  });
  return `https://${cfg.domain}/secure/oauth/authorize?${params.toString()}`;
}

/**
 * Resilient fetch for AH API requests with mobile user agent.
 */
export async function authFetch(
  urlStr: string,
  options: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    country?: AhCountry;
  }
): Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<any> }> {
  if (options.signal?.aborted) {
    throw options.signal.reason || new Error("The operation was aborted");
  }

  const cfg = getCountryConfig(options.country);
  let lastErr: any = null;
  const mergedHeaders: Record<string, string> = {
    "User-Agent": cfg.userAgent,
    "X-ClientName": cfg.clientName,
    "X-ClientVersion": cfg.clientVersion,
    "X-Application": cfg.application,
    "X-Accept-Language": cfg.locale,
    "Deliver-Errors-In-Json": "true",
    ...(options.headers || {}),
  };

  // 1. Try global fetch with transient error retry
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(urlStr, {
        method: options.method,
        headers: mergedHeaders,
        body: options.body,
        signal: options.signal,
      });
    } catch (err: any) {
      lastErr = err;
      if (options.signal?.aborted) {
        throw options.signal.reason || err;
      }
      const isEbadf =
        err?.message?.includes("EBADF") ||
        err?.cause?.code === "EBADF" ||
        err?.cause?.message?.includes("EBADF");
      if (isEbadf) break;
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
  }

  if (options.signal?.aborted) {
    throw options.signal.reason || lastErr;
  }

  // 2. Try node:https with isolated agent
  try {
    return await new Promise((resolve, reject) => {
      const parsed = new URL(urlStr);
      const postData = options.body || "";
      const reqHeaders = {
        ...mergedHeaders,
        ...(postData ? { "Content-Length": String(Buffer.byteLength(postData)) } : {}),
      };

      const agent = new https.Agent({ keepAlive: false });
      const req = https.request(
        parsed,
        {
          method: options.method || "POST",
          headers: reqHeaders,
          agent,
          signal: options.signal,
        },
        (res) => {
          const chunks: Buffer[] = [];
          const onAbort = () => {
            res.destroy(options.signal?.reason || new Error("The operation was aborted"));
          };
          if (options.signal) {
            if (options.signal.aborted) {
              return reject(options.signal.reason || new Error("The operation was aborted"));
            }
            options.signal.addEventListener("abort", onAbort, { once: true });
          }

          res.on("data", (c) => chunks.push(c));
          res.on("error", (e) => {
            if (options.signal) {
              options.signal.removeEventListener("abort", onAbort);
            }
            reject(e);
          });
          res.on("end", () => {
            if (options.signal) {
              options.signal.removeEventListener("abort", onAbort);
            }
            const body = Buffer.concat(chunks).toString("utf-8");
            resolve({
              ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300,
              status: res.statusCode || 0,
              text: async () => body,
              json: async () => JSON.parse(body),
            });
          });
        }
      );
      req.on("error", (e) => reject(e));
      if (postData) req.write(postData);
      req.end();
    });
  } catch (httpsErr: any) {
    lastErr = httpsErr;
    if (options.signal?.aborted) {
      throw options.signal.reason || httpsErr;
    }
  }

  if (options.signal?.aborted) {
    throw options.signal.reason || lastErr;
  }

  // 3. Fallback to system curl
  try {
    const { execFile } = await import("node:child_process");
    return await new Promise((resolve, reject) => {
      const delimiter = "---HTTP_STATUS---";
      const args = [
        "-s",
        "-S",
        "-X",
        options.method || "POST",
        "-w",
        `${delimiter}%{http_code}`,
        urlStr,
      ];
      for (const [k, v] of Object.entries(mergedHeaders)) {
        args.push("-H", `${k}: ${v}`);
      }
      if (options.body) {
        args.push("-d", options.body);
      }
      execFile("curl", args, { signal: options.signal }, (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(`curl failed: ${err.message} (${stderr})`));
        }
        const idx = stdout.lastIndexOf(delimiter);
        const body = idx >= 0 ? stdout.slice(0, idx) : stdout;
        const statusStr = idx >= 0 ? stdout.slice(idx + delimiter.length).trim() : "0";
        const statusCode = parseInt(statusStr, 10) || 0;
        resolve({
          ok: statusCode >= 200 && statusCode < 300,
          status: statusCode,
          text: async () => body,
          json: async () => JSON.parse(body),
        });
      });
    });
  } catch (curlErr: any) {
    throw lastErr || curlErr;
  }
}

export async function exchangeCode(
  codeOrUrl: string,
  opts: { save?: boolean; country?: AhCountry } = {}
): Promise<TokensData> {
  const cfg = getCountryConfig(opts.country);
  let code = codeOrUrl.trim();
  if (code.startsWith("appie://") || code.includes("?")) {
    try {
      const parsed = new URL(code.replace(/^appie:\/\//, "https://dummy/"));
      const c = parsed.searchParams.get("code");
      if (c) code = c;
    } catch {
      // Fallback
    }
  }

  const tokenUrl = `${cfg.apiBase}/mobile-auth/v1/auth/token`;
  const payload = {
    clientId: cfg.clientId,
    code,
  };

  const resp = await authFetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    country: cfg.country,
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new AhAuthError(
      "TOKEN_EXCHANGE_FAILED",
      `Albert Heijn token exchange failed (${resp.status}): ${errText}`
    );
  }

  const tokens = (await resp.json()) as TokensData;
  tokens.saved_at = new Date().toISOString();
  tokens.is_anonymous = false;
  tokens.country = cfg.country;

  if (opts.save) {
    await saveTokens(tokens, cfg.country);
  }

  return tokens;
}

const inflightRefreshes = new Map<AhCountry, Promise<TokensData>>();

function assertTokenCountryMatches(
  tokens: TokensData | null | undefined,
  expectedCountry: AhCountry,
  action: "use" | "refresh"
): void {
  if (!tokens || (!tokens.access_token && !tokens.refresh_token)) {
    return;
  }
  const tokenCountry = tokens.country ? resolveCountry(tokens.country) : "NL";
  if (tokenCountry !== expectedCountry) {
    const tokenDesc = tokens.country ? `a ${tokenCountry}` : "an untagged (legacy NL)";
    throw new AhAuthError(
      "COUNTRY_MISMATCH",
      `Refusing to ${action} ${tokenDesc} token as ${expectedCountry}. Run ` +
        `'appie-mcp login${expectedCountry === "BE" ? " --country be" : ""}' to authenticate for ${expectedCountry}.`
    );
  }
}

export async function refreshTokens(
  existing?: TokensData,
  opts: { country?: AhCountry } = {}
): Promise<TokensData> {
  const store = getTokenStore();
  const requestedCountry = opts.country ? resolveCountry(opts.country) : undefined;
  const expectedCountry = existing ? requestedCountry : resolveCountry(opts.country);
  const initialTokens = existing || (await loadTokens(expectedCountry));
  const initialRefreshToken = initialTokens?.refresh_token;
  const initialSavedAt = initialTokens?.saved_at;
  const initialCountry = initialTokens?.country ? resolveCountry(initialTokens.country) : undefined;

  // A token file tagged with another country would refresh against one host while
  // saving into the other country's file, so refuse instead of guessing.
  if (expectedCountry) {
    assertTokenCountryMatches(initialTokens, expectedCountry, "refresh");
  }

  const cfg = getCountryConfig(expectedCountry ?? initialCountry);

  const doRefresh = async (ctx?: { waited?: boolean }): Promise<TokensData> => {
    const tokens = (await loadTokens(cfg.country)) || initialTokens || null;
    assertTokenCountryMatches(tokens, cfg.country, "refresh");
    const { token: rToken } = resolveRefreshToken(tokens);

    // Coalesce concurrent refreshes: if another process refreshed the token
    // while we waited for the lock, reuse the fresh token rather than hitting AH API twice.
    if (ctx?.waited) {
      const tokenChanged = Boolean(
        tokens &&
          ((initialRefreshToken && tokens.refresh_token !== initialRefreshToken) ||
            (initialSavedAt && tokens.saved_at !== initialSavedAt))
      );
      if (tokenChanged && tokens?.access_token) {
        return tokens;
      }
    }

    if (!rToken) {
      throw new AhAuthError(
        "MISSING_REFRESH_TOKEN",
        `No Albert Heijn refresh_token is available (nothing in ${getTokensFilePath(cfg.country)} and no ` +
          `${TOKENS_FILE_ENV_VAR}/${LEGACY_TOKENS_FILE_ENV_VAR} is set). Run 'appie-mcp login${cfg.country === "BE" ? " --country be" : ""}' to authenticate.`
      );
    }

    await assertTokensPathWritable(cfg.country);

    const tokenUrl = `${cfg.apiBase}/mobile-auth/v1/auth/token/refresh`;
    const payload = {
      clientId: cfg.clientId,
      refreshToken: rToken,
    };

    const resp = await authFetch(tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
      country: cfg.country,
    });

    if (!resp.ok) {
      const errText = await resp.text();
      throw new AhAuthError(
        "TOKEN_REFRESH_FAILED",
        `Albert Heijn token refresh failed (${resp.status}): ${errText}`
      );
    }

    const refreshed = (await resp.json()) as TokensData;
    refreshed.saved_at = new Date().toISOString();
    refreshed.is_anonymous = false;
    refreshed.country = cfg.country;

    // Preserve refresh token if the response omitted a rotated token
    if (!refreshed.refresh_token) {
      refreshed.refresh_token = rToken;
    }

    await saveTokens(refreshed, cfg.country);
    return refreshed;
  };

  if (store.withLock) {
    return await store.withLock(doRefresh, cfg.country);
  }

  const pending = inflightRefreshes.get(cfg.country);
  if (pending) {
    return await pending;
  }
  const started = doRefresh().finally(() => {
    inflightRefreshes.delete(cfg.country);
  });
  inflightRefreshes.set(cfg.country, started);
  return await started;
}

export async function getAnonymousToken(country?: AhCountry): Promise<TokensData> {
  const cfg = getCountryConfig(country);
  const tokenUrl = `${cfg.apiBase}/mobile-auth/v1/auth/token/anonymous`;
  const payload = { clientId: cfg.clientId };

  const resp = await authFetch(tokenUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    country: cfg.country,
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new AhAuthError(
      "ANONYMOUS_AUTH_FAILED",
      `Albert Heijn anonymous token request failed (${resp.status}): ${errText}`
    );
  }

  const tokens = (await resp.json()) as TokensData;
  tokens.saved_at = new Date().toISOString();
  tokens.is_anonymous = true;
  tokens.country = cfg.country;
  return tokens;
}

/**
 * Anonymous access tokens are minted per process (and per country), not per request:
 * AH returns a brand-new token on every mint, and re-minting per call threw away the
 * cache scope and added an extra round-trip to every upstream fetch.
 */
const anonymousTokenCache = new Map<AhCountry, { accessToken: string; expiresAt: number }>();

export function clearAnonymousTokenCache(country?: AhCountry): void {
  if (country) {
    anonymousTokenCache.delete(resolveCountry(country));
  } else {
    anonymousTokenCache.clear();
  }
}

async function getCachedAnonymousToken(country?: AhCountry): Promise<string> {
  const resolved = resolveCountry(country);
  const now = Date.now();
  const cached = anonymousTokenCache.get(resolved);
  if (cached && cached.expiresAt > now) {
    return cached.accessToken;
  }

  const anon = await getAnonymousToken(resolved);
  const lifetimeMs = Math.max(0, (anon.expires_in ?? 3600) * 1000);
  // Renew a minute early so a request never starts with a dying token.
  anonymousTokenCache.set(resolved, {
    accessToken: anon.access_token,
    expiresAt: now + Math.max(0, lifetimeMs - 60_000),
  });
  return anon.access_token;
}

export interface AccessContext {
  accessToken: string;
  /** Principal fingerprint source: the stored refresh or access token, or null when anonymous. */
  principal: string | null;
}

/**
 * Resolve the token to send plus the principal it belongs to, loading the token
 * store once so callers (cache scoping) do not pay a second disk read.
 */
export async function getAccessContext(country?: AhCountry): Promise<AccessContext> {
  const resolved = resolveCountry(country);
  const tokens = await loadTokens(resolved);
  assertTokenCountryMatches(tokens, resolved, "use");
  let accessToken = tokens?.access_token;
  let principal = tokens?.refresh_token || tokens?.access_token || null;
  const { token: refreshToken } = resolveRefreshToken(tokens);

  if (!accessToken && !refreshToken) {
    // If no user session is available, fallback to an anonymous token for search/browsing
    const anon = await getCachedAnonymousToken(resolved);
    return { accessToken: anon, principal: null };
  }

  let shouldRefresh = false;
  if (!accessToken) {
    shouldRefresh = true;
  } else if (tokens?.saved_at) {
    try {
      const savedAt = new Date(tokens.saved_at).getTime();
      const ageSec = (Date.now() - savedAt) / 1000;
      const expiresIn = tokens.expires_in || 7200; // AH default is 2 hours
      if (ageSec > expiresIn - 600) {
        shouldRefresh = true;
      }
    } catch {
      // Ignore
    }
  }

  if (shouldRefresh && refreshToken) {
    try {
      const fresh = await refreshTokens(tokens || undefined, { country: resolved });
      accessToken = fresh.access_token;
      // AH rotates refresh tokens on refresh; keep the principal in step with
      // the persisted tokens so the cache scope does not flip on the next call.
      principal = fresh.refresh_token || fresh.access_token || principal;
    } catch (err) {
      if (err instanceof AhAuthError && err.code === "COUNTRY_MISMATCH") {
        throw err;
      }
      // If refresh failed and we have an existing token, attempt using it or fallback to anon
      if (!accessToken) {
        const anon = await getCachedAnonymousToken(resolved);
        return { accessToken: anon, principal: null };
      }
    }
  }

  if (!accessToken) {
    const anon = await getCachedAnonymousToken(resolved);
    return { accessToken: anon, principal: null };
  }
  return { accessToken, principal };
}

export async function getValidAccessToken(country?: AhCountry): Promise<string> {
  return (await getAccessContext(country)).accessToken;
}

let stealthConfigured = false;

export async function loginWithBrowser(
  url: string,
  country?: AhCountry
): Promise<{ redirectUrl: string; close: () => Promise<void> } | null> {
  let chromium: any;
  try {
    const pwe = await import("playwright-extra");
    const stealthMod = await import("puppeteer-extra-plugin-stealth");
    const stealth = (stealthMod as any).default || stealthMod;
    chromium = pwe.chromium;
    if (!stealthConfigured) {
      chromium.use(stealth());
      stealthConfigured = true;
    }
  } catch {
    try {
      const pw = await import("playwright");
      chromium = pw.chromium;
    } catch {
      return null;
    }
  }

  const resolvedCountry = resolveCountry(country);
  const profileName = resolvedCountry === "BE" ? "browser_profile_be" : "browser_profile";
  const profileDir = path.join(os.homedir(), ".config", "appie-mcp", profileName);
  try {
    fs.mkdirSync(profileDir, { recursive: true });
  } catch {
    // Ignore
  }

  const isHeadless = process.env.APPIE_HEADLESS === "true" || process.env.CI === "true";

  const launchOptions = {
    headless: isHeadless,
    ignoreDefaultArgs: ["--enable-automation"],
    args: [
      "--disable-blink-features=AutomationControlled",
      "--disable-infobars",
      "--no-sandbox",
    ],
    viewport: { width: 1280, height: 800 },
  };

  let context: any = null;
  try {
    try {
      context = await chromium.launchPersistentContext(profileDir, {
        channel: "chrome",
        ...launchOptions,
      });
    } catch {
      context = await chromium.launchPersistentContext(profileDir, launchOptions);
    }

    const page = context.pages()[0] || (await context.newPage());

    console.log("\n🌐 Opening Albert Heijn login in Chrome...");
    console.log("👉 Please sign in to your Albert Heijn account in the browser window.");
    console.log("   (Your redirect callback will be captured automatically — no copy/paste needed!)\n");

    return await new Promise<{ redirectUrl: string; close: () => Promise<void> } | null>((resolve) => {
      let resolved = false;

      const closeHandler = async () => {
        try {
          await context?.close();
        } catch {
          // Ignore
        }
      };

      const handleUrl = (targetUrl: string) => {
        if (!resolved && targetUrl.startsWith("appie://login-exit")) {
          resolved = true;
          console.log("⚡ Captured Albert Heijn OAuth redirect callback automatically!");
          resolve({ redirectUrl: targetUrl, close: closeHandler });
        }
      };

      page.on("request", (req: any) => handleUrl(req.url()));
      page.on("requestfailed", (req: any) => handleUrl(req.url()));
      page.on("framenavigated", (frame: any) => {
        if (frame === page.mainFrame()) {
          handleUrl(frame.url());
        }
      });

      page.on("close", () => {
        if (!resolved) {
          resolved = true;
          resolve(null);
        }
      });

      page.goto(url).catch(() => {});
    });
  } catch (err) {
    console.warn(`Browser automation failed to launch: ${(err as Error).message}`);
    if (context) {
      try {
        await context.close();
      } catch {
        // Ignore
      }
    }
    return null;
  }
}

function openInSystemBrowser(url: string) {
  const platform = process.platform;
  if (platform === "darwin") {
    exec(`open "${url}"`);
  } else if (platform === "win32") {
    exec(`start "" "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
}

export async function loginCli(
  opts: { manual?: boolean; save?: boolean; country?: AhCountry } = {}
): Promise<void> {
  const cfg = getCountryConfig(opts.country);
  const authUrl = buildAuthorizeUrl(cfg.country);

  console.log("=".repeat(60));
  console.log(`🔐 ALBERT HEIJN (APPIE) MCP LOGIN [${cfg.country}]`);
  console.log("=".repeat(60));

  let capturedUrl: string | null = null;
  let browserHandle: { redirectUrl: string; close: () => Promise<void> } | null = null;

  if (!opts.manual) {
    try {
      browserHandle = await loginWithBrowser(authUrl, cfg.country);
      if (browserHandle) {
        capturedUrl = browserHandle.redirectUrl;
      }
    } catch {
      // Fallback to manual
    }
  }

  let codeToExchange = "";

  if (capturedUrl) {
    codeToExchange = capturedUrl;
  } else {
    console.log("\n1. Open this URL in your browser to sign in to Albert Heijn:\n");
    console.log(`   ${authUrl}\n`);
    openInSystemBrowser(authUrl);

    console.log("2. After signing in, your browser will try to open 'appie://login-exit?code=...'.");
    console.log("   Copy the entire URL or the 'code' parameter from the address bar.\n");

    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });

    const answer = await rl.question("Paste the redirect URL or code here: ");
    rl.close();
    codeToExchange = answer.trim();
  }

  if (!codeToExchange) {
    console.error("❌ No code provided. Login aborted.");
    if (browserHandle) await browserHandle.close();
    process.exit(1);
  }

  console.log("\nExchanging authorization code with Albert Heijn...");
  try {
    const tokens = await exchangeCode(codeToExchange, {
      save: true,
      country: cfg.country,
    });
    console.log(`✅ Successfully authenticated with Albert Heijn (${cfg.country})!`);
    console.log(`📁 Tokens saved to: ${getTokensFilePath(cfg.country)}`);
    console.log(`🔑 Refresh Token: ${tokens.refresh_token ? "Active" : "None"}`);
  } catch (err: any) {
    console.error(`❌ Authentication failed: ${err.message}`);
    process.exit(1);
  } finally {
    if (browserHandle) {
      await browserHandle.close();
    }
  }
}
