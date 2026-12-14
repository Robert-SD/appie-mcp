import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import * as os from "node:os";
import {
  COUNTRY_CONFIGS,
  MemoryTokenStore,
  buildAuthorizeUrl,
  clearAnonymousTokenCache,
  exchangeCode,
  getAnonymousToken,
  getCountryConfig,
  getTokensFilePath,
  parseCountry,
  refreshTokens,
  resolveCountry,
  setActiveCountry,
  setTokenStore,
} from "../src/auth.js";
import { TtlCache } from "../src/cache.js";
import { AhClient } from "../src/client.js";
import { startHttpServer } from "../src/http.js";
import { createServer } from "../src/index.js";

describe("Belgium (BE) support", () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    delete process.env.APPIE_COUNTRY;
    delete process.env.AH_COUNTRY;
    delete process.env.APPIE_TOKENS_FILE;
    delete process.env.AH_TOKENS_FILE;
    delete process.env.APPIE_REFRESH_TOKEN;
    delete process.env.AH_REFRESH_TOKEN;
    setActiveCountry(null);
    clearAnonymousTokenCache();
    setTokenStore(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    globalThis.fetch = originalFetch;
    setActiveCountry(null);
    clearAnonymousTokenCache();
    setTokenStore(null);
  });

  describe("country resolution & config", () => {
    it("defaults to NL when unset", () => {
      assert.equal(resolveCountry(), "NL");
      const cfg = getCountryConfig();
      assert.equal(cfg.country, "NL");
      assert.equal(cfg.apiBase, "https://api.ah.nl");
      assert.equal(cfg.domain, "login.ah.nl");
      assert.equal(cfg.clientId, "appie-android");
      assert.equal(cfg.application, "AHWEBSHOP");
      assert.equal(cfg.locale, "nl-NL");
    });

    it("reads APPIE_COUNTRY and falls back to AH_COUNTRY", () => {
      process.env.AH_COUNTRY = "be";
      assert.equal(resolveCountry(), "BE");

      process.env.APPIE_COUNTRY = "nl";
      assert.equal(resolveCountry(), "NL");

      process.env.APPIE_COUNTRY = "BE";
      const cfg = getCountryConfig();
      assert.equal(cfg.country, "BE");
      assert.equal(cfg.apiBase, "https://api.ah.be");
      assert.equal(cfg.webBase, "https://www.ah.be");
      assert.equal(cfg.domain, "login.ah.be");
      assert.equal(cfg.clientId, "appie-be-android");
      assert.equal(cfg.application, "AHBEWEBSHOP");
      assert.equal(cfg.locale, "nl-BE");
      assert.equal(cfg.timeZone, "Europe/Brussels");
    });

    it("gives CLI override precedence over environment variable", () => {
      process.env.APPIE_COUNTRY = "NL";
      setActiveCountry("BE");
      assert.equal(resolveCountry(), "BE");
      assert.equal(resolveCountry("nl"), "NL");
    });

    it("rejects unsupported country codes", () => {
      assert.throws(() => parseCountry("DE"), /Unsupported Albert Heijn country/);
      process.env.APPIE_COUNTRY = "FR";
      assert.throws(() => resolveCountry(), /Unsupported Albert Heijn country/);
    });
  });

  describe("auth & token storage for Belgium", () => {
    it("buildAuthorizeUrl('BE') targets login.ah.be with appie-be-android", () => {
      const url = new URL(buildAuthorizeUrl("BE"));
      assert.equal(url.origin, "https://login.ah.be");
      assert.equal(url.pathname, "/secure/oauth/authorize");
      assert.equal(url.searchParams.get("client_id"), COUNTRY_CONFIGS.BE.clientId);
      assert.equal(url.searchParams.get("redirect_uri"), "appie://login-exit");
      assert.equal(url.searchParams.get("response_type"), "code");
    });

    it("isolates BE token file path as tokens-be.json unless overridden", () => {
      const bePath = getTokensFilePath("BE");
      assert.equal(path.basename(bePath), "tokens-be.json");

      const customPath = path.join(os.tmpdir(), "custom-be.json");
      process.env.APPIE_TOKENS_FILE = customPath;
      assert.equal(getTokensFilePath("BE"), customPath);
    });

    it("exchangeCode, refreshTokens, and getAnonymousToken send BE host, clientId, and headers", async () => {
      const requests: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
      globalThis.fetch = (async (input: any, init: any) => {
        const url = String(input);
        requests.push({
          url,
          headers: (init?.headers || {}) as Record<string, string>,
          body: init?.body ? JSON.parse(init.body) : undefined,
        });
        return new Response(
          JSON.stringify({
            access_token: "be-access-token",
            refresh_token: "be-refresh-token",
            expires_in: 7200,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }) as typeof fetch;

      setTokenStore(new MemoryTokenStore());

      const exchanged = await exchangeCode("appie://login-exit?code=be_code_123", {
        save: true,
        country: "BE",
      });
      assert.equal(exchanged.country, "BE");

      const refreshed = await refreshTokens(exchanged);
      assert.equal(refreshed.country, "BE");

      const anon = await getAnonymousToken("BE");
      assert.equal(anon.country, "BE");
      assert.equal(anon.is_anonymous, true);

      assert.equal(requests.length, 3);
      assert.equal(requests[0].url, "https://api.ah.be/mobile-auth/v1/auth/token");
      assert.equal(requests[0].body.clientId, "appie-be-android");
      assert.equal(requests[0].headers["X-Application"], "AHBEWEBSHOP");
      assert.equal(requests[0].headers["X-Accept-Language"], "nl-BE");

      assert.equal(requests[1].url, "https://api.ah.be/mobile-auth/v1/auth/token/refresh");
      assert.equal(requests[1].body.clientId, "appie-be-android");
      assert.equal(requests[1].headers["X-Application"], "AHBEWEBSHOP");

      assert.equal(requests[2].url, "https://api.ah.be/mobile-auth/v1/auth/token/anonymous");
      assert.equal(requests[2].body.clientId, "appie-be-android");
      assert.equal(requests[2].headers["X-Application"], "AHBEWEBSHOP");
    });
  });

  describe("AhClient in BE mode", () => {
    it("routes REST, GraphQL, handscanner, and recipe URLs to Belgium", async () => {
      const seen: Array<{ url: string; headers: Record<string, string>; method: string }> = [];

      globalThis.fetch = (async (input: any, init: any) => {
        const url = String(input);
        const method = init?.method || "GET";
        const headers = (init?.headers || {}) as Record<string, string>;
        seen.push({ url, headers, method });

        if (url.includes("/mobile-auth/v1/auth/token/anonymous")) {
          return new Response(
            JSON.stringify({ access_token: "be-anon-token", expires_in: 3600 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/mobile-services/product/search/v2")) {
          return new Response(
            JSON.stringify({
              page: { totalElements: 1 },
              products: [{ webshopId: 492701, title: "AH Melk BE", priceBeforeBonus: 1.89 }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/graphql")) {
          const body = JSON.parse(init.body);
          if (body.operationName === "FetchRecipes") {
            return new Response(
              JSON.stringify({
                data: {
                  recipeSearchV2: {
                    result: [{ id: 1201187, title: "Pasta", slug: "pasta" }],
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
          if (body.operationName === "FetchMember") {
            return new Response(
              JSON.stringify({
                data: {
                  member: {
                    id: 99,
                    loyaltyCards: { loyaltyCards: [{ type: "BONUS", cardNumber: "2620000000001" }] },
                  },
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } }
            );
          }
        }
        if (url.includes("/handscanner/v1/bonuses")) {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (url.includes("/mobile-services/shoppinglist/v2/items")) {
          return new Response("Not Found", { status: 404 });
        }
        if (url.includes("/handscanner/v1/lists")) {
          return new Response(JSON.stringify({ lists: [{ id: "be-list", items: [] }] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }

        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      setTokenStore(new MemoryTokenStore());
      const client = new AhClient(undefined, new TtlCache({ enabled: true }), "BE");
      assert.equal(client.country, "BE");

      const search = await client.searchProducts({ query: "melk", size: 1 });
      assert.equal(search.products[0].title, "AH Melk BE");

      const recipes = await client.searchRecipes("pasta", 0, 1);
      assert.equal(recipes[0].url, "https://www.ah.be/allerhande/recept/R-R1201187/pasta");

      await client.activatePersonalBonus("2620000000001", [101]);
      const list = await client.getShoppingList();
      assert.equal(list.id, "be-list");

      const apiCalls = seen.filter((r) => !r.url.includes("/mobile-auth/"));
      assert.ok(apiCalls.length >= 4);
      for (const call of apiCalls) {
        assert.ok(call.url.startsWith("https://api.ah.be/"), `Expected api.ah.be URL, got ${call.url}`);
        assert.equal(call.headers["X-Application"], "AHBEWEBSHOP");
        assert.equal(call.headers["X-Accept-Language"], "nl-BE");
      }
    });

    it("keeps NL and BE cache entries and anonymous tokens isolated", async () => {
      let anonCounter = 0;
      let searchCounter = 0;

      globalThis.fetch = (async (input: any, init: any) => {
        const url = String(input);
        const headers = (init?.headers || {}) as Record<string, string>;

        if (url.includes("/mobile-auth/v1/auth/token/anonymous")) {
          anonCounter++;
          const body = JSON.parse(init.body);
          return new Response(
            JSON.stringify({ access_token: `anon-${body.clientId}-${anonCounter}`, expires_in: 3600 }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/mobile-services/product/search/v2")) {
          searchCounter++;
          const isBe = headers["X-Application"] === "AHBEWEBSHOP";
          return new Response(
            JSON.stringify({
              page: { totalElements: 1 },
              products: [{ webshopId: 1, title: isBe ? "BE Melk" : "NL Melk", priceBeforeBonus: 1.5 }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      setTokenStore(new MemoryTokenStore());
      const sharedCache = new TtlCache({ enabled: true });
      const nlClient = new AhClient(undefined, sharedCache, "NL");
      const beClient = new AhClient(undefined, sharedCache, "BE");

      const nlRes = await nlClient.searchProducts({ query: "melk" });
      const beRes = await beClient.searchProducts({ query: "melk" });

      assert.equal(nlRes.products[0].title, "NL Melk");
      assert.equal(beRes.products[0].title, "BE Melk");
      assert.equal(anonCounter, 2);
      assert.equal(searchCounter, 2);
    });

    it("reports country in Streamable HTTP /healthz endpoint", async () => {
      const beClient = new AhClient(undefined, new TtlCache({ enabled: true }), "BE");
      const running = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        client: beClient,
        createServer,
      });

      try {
        const resp = await fetch(running.healthUrl);
        assert.equal(resp.status, 200);
        const body = (await resp.json()) as any;
        assert.equal(body.country, "BE");
      } finally {
        await running.close();
      }
    });
  });
});
