import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { AhCountry, resolveCountry } from "./country.js";
import { TokensData } from "./types.js";

/**
 * Raised when the stored Albert Heijn session cannot be used, renewed, or persisted.
 */
export class AhAuthError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "AhAuthError";
    this.code = code;
  }
}

export function getProjectDir(): string {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.resolve(here, "..");
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return candidate;
    }
  } catch {
    // Ignore
  }
  return process.cwd();
}

/**
 * Primary env var naming the tokens file.
 */
export const TOKENS_FILE_ENV_VAR = "APPIE_TOKENS_FILE";
export const LEGACY_TOKENS_FILE_ENV_VAR = "AH_TOKENS_FILE";

let warnedEnvOverridePath: string | null = null;
let lastEnvOverridePath: string | null = null;
const seenEnvOverrideCountries = new Set<AhCountry>();

/**
 * Resolve the path for tokens.json following the XDG Base Directory standard.
 *
 * For Belgium (`BE`), a separate `tokens-be.json` filename is used by default
 * so Dutch and Belgian sessions can coexist without overwriting each other.
 *
 * Priority:
 * 1. Explicit APPIE_TOKENS_FILE or AH_TOKENS_FILE environment variable override
 * 2. Mounted container data volume (/data/<filename>) if present
 * 3. User config directory (~/.config/appie-mcp/<filename>) if existing
 * 4. Project root <filename> if existing (for backward compatibility)
 * 5. Current working directory <filename> if existing
 * 6. Default for new sessions: ~/.config/appie-mcp/<filename> (keeps project working tree clean)
 */
export function getTokensFilePath(country?: AhCountry): string {
  const envPath = process.env.APPIE_TOKENS_FILE || process.env.AH_TOKENS_FILE;
  if (envPath) {
    const resolvedPath = path.resolve(envPath.replace(/^~/, os.homedir()));
    if (lastEnvOverridePath !== resolvedPath) {
      lastEnvOverridePath = resolvedPath;
      seenEnvOverrideCountries.clear();
    }
    seenEnvOverrideCountries.add(resolveCountry(country));
    if (warnedEnvOverridePath !== resolvedPath && seenEnvOverrideCountries.size > 1) {
      warnedEnvOverridePath = resolvedPath;
      console.error(
        `[appie-mcp] WARNING: ${TOKENS_FILE_ENV_VAR}/${LEGACY_TOKENS_FILE_ENV_VAR} (${resolvedPath}) overrides ` +
          `the country-scoped token paths and was accessed for multiple countries ` +
          `(${[...seenEnvOverrideCountries].join(", ")}). Unset it to keep NL and BE sessions separate.`
      );
    }
    return resolvedPath;
  }

  const resolvedCountry = resolveCountry(country);
  const fileName = resolvedCountry === "BE" ? "tokens-be.json" : "tokens.json";

  // 1. Container data directory if present
  const containerData = `/data/${fileName}`;
  if (fs.existsSync(containerData)) return containerData;

  // 2. Global user config (~/.config/appie-mcp/<fileName>) if it exists
  const globalConfig = path.join(os.homedir(), ".config", "appie-mcp", fileName);
  if (fs.existsSync(globalConfig)) return globalConfig;

  // 3. Project root <fileName> if it exists (for backward compatibility)
  const projectFile = path.join(getProjectDir(), fileName);
  if (fs.existsSync(projectFile)) return projectFile;

  // 4. Working directory <fileName> if it exists
  const cwdFile = path.resolve(process.cwd(), fileName);
  if (fs.existsSync(cwdFile)) return cwdFile;

  // Default: XDG standard ~/.config/appie-mcp/<fileName>
  return globalConfig;
}

/**
 * Pluggable store interface for persisting and loading tokens.
 * By default, `FileTokenStore` is used (supporting local files & volume mounts).
 * Applications can supply a custom store (e.g. `MemoryTokenStore`, `HttpTokenStore`,
 * Vault, AWS Secrets Manager, or Redis) via `setTokenStore()`.
 */
export interface TokenStore {
  load(country?: AhCountry): TokensData | null | Promise<TokensData | null>;
  save(tokens: TokensData, country?: AhCountry): void | Promise<void>;
  assertWritable?(country?: AhCountry): void | Promise<void>;
  withLock?<T>(fn: (ctx: { waited: boolean }) => Promise<T>, country?: AhCountry): Promise<T>;
}

export class FileTokenStore implements TokenStore {
  constructor(private getFilePath: (country?: AhCountry) => string = getTokensFilePath) {}

  load(country?: AhCountry): TokensData | null {
    const filePath = this.getFilePath(country);
    if (fs.existsSync(filePath)) {
      try {
        const content = fs.readFileSync(filePath, "utf-8");
        return JSON.parse(content);
      } catch (error: any) {
        console.error(
          `[appie-mcp] WARNING: tokens file exists at ${filePath} but could not be read/parsed ` +
            `(${error?.message || error}). Ignoring corrupted tokens file.`
        );
        return null;
      }
    }
    return null;
  }

  assertWritable(country?: AhCountry): void {
    const filePath = this.getFilePath(country);
    const defaultContainerPath =
      resolveCountry(country) === "BE" ? "/data/tokens-be.json" : "/data/tokens.json";
    try {
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(
        fs.existsSync(filePath) ? filePath : dir,
        fs.constants.W_OK
      );
    } catch (error: any) {
      const reason = error?.message || error?.code || String(error);
      throw new AhAuthError(
        "TOKENS_NOT_PERSISTED",
        `Could not verify that the Albert Heijn tokens can be persisted to ${filePath} before refresh (${reason}). ` +
          `Refreshing now would consume the live token without saving the replacement. Fix the cause above and set ` +
          `${TOKENS_FILE_ENV_VAR} to a writable file on persistent storage (for a container: mount a volume and use ` +
          `${TOKENS_FILE_ENV_VAR}=${defaultContainerPath}).`
      );
    }
  }

  save(tokens: TokensData, country?: AhCountry): void {
    const effectiveCountry = country ?? tokens.country;
    const filePath = this.getFilePath(effectiveCountry);
    const defaultContainerPath =
      resolveCountry(effectiveCountry) === "BE" ? "/data/tokens-be.json" : "/data/tokens.json";
    const dir = path.dirname(filePath);
    const tempPath = path.join(
      dir,
      `.tokens.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`
    );

    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(tempPath, JSON.stringify(tokens, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
      fs.renameSync(tempPath, filePath);
    } catch (error: any) {
      try {
        if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
      } catch {
        // Ignore temp file cleanup error
      }
      const reason = error?.message || error?.code || String(error);
      throw new AhAuthError(
        "TOKENS_NOT_PERSISTED",
        `Could not persist the Albert Heijn tokens to ${filePath} (${reason}). The rotated token was not persisted ` +
          `and is unavailable to subsequent refresh attempts. Fix the cause above and set ${TOKENS_FILE_ENV_VAR} ` +
          `to a writable file on persistent storage (for a container: mount a volume and use ${TOKENS_FILE_ENV_VAR}=${defaultContainerPath}).`
      );
    }

    try {
      fs.chmodSync(filePath, 0o600);
    } catch (error: any) {
      console.error(
        `[appie-mcp] WARNING: tokens were written to ${filePath} but chmod 600 failed ` +
          `(${error?.code || error?.message || error}). The refresh token may be readable by other ` +
          `accounts on this host; restrict the file's permissions or point ${TOKENS_FILE_ENV_VAR} at ` +
          `a private path.`
      );
    }
  }

  getLockFilePath(country?: AhCountry): string {
    const filePath = this.getFilePath(country);
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    return path.join(dir, `.${base}.lock`);
  }

  /**
   * Acquire an advisory lock on the token file to prevent concurrent processes
   * from simultaneously refreshing and colliding.
   */
  async acquireLock(
    timeoutMs = 15000,
    staleMs = 10000,
    country?: AhCountry
  ): Promise<{ release: () => void; waited: boolean }> {
    const lockPath = this.getLockFilePath(country);
    const dir = path.dirname(lockPath);
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      // Ignore directory creation failure
    }

    const start = Date.now();
    let waited = false;
    const owner = crypto.randomUUID();
    const host = os.hostname();

    while (true) {
      try {
        const fd = fs.openSync(
          lockPath,
          fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY,
          0o600
        );
        try {
          fs.writeFileSync(
            fd,
            JSON.stringify({ pid: process.pid, host, owner, createdAt: Date.now() }),
            "utf-8"
          );
        } finally {
          fs.closeSync(fd);
        }

        return {
          release: () => {
            try {
              if (fs.existsSync(lockPath)) {
                const cur = JSON.parse(fs.readFileSync(lockPath, "utf-8"));
                if (cur?.owner === owner) {
                  fs.unlinkSync(lockPath);
                }
              }
            } catch {
              // Ignore lockfile removal failure
            }
          },
          waited,
        };
      } catch (err: any) {
        if (err?.code !== "EEXIST") {
          // If filesystem does not support atomic O_EXCL or directory is read-only,
          // warn and proceed without locking rather than crashing.
          console.warn(
            `[appie-mcp] WARNING: Could not acquire file lock at ${lockPath}: ${err.message}`
          );
          return { release: () => {}, waited: false };
        }
        waited = true;

        // Lock file exists: check if it's stale (orphaned by a dead process)
        try {
          const content = fs.readFileSync(lockPath, "utf-8");
          const info = JSON.parse(content);
          const age = Date.now() - (info.createdAt || 0);

          const sameHost = !info.host || info.host === host;
          let isDead = false;
          if (sameHost && typeof info.pid === "number" && process.platform !== "win32") {
            try {
              process.kill(info.pid, 0);
            } catch (killErr: any) {
              if (killErr?.code === "ESRCH") {
                isDead = true;
              }
            }
          }

          if (isDead || (!sameHost && age > staleMs) || age > staleMs * 2) {
            try {
              fs.unlinkSync(lockPath);
              continue; // Retry lock acquisition immediately
            } catch {
              // Ignore race on unlink
            }
          }
        } catch {
          try {
            const stat = fs.statSync(lockPath);
            if (Date.now() - stat.mtimeMs > 5000) {
              fs.unlinkSync(lockPath);
              continue;
            }
          } catch {
            // Ignore
          }
        }

        if (Date.now() - start > timeoutMs) {
          throw new AhAuthError(
            "LOCK_TIMEOUT",
            `Timed out waiting for Albert Heijn token file lock at ${lockPath}. ` +
              `Another process may be refreshing the token or died unexpectedly.`
          );
        }

        // Wait with jitter between 40ms and 80ms before retrying
        await new Promise((r) => setTimeout(r, 40 + Math.random() * 40));
      }
    }
  }

  async withLock<T>(fn: (ctx: { waited: boolean }) => Promise<T>, country?: AhCountry): Promise<T> {
    const { release, waited } = await this.acquireLock(15000, 10000, country);
    try {
      return await fn({ waited });
    } finally {
      release();
    }
  }
}

export class MemoryTokenStore implements TokenStore {
  private readonly tokensByCountry = new Map<AhCountry, TokensData>();
  private readonly locksByCountry = new Map<
    AhCountry,
    { promise: Promise<void>; pending: number }
  >();

  constructor(initialTokens?: TokensData | null) {
    if (initialTokens) {
      this.tokensByCountry.set(resolveCountry(initialTokens.country), initialTokens);
    }
  }
  load(country?: AhCountry): TokensData | null {
    return this.tokensByCountry.get(resolveCountry(country)) ?? null;
  }
  save(tokens: TokensData, country?: AhCountry): void {
    this.tokensByCountry.set(resolveCountry(country ?? tokens.country), tokens);
  }
  assertWritable(): void {}

  async withLock<T>(
    fn: (ctx: { waited: boolean }) => Promise<T>,
    country?: AhCountry
  ): Promise<T> {
    const resolved = resolveCountry(country);
    let state = this.locksByCountry.get(resolved);
    if (!state) {
      state = { promise: Promise.resolve(), pending: 0 };
      this.locksByCountry.set(resolved, state);
    }
    const waited = state.pending > 0;
    state.pending++;
    let release: () => void;
    const nextLock = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prevLock = state.promise;
    state.promise = nextLock;
    await prevLock;
    try {
      return await fn({ waited });
    } finally {
      state.pending--;
      release!();
    }
  }
}

export class HttpTokenStore implements TokenStore {
  private warnedStaticCountryUrl = false;
  private readonly seenCountries = new Set<AhCountry>();

  constructor(
    private url: string | ((country: AhCountry) => string),
    private authHeader?: string
  ) {}

  private resolveTarget(country?: AhCountry): { url: string; country: AhCountry } {
    const resolved = resolveCountry(country);
    if (typeof this.url === "function") {
      return { url: this.url(resolved), country: resolved };
    }
    if (this.url.includes("{country}")) {
      return {
        url: this.url.replaceAll("{country}", resolved.toLowerCase()),
        country: resolved,
      };
    }
    this.seenCountries.add(resolved);
    if (!this.warnedStaticCountryUrl && this.seenCountries.size > 1) {
      this.warnedStaticCountryUrl = true;
      console.error(
        `[appie-mcp] WARNING: HttpTokenStore is configured with a static URL (${this.url}) ` +
          `and accessed for multiple countries (${[...this.seenCountries].join(", ")}). ` +
          `Include "{country}" in the URL to isolate NL and BE sessions.`
      );
    }
    return { url: this.url, country: resolved };
  }

  async load(country?: AhCountry): Promise<TokensData | null> {
    const target = this.resolveTarget(country);
    try {
      const res = await fetch(target.url, {
        headers: {
          "X-Appie-Country": target.country,
          ...(this.authHeader ? { Authorization: this.authHeader } : {}),
        },
      });
      if (!res.ok) return null;
      return (await res.json()) as TokensData;
    } catch (error: any) {
      console.error(
        `[appie-mcp] WARNING: failed to load tokens from ${target.url}: ${error.message}`
      );
      return null;
    }
  }

  async assertWritable(): Promise<void> {}

  async save(tokens: TokensData, country?: AhCountry): Promise<void> {
    const target = this.resolveTarget(country ?? tokens.country);
    try {
      const res = await fetch(target.url, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Appie-Country": target.country,
          ...(this.authHeader ? { Authorization: this.authHeader } : {}),
        },
        body: JSON.stringify(tokens),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch (error: any) {
      throw new AhAuthError(
        "TOKENS_NOT_PERSISTED",
        `Could not persist the Albert Heijn tokens to ${target.url} (${error.message}).`
      );
    }
  }
}

let activeTokenStore: TokenStore | null = null;

export function getTokenStore(): TokenStore {
  if (!activeTokenStore) {
    if (process.env.APPIE_TOKEN_STORE_URL || process.env.AH_TOKEN_STORE_URL) {
      activeTokenStore = new HttpTokenStore(
        (process.env.APPIE_TOKEN_STORE_URL || process.env.AH_TOKEN_STORE_URL)!,
        process.env.APPIE_TOKEN_STORE_AUTH || process.env.AH_TOKEN_STORE_AUTH
      );
    } else {
      activeTokenStore = new FileTokenStore();
    }
  }
  return activeTokenStore;
}

export function setTokenStore(store: TokenStore | null): void {
  activeTokenStore = store;
}

export function loadTokens(country?: AhCountry): TokensData | null | Promise<TokensData | null> {
  return getTokenStore().load(country);
}

export function assertTokensPathWritable(country?: AhCountry): void | Promise<void> {
  const store = getTokenStore();
  if (store.assertWritable) {
    return store.assertWritable(country);
  }
}

export function saveTokens(tokens: TokensData, country?: AhCountry): void | Promise<void> {
  return getTokenStore().save(tokens, country ?? tokens.country);
}

/**
 * Refresh-token precedence: a refresh token stored on disk or in the active store
 * always wins over environment variables. The env var is a bootstrap value only.
 */
export function resolveRefreshToken(tokens: TokensData | null): {
  token: string | null;
  source: "file" | "env" | null;
} {
  const stored = tokens?.refresh_token?.trim();
  if (stored) return { token: stored, source: "file" };

  const fromEnv = (process.env.APPIE_REFRESH_TOKEN || process.env.AH_REFRESH_TOKEN)?.trim();
  if (fromEnv) return { token: fromEnv, source: "env" };

  return { token: null, source: null };
}
