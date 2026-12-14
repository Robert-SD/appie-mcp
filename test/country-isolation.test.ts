import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  clearAnonymousTokenCache,
  exchangeCode,
  loadTokens,
  refreshTokens,
  resolveCountry,
  setActiveCountry,
  setTokenStore,
} from "../src/auth.js";
import { splitGlobalFlags } from "../src/cli.js";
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
  handler?: (url: string, init: any) => void
): Array<{ url: string; headers: Record<string, string>; body: any }> {
  const seen: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  globalThis.fetch = (async (input: any, init: any) => {
    const url = String(input);
    const headers = (init?.headers || {}) as Record<string, string>;
    const body = init?.body ? JSON.parse(init.body) : undefined;
    seen.push({ url, headers, body });
    if (handler) handler(url, init);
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
    assert.throws(() => splitGlobalFlags(["--country", "--verbose", "status"]), /requires a value/);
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
});
