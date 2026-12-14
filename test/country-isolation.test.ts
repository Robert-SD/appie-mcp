import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AhAuthError,
  HttpTokenStore,
  MemoryTokenStore,
  clearAnonymousTokenCache,
  exchangeCode,
  getTokensFilePath,
  getValidAccessToken,
  loadTokens,
  refreshTokens,
  resolveCountry,
  setActiveCountry,
  setTokenStore,
} from "../src/auth.js";
import { showStatus, splitGlobalFlags } from "../src/cli.js";
import { AhClient } from "../src/client.js";
import type { AhCountry } from "../src/country.js";
import type { TokenStore } from "../src/token-store.js";
import type { TokensData } from "../src/types.js";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));

/** The CLI entrypoint skips main() when this is set; children must not inherit it. */
function cliEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env, NO_COLOR: "1" };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** Store without withLock, so the in-process single-flight map is exercised. */
class PlainStore implements TokenStore {
  private readonly byCountry = new Map<AhCountry, TokensData>();
  load(country?: AhCountry): TokensData | null {
    return this.byCountry.get(resolveCountry(country)) ?? null;
  }
  save(tokens: TokensData, country?: AhCountry): void {
    this.byCountry.set(resolveCountry(country ?? tokens.country), tokens);
  }
  assertWritable(): void {}
}

function seedSessions(home: string): { nlFile: string; beFile: string } {
  const dir = path.join(home, ".config", "appie-mcp");
  fs.mkdirSync(dir, { recursive: true });
  const nlFile = path.join(dir, "tokens.json");
  const beFile = path.join(dir, "tokens-be.json");
  fs.writeFileSync(
    nlFile,
    JSON.stringify({ access_token: "NL-SESSION-TOKEN", refresh_token: "NL-REFRESH", country: "NL" })
  );
  fs.writeFileSync(
    beFile,
    JSON.stringify({ access_token: "BE-SESSION-TOKEN", refresh_token: "BE-REFRESH", country: "BE" })
  );
  return { nlFile, beFile };
}

function stubFetch(
  handler?: (url: string, init: any) => void | Promise<void>
): Array<{ url: string; headers: Record<string, string>; body: any }> {
  const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(init.body) : undefined;
    seen.push({ url, headers, body });
    if (handler) await handler(url, init);
    if (url.includes("/auth/token/anonymous")) {
      return new Response(JSON.stringify({ access_token: "anon", expires_in: 3600 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/auth/token")) {
      return new Response(
        JSON.stringify({
          access_token: `FRESH-${body?.refreshToken ?? "code"}`,
          refresh_token: body?.refreshToken ?? "code-refresh",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }
    return new Response(JSON.stringify({ page: { totalElements: 0 }, products: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;
  return seen;
}

describe("country-scoped credentials and CLI flags", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "appie-country-"));
    process.env.HOME = home;
    delete process.env.APPIE_COUNTRY;
    delete process.env.AH_COUNTRY;
    delete process.env.APPIE_TOKENS_FILE;
    delete process.env.AH_TOKENS_FILE;
    delete process.env.APPIE_REFRESH_TOKEN;
    delete process.env.AH_REFRESH_TOKEN;
    delete process.env.APPIE_TOKEN_STORE_URL;
    setActiveCountry(null);
    setTokenStore(null);
    clearAnonymousTokenCache();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    setActiveCountry(null);
    setTokenStore(null);
    clearAnonymousTokenCache();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("a BE client never sends the NL session token to api.ah.be", async () => {
    seedSessions(home);
    const seen = stubFetch();
    setTokenStore(null); // FileTokenStore, country-aware

    const beClient = new AhClient(undefined, undefined, "BE");
    await beClient.searchProducts({ query: "melk", size: 1 });

    assert.equal(seen.length, 1);
    assert.ok(seen[0].url.startsWith("https://api.ah.be/"), seen[0].url);
    assert.equal(seen[0].headers["Authorization"], "Bearer BE-SESSION-TOKEN");
    const nl = (await loadTokens("NL")) as TokensData | null;
    assert.equal(nl?.access_token, "NL-SESSION-TOKEN");
  });

  it("BE login persists to tokens-be.json and leaves the NL session untouched", async () => {
    const { nlFile, beFile } = seedSessions(home);
    stubFetch();
    setTokenStore(null);

    await exchangeCode("appie://login-exit?code=be-code", { save: true, country: "BE" });

    assert.equal(JSON.parse(fs.readFileSync(beFile, "utf-8")).country, "BE");
    assert.equal(JSON.parse(fs.readFileSync(beFile, "utf-8")).access_token, "FRESH-code");
    const nl = JSON.parse(fs.readFileSync(nlFile, "utf-8"));
    assert.equal(nl.country, "NL", "the Dutch session must not be overwritten");
    assert.equal(nl.access_token, "NL-SESSION-TOKEN");
  });

  it("refuses to refresh a token that belongs to the other country", async () => {
    setTokenStore(null);
    stubFetch();

    await assert.rejects(
      () =>
        refreshTokens(
          { access_token: "NL-TOKEN", refresh_token: "NL-REFRESH", country: "NL" },
          { country: "BE" }
        ),
      /Refusing to refresh a NL token as BE/,
      "a token tagged NL must not be refreshed against the Belgian host"
    );
  });

  it("concurrent NL and BE refreshes stay separate even without a lock", async () => {
    setTokenStore(new PlainStore());
    const seen = stubFetch(async (url: string) => {
      await new Promise((r) => setTimeout(r, 80));
    });

    const [nlOut, beOut] = await Promise.all([
      refreshTokens(
        { access_token: "NL-OLD", refresh_token: "NL-REFRESH", country: "NL" },
        { country: "NL" }
      ),
      refreshTokens(
        { access_token: "BE-OLD", refresh_token: "BE-REFRESH", country: "BE" }
      ) as Promise<TokensData>,
    ]);

    assert.equal(seen.length, 2, "each country must issue its own refresh request");
    assert.equal(nlOut.access_token, "FRESH-NL-REFRESH");
    assert.equal(nlOut.country, "NL");
    assert.equal(beOut.access_token, "FRESH-BE-REFRESH");
    assert.equal(beOut.country, "BE");
  });

  it("splitGlobalFlags accepts the country flag in any position", () => {
    assert.deepEqual(splitGlobalFlags(["--country", "be", "status"]), {
      countryFlag: "be",
      rest: ["status"],
    });
    assert.deepEqual(splitGlobalFlags(["status", "--country=BE"]), {
      countryFlag: "BE",
      rest: ["status"],
    });
    assert.deepEqual(splitGlobalFlags(["http", "--port", "9119"]), {
      countryFlag: undefined,
      rest: ["http", "--port", "9119"],
    });
    assert.throws(() => splitGlobalFlags(["status", "--country"]), /requires a value/);
    assert.throws(() => splitGlobalFlags(["--country", "   ", "status"]), /requires a value/);
    assert.throws(() => splitGlobalFlags(["--country", "--verbose", "status"]), /requires a value/);
  });

  it("getValidAccessToken refuses to send an unexpired or expired NL token as BE", async () => {
    const { nlFile } = seedSessions(home);
    process.env.APPIE_TOKENS_FILE = nlFile;
    const seen = stubFetch();
    setTokenStore(null);

    // Unexpired NL token in shared file
    fs.writeFileSync(
      nlFile,
      JSON.stringify({
        access_token: "NL-LIVE-TOKEN",
        refresh_token: "NL-REFRESH",
        expires_in: 7200,
        saved_at: new Date().toISOString(),
        country: "NL",
      })
    );
    await assert.rejects(
      () => getValidAccessToken("BE"),
      (err: any) => err instanceof AhAuthError && err.code === "COUNTRY_MISMATCH"
    );

    // Expired NL token in shared file: COUNTRY_MISMATCH must not be swallowed
    fs.writeFileSync(
      nlFile,
      JSON.stringify({
        access_token: "NL-EXPIRED-TOKEN",
        refresh_token: "NL-REFRESH",
        expires_in: 60,
        saved_at: new Date(Date.now() - 3600_000).toISOString(),
        country: "NL",
      })
    );
    await assert.rejects(
      () => getValidAccessToken("BE"),
      (err: any) => err instanceof AhAuthError && err.code === "COUNTRY_MISMATCH"
    );
    assert.equal(seen.length, 0, "no upstream request should be sent with a mismatched token");
  });

  it("refreshTokens rejects a mismatched token reloaded inside the lock", async () => {
    let calls = 0;
    const store: TokenStore = {
      load: () => {
        calls++;
        // First load (before lock): matching BE token; second load (inside lock): foreign NL token
        if (calls === 1) {
          return {
            access_token: "BE-OLD",
            refresh_token: "BE-REFRESH",
            saved_at: "2026-01-01T00:00:00.000Z",
            country: "BE",
          };
        }
        return {
          access_token: "NL-NEW",
          refresh_token: "NL-REFRESH",
          saved_at: "2026-01-01T01:00:00.000Z",
          country: "NL",
        };
      },
      save: () => {},
      withLock: async (fn) => fn({ waited: true }),
    };
    setTokenStore(store);
    const seen = stubFetch();

    await assert.rejects(
      () => refreshTokens(undefined, { country: "BE" }),
      (err: any) => err instanceof AhAuthError && err.code === "COUNTRY_MISMATCH"
    );
    assert.equal(seen.length, 0);
  });

  it("MemoryTokenStore locks independently per country", async () => {
    const store = new MemoryTokenStore();
    const events: string[] = [];
    let releaseNl!: () => void;
    const nlGate = new Promise<void>((resolve) => {
      releaseNl = resolve;
    });

    const nlTask = store.withLock(async ({ waited }) => {
      events.push(`nl:start:${waited}`);
      await nlGate;
      events.push("nl:end");
    }, "NL");

    // Wait a tick so NL holds its lock
    await new Promise((r) => setTimeout(r, 10));

    const beTask = store.withLock(async ({ waited }) => {
      events.push(`be:start:${waited}`);
      // Release NL only after BE actually entered its critical section
      releaseNl();
      events.push("be:end");
    }, "BE");

    await Promise.all([nlTask, beTask]);
    assert.deepEqual(events, ["nl:start:false", "be:start:false", "be:end", "nl:end"]);
  });

  it("HttpTokenStore scopes URLs via {country} template and sends X-Appie-Country", async () => {
    const seen = stubFetch();
    const store = new HttpTokenStore("https://tokens.example/{country}", "Bearer secret");

    await store.save({ access_token: "be-tok", country: "BE" }, "BE");
    await store.load("NL");

    assert.equal(seen.length, 2);
    assert.equal(seen[0].url, "https://tokens.example/be");
    assert.equal(seen[0].headers["X-Appie-Country"], "BE");
    assert.equal(seen[0].headers["Authorization"], "Bearer secret");
    assert.equal(seen[1].url, "https://tokens.example/nl");
    assert.equal(seen[1].headers["X-Appie-Country"], "NL");
  });

  it("`appie-mcp --country be status` actually runs status instead of exiting silently", async () => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "--country", "be", "status"],
      { cwd: REPO_ROOT, env: cliEnv() }
    );
    let out = "";
    let err = "";
    const seenBe = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 20000);
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        if (out.includes("[BE]")) {
          clearTimeout(timer);
          child.kill("SIGKILL");
          resolve(true);
        }
      });
      child.stderr.on("data", (chunk) => {
        err += String(chunk);
      });
      child.on("error", () => {
        clearTimeout(timer);
        resolve(false);
      });
      child.on("exit", () => {
        clearTimeout(timer);
        resolve(out.includes("[BE]"));
      });
    });

    assert.ok(seenBe, `status never reported BE. stdout=${out} stderr=${err}`);
  });

  it("a trailing --country with no value fails instead of silently using NL", async () => {
    const result = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "status", "--country"], {
        cwd: REPO_ROOT,
        env: cliEnv(),
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("exit", (code) => resolve({ code, stderr }));
    });

    assert.equal(result.code, 1);
    assert.match(result.stderr, /--country requires a value/);
  });

  it("refreshTokens() without opts.country enforces the active country against mismatched tokens", async () => {
    const { nlFile } = seedSessions(home);
    process.env.APPIE_TOKENS_FILE = nlFile;
    setActiveCountry("BE");
    setTokenStore(null);
    const seen = stubFetch();

    await assert.rejects(
      () => refreshTokens(),
      (err: any) => err instanceof AhAuthError && err.code === "COUNTRY_MISMATCH"
    );
    assert.equal(seen.length, 0, "no refresh request should be sent for a foreign-country token");
  });

  it("refuses untagged (legacy NL) tokens in a shared file when running as BE, while allowing NL", async () => {
    const legacyFile = path.join(home, "legacy-tokens.json");
    fs.writeFileSync(
      legacyFile,
      JSON.stringify({
        access_token: "LEGACY-NL-ACCESS",
        refresh_token: "LEGACY-NL-REFRESH",
        expires_in: 7200,
        saved_at: new Date().toISOString(),
      })
    );
    process.env.APPIE_TOKENS_FILE = legacyFile;
    setTokenStore(null);
    const seen = stubFetch();

    // Still usable as NL
    assert.equal(await getValidAccessToken("NL"), "LEGACY-NL-ACCESS");

    // Refused as BE
    await assert.rejects(
      () => getValidAccessToken("BE"),
      (err: any) =>
        err instanceof AhAuthError &&
        err.code === "COUNTRY_MISMATCH" &&
        /untagged \(legacy NL\)/.test(err.message)
    );
    await assert.rejects(
      () => refreshTokens(undefined, { country: "BE" }),
      (err: any) => err instanceof AhAuthError && err.code === "COUNTRY_MISMATCH"
    );
    assert.equal(seen.length, 0);
  });

  it("showStatus exits early on COUNTRY_MISMATCH without making live API calls", async () => {
    const { nlFile } = seedSessions(home);
    process.env.APPIE_TOKENS_FILE = nlFile;
    setTokenStore(null);
    const seen = stubFetch();

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: any[]) => logs.push(args.join(" "));
    try {
      await showStatus(new AhClient(undefined, undefined, "BE"));
    } finally {
      console.log = origLog;
    }

    assert.equal(seen.length, 0, "showStatus should not call upstream APIs on COUNTRY_MISMATCH");
    assert.ok(
      logs.some((line) => line.includes("COUNTRY_MISMATCH")),
      `expected COUNTRY_MISMATCH banner, got:\n${logs.join("\n")}`
    );
    assert.ok(
      !logs.some((line) => line.includes("Verifying live API connection")),
      "should not proceed to live API checks after mismatch"
    );
  });

  it("APPIE_TOKENS_FILE does not warn in BE-only mode, but warns once if shared by NL and BE", () => {
    const overrideFile = path.join(home, "dedicated-be.json");
    process.env.APPIE_TOKENS_FILE = overrideFile;

    const warnings: string[] = [];
    const origError = console.error;
    console.error = (...args: any[]) => warnings.push(args.join(" "));
    try {
      assert.equal(getTokensFilePath("BE"), overrideFile);
      assert.equal(getTokensFilePath("BE"), overrideFile);
      assert.equal(warnings.length, 0, "BE-only override should not emit a multi-country warning");

      assert.equal(getTokensFilePath("NL"), overrideFile);
      assert.equal(warnings.length, 1, "accessing the same override for both NL and BE should warn once");
      assert.match(warnings[0], /multiple countries/);

      assert.equal(getTokensFilePath("BE"), overrideFile);
      assert.equal(warnings.length, 1, "warning should only fire once per override path");
    } finally {
      console.error = origError;
    }
  });
});
