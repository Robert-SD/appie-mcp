import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AhClient } from "../src/client.js";
import { resetSharedCache } from "../src/cache.js";
import { saveTokens } from "../src/auth.js";
import { PRODUCT_SUMMARY_MAX_CHARS } from "../src/mappers.js";
import { AhProduct } from "../src/types.js";

describe("client.ts - AhClient", () => {
  let client: AhClient;
  let tmpDir: string;
  let originalTokensFile: string | undefined;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appie-client-test-"));
    originalTokensFile = process.env.APPIE_TOKENS_FILE;
    process.env.APPIE_TOKENS_FILE = path.join(tmpDir, "tokens.json");
    originalFetch = globalThis.fetch;

    // Provide a valid unexpired token in mock storage so getValidAccessToken succeeds without network call
    saveTokens({
      access_token: "test_access_token_12345",
      expires_in: 7200,
      saved_at: new Date().toISOString(),
    });

    // The response cache is process-wide; each case starts from a clean one.
    resetSharedCache();
    client = new AhClient("https://api.ah.nl");
  });

  afterEach(() => {
    if (originalTokensFile !== undefined) {
      process.env.APPIE_TOKENS_FILE = originalTokensFile;
    } else {
      delete process.env.APPIE_TOKENS_FILE;
    }
    globalThis.fetch = originalFetch;

    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });

  describe("mapProduct() logic", () => {
    it("maps regular product without discount or bonus flags", () => {
      const raw = {
        webshopId: 196825,
        title: "AH Zaanse mayonaise",
        summary: "Romige mayonaise in tube",
        brand: "AH",
        currentPrice: 1.89,
        priceBeforeBonus: 1.89,
        salesUnitSize: "170 ml",
        mainCategory: "Sauzen",
        availableOnline: true,
      };

      const product = client.mapProduct(raw);

      assert.equal(product.id, 196825);
      assert.equal(product.webProductId, "wi196825");
      assert.equal(product.title, "AH Zaanse mayonaise");
      assert.equal(product.summary, "Romige mayonaise in tube");
      assert.equal(product.brand, "AH");
      assert.equal(product.price.now, 1.89);
      assert.equal(product.price.was, undefined);
      assert.equal(product.price.unitSizeDescription, "170 ml");
      assert.equal(product.bonus, false);
      assert.equal(product.category, "Sauzen");
      assert.equal(product.availableOnline, true);
    });

    it("maps discounted product with currentPrice and priceBeforeBonus", () => {
      const raw = {
        webshopId: 200100,
        title: "Lavazza Koffiebonen",
        currentPrice: 14.99,
        priceBeforeBonus: 21.99,
        isBonus: true,
        bonusMechanism: "€7.00 korting",
        discountType: "DISCOUNT_FIXED",
      };

      const product = client.mapProduct(raw);

      assert.equal(product.price.now, 14.99);
      assert.equal(product.price.was, 21.99);
      assert.equal(product.bonus, true);
      assert.equal(product.bonusMechanism, "€7.00 korting");
      assert.equal(product.discountType, "DISCOUNT_FIXED");
    });

    it("detects discount when currentPrice != priceBeforeBonus even without explicit bonus flag", () => {
      const raw = {
        id: 3001,
        title: "Campina Halfvolle Melk",
        currentPrice: 1.29,
        priceBeforeBonus: 1.59,
      };

      const product = client.mapProduct(raw);

      assert.equal(product.price.now, 1.29);
      assert.equal(product.price.was, 1.59);
      assert.equal(product.bonus, true); // isDiscounted sets bonus=true
    });

    it("handles nested price object (price.now and price.was)", () => {
      const raw = {
        id: 4001,
        title: "De Ruijter Hagelslag",
        price: {
          now: 2.19,
          was: 2.79,
          unitSizeDescription: "400 g",
          theme: "bonus",
          discountType: "PERCENTAGE",
          unitPriceDescription: "€5.48/kg",
        },
      };

      const product = client.mapProduct(raw);

      assert.equal(product.price.now, 2.19);
      assert.equal(product.price.was, 2.79);
      assert.equal(product.price.unitSizeDescription, "400 g");
      assert.equal(product.price.theme, "bonus");
      assert.equal(product.unitPriceDescription, "€5.48/kg");
      assert.equal(product.bonus, true);
      assert.equal(product.discountType, "PERCENTAGE");
    });

    it("handles null and undefined prices gracefully", () => {
      const rawWithNulls = {
        id: 5001,
        title: "Product with null prices",
        currentPrice: null,
        priceBeforeBonus: null,
      };

      const productNull = client.mapProduct(rawWithNulls);
      assert.equal(productNull.price.now, 0);
      assert.equal(productNull.price.was, undefined);
      assert.equal(productNull.bonus, false);

      const rawEmpty = {
        id: 5002,
        title: "Product with no price fields",
      };

      const productEmpty = client.mapProduct(rawEmpty);
      assert.equal(productEmpty.price.now, 0);
      assert.equal(productEmpty.price.was, undefined);
      assert.equal(productEmpty.bonus, false);
    });

    it("handles previousPrice fallback when currentPrice is absent", () => {
      const raw = {
        id: 6001,
        title: "Item with only previousPrice",
        previousPrice: 3.5,
      };

      const product = client.mapProduct(raw);
      assert.equal(product.price.now, 3.5);
      assert.equal(product.price.was, undefined);
      assert.equal(product.bonus, false);
    });

    it("handles bonus flags: shield.bonus, shield.text, and bonus property", () => {
      const rawShield = {
        id: 7001,
        title: "Shield bonus product",
        currentPrice: 2.0,
        priceBeforeBonus: 2.0,
        shield: {
          bonus: true,
          text: "1+1 gratis",
        },
      };

      const prodShield = client.mapProduct(rawShield);
      assert.equal(prodShield.bonus, true);
      assert.equal(prodShield.bonusMechanism, "1+1 gratis");

      const rawBonus = {
        id: 7002,
        title: "Direct bonus property",
        currentPrice: 1.5,
        bonus: true,
      };

      const prodBonus = client.mapProduct(rawBonus);
      assert.equal(prodBonus.bonus, true);
    });

    it("resolves description hierarchy: summary > descriptionHighlights > descriptionFull > description", () => {
      // 1. summary wins
      const p1 = client.mapProduct({
        id: 1,
        summary: "Summary text",
        descriptionHighlights: "Highlights",
        descriptionFull: "Full",
        description: "Desc",
      });
      assert.equal(p1.summary, "Summary text");

      // 2. descriptionHighlights wins when summary is missing
      const p2 = client.mapProduct({
        id: 2,
        descriptionHighlights: "Highlights",
        descriptionFull: "Full",
        description: "Desc",
      });
      assert.equal(p2.summary, "Highlights");

      // 3. descriptionFull wins when highlights missing
      const p3 = client.mapProduct({
        id: 3,
        descriptionFull: "Full",
        description: "Desc",
      });
      assert.equal(p3.summary, "Full");

      // 4. description wins when others missing
      const p4 = client.mapProduct({
        id: 4,
        description: "Desc",
      });
      assert.equal(p4.summary, "Desc");

      // 5. undefined when none provided
      const p5 = client.mapProduct({ id: 5 });
      assert.equal(p5.summary, undefined);
    });

    it("maps ID and webProductId with 'wi' prefix appropriately", () => {
      // From webshopId
      const p1 = client.mapProduct({ webshopId: 12345 });
      assert.equal(p1.id, 12345);
      assert.equal(p1.webProductId, "wi12345");

      // From webProductId
      const p2 = client.mapProduct({ webProductId: 67890 });
      assert.equal(p2.id, 67890);
      assert.equal(p2.webProductId, "wi67890");

      // From raw id alone
      const p3 = client.mapProduct({ id: 999 });
      assert.equal(p3.id, 999);
      assert.equal(p3.webProductId, undefined);
    });

    it("maps the largest product image to a single imageUrl", () => {
      // Array of images: the largest by area wins, coordinates are dropped
      const p1 = client.mapProduct({
        id: 1,
        images: [
          { url: "https://img.ah.nl/small.jpg", width: 200, height: 200 },
          { url: "https://img.ah.nl/large.jpg", width: 800, height: 800 },
        ],
      });
      assert.equal(p1.imageUrl, "https://img.ah.nl/large.jpg");
      assert.equal((p1 as any).images, undefined);

      // Single image object
      const p2 = client.mapProduct({
        id: 2,
        image: { url: "https://img.ah.nl/single.jpg" },
      });
      assert.equal(p2.imageUrl, "https://img.ah.nl/single.jpg");

      // No image
      const p3 = client.mapProduct({ id: 3 });
      assert.equal(p3.imageUrl, undefined);
    });

    it("truncates long product summaries to the payload budget", () => {
      const longSummary = "x".repeat(400);
      const product = client.mapProduct({ id: 9, summary: longSummary });

      assert.ok(product.summary);
      assert.ok(product.summary!.length <= PRODUCT_SUMMARY_MAX_CHARS + 1);
      assert.ok(product.summary!.endsWith("…"));
    });

    it("resolves category fallbacks: mainCategory > category > taxonomy.name", () => {
      const p1 = client.mapProduct({ id: 1, mainCategory: "Cat 1", category: "Cat 2" });
      assert.equal(p1.category, "Cat 1");

      const p2 = client.mapProduct({ id: 2, category: "Cat 2", taxonomy: { name: "Cat 3" } });
      assert.equal(p2.category, "Cat 2");

      const p3 = client.mapProduct({ id: 3, taxonomy: { name: "Cat 3" } });
      assert.equal(p3.category, "Cat 3");
    });
  });

  describe("request parameter formatting", () => {
    it("formats query parameters and omits null, undefined, and empty string values", async () => {
      let requestedUrl = "";
      globalThis.fetch = async (input) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify({ products: [], page: { totalElements: 0 } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await client.searchProducts({
        query: "havermelk",
        sort: "PRICE_ASC",
        page: 2,
        size: 15,
        bonusOnly: true,
      });

      const parsed = new URL(requestedUrl);
      assert.equal(parsed.pathname, "/mobile-services/product/search/v2");
      assert.equal(parsed.searchParams.get("query"), "havermelk");
      assert.equal(parsed.searchParams.get("sortOn"), "PRICE_ASC");
      assert.equal(parsed.searchParams.get("page"), "2");
      assert.equal(parsed.searchParams.get("size"), "15");
      assert.equal(parsed.searchParams.get("filter"), "bonus=Bonus");
    });

    it("properly appends query parameters when endpoint already contains '?'", async () => {
      let requestedUrl = "";
      globalThis.fetch = async (input) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await client.request("/test-endpoint?staticKey=1", {
        query: { dynamicKey: "value2" },
      });

      const parsed = new URL(requestedUrl);
      assert.equal(parsed.searchParams.get("staticKey"), "1");
      assert.equal(parsed.searchParams.get("dynamicKey"), "value2");
    });

    it("strips 'wi' prefix from product IDs in getProduct and keeps the full summary", async () => {
      const longSummary = "Biologische halfvolle melk ".repeat(12).trim();
      let requestedUrl = "";
      let parsedBody: any = null;
      globalThis.fetch = async (input, init) => {
        requestedUrl = String(input);
        parsedBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            data: {
              product: {
                id: 196825,
                title: "Test Product",
                summary: longSummary,
                brand: "AH",
                salesUnitSize: "500 g",
                priceV2: {
                  now: { amount: 1.99 },
                  was: { amount: 2.49 },
                  discount: { description: "20% korting", promotionType: "BONUS" },
                },
                imagePack: [{ large: { url: "https://static.ah.nl/img.jpg", width: 800, height: 800 } }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const product = await client.getProduct("wi196825");
      assert.equal(product.id, 196825);
      assert.equal(product.price.now, 1.99);
      assert.equal(product.price.was, 2.49);
      assert.equal(product.bonus, true);
      assert.equal(product.summary, longSummary, "detail view keeps the full summary");
      assert.ok(longSummary.length > PRODUCT_SUMMARY_MAX_CHARS);
      assert.ok(requestedUrl.endsWith("/graphql"));
      assert.equal(parsedBody.operationName, "FetchProductDetails");
      assert.deepEqual(parsedBody.variables, { productId: 196825 });
    });

    it("formats repeated ids query parameters in getProductsBulk", async () => {
      let requestedUrl = "";
      globalThis.fetch = async (input) => {
        requestedUrl = String(input);
        return new Response(JSON.stringify({ products: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await client.getProductsBulk(["wi100", 200, "wi300"]);
      const parsed = new URL(requestedUrl);
      assert.equal(parsed.pathname, "/mobile-services/product/search/v2/products");
      assert.deepEqual(parsed.searchParams.getAll("ids"), ["100", "200", "300"]);
      assert.equal(parsed.searchParams.get("sortOn"), "INPUT_PRODUCT_IDS");
    });

    it("formats request body, sets Content-Type and Authorization headers", async () => {
      let requestMethod = "";
      let authHeader = "";
      let contentType = "";
      let requestBody = "";
      let requestUrl = "";

      globalThis.fetch = async (input, init) => {
        requestUrl = String(input);
        requestMethod = init?.method || "GET";
        const headers = init?.headers as Record<string, string>;
        authHeader = headers?.["Authorization"] || "";
        contentType = headers?.["Content-Type"] || "";
        requestBody = String(init?.body || "");

        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await client.addShoppingListItems([
        { text: "Bio bananen", quantity: 3, type: "FREE_TEXT" },
        { productId: 196825, quantity: 1, type: "PRODUCT" },
      ]);

      assert.ok(requestUrl.endsWith("/mobile-services/shoppinglist/v2/items"));
      assert.equal(requestMethod, "PATCH");
      assert.equal(authHeader, "Bearer test_access_token_12345");
      assert.equal(contentType, "application/json");

      const parsedBody = JSON.parse(requestBody);
      assert.equal(parsedBody.items.length, 2);
      assert.equal(parsedBody.items[0].originCode, "TXT");
      assert.equal(parsedBody.items[0].description, "Bio bananen");
      assert.equal(parsedBody.items[0].searchTerm, "Bio bananen");
      assert.equal(parsedBody.items[0].quantity, 3);
      assert.equal(parsedBody.items[0].type, "SHOPPABLE");
      assert.equal(parsedBody.items[0].strikeThrough, false);
      assert.equal(parsedBody.items[1].originCode, "PRD");
      assert.equal(parsedBody.items[1].productId, 196825);
      assert.equal(parsedBody.items[1].type, "SHOPPABLE");
      assert.equal(parsedBody.items[1].quantity, 1);
    });
  });

  describe("error wrapping when AH returns error statuses", () => {
    it("wraps 400 Bad Request with endpoint and error details", async () => {
      globalThis.fetch = async () => {
        return new Response(JSON.stringify({ error: "bad_request", message: "Invalid parameters" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      };

      await assert.rejects(
        async () => {
          await client.request("/mobile-services/order/v1/cart");
        },
        (err: Error) => {
          assert.ok(err.message.includes("Albert Heijn API error (400)"));
          assert.ok(err.message.includes("/mobile-services/order/v1/cart"));
          assert.ok(err.message.includes("bad_request"));
          return true;
        }
      );
    });

    it("wraps 401 Unauthorized with descriptive message", async () => {
      globalThis.fetch = async () => {
        return new Response("Unauthorized token expired", { status: 401 });
      };

      await assert.rejects(
        async () => {
          await client.getProfile();
        },
        (err: Error) => {
          assert.ok(err.message.includes("Albert Heijn API error (401)"));
          assert.ok(err.message.includes("/graphql"));
          assert.ok(err.message.includes("Unauthorized token expired"));
          return true;
        }
      );
    });

    it("wraps 500 Internal Server Error", async () => {
      globalThis.fetch = async () => {
        return new Response("Internal Gateway Error", { status: 500 });
      };

      await assert.rejects(
        async () => {
          await client.getClearanceBargains(1234);
        },
        (err: Error) => {
          assert.ok(err.message.includes("Albert Heijn API error (500)"));
          assert.ok(err.message.includes("/graphql"));
          assert.ok(err.message.includes("Internal Gateway Error"));
          return true;
        }
      );
    });

    it("preserves 404 error handling in general request calls", async () => {
      globalThis.fetch = async () => {
        return new Response("Resource not found", { status: 404 });
      };

      await assert.rejects(
        async () => {
          await client.request("/mobile-services/v1/unknown");
        },
        (err: Error) => {
          assert.ok(err.message.includes("Albert Heijn API error (404)"));
          assert.ok(err.message.includes("/mobile-services/v1/unknown"));
          return true;
        }
      );
    });

    it("searchRecipes propagates HTTP and GraphQL errors instead of swallowing them", async () => {
      globalThis.fetch = async () => {
        return new Response("Not Found", { status: 404 });
      };

      await assert.rejects(
        () => client.searchRecipes("soep"),
        (err: Error) => {
          assert.ok(err.message.includes("(404)"));
          assert.ok(err.message.includes("/graphql"));
          return true;
        }
      );

      globalThis.fetch = async () => {
        return new Response(
          JSON.stringify({ errors: [{ message: "Validation failed" }] }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      await assert.rejects(
        () => client.searchRecipes("soep"),
        (err: Error) => {
          assert.ok(err.message.includes("FetchRecipes"));
          assert.ok(err.message.includes("Validation failed"));
          return true;
        }
      );
    });

    it("getRecipeDetails propagates HTTP errors and returns Not Found when recipe is null", async () => {
      globalThis.fetch = async () => {
        return new Response("Not Found", { status: 404 });
      };

      await assert.rejects(
        () => client.getRecipeDetails("999999"),
        (err: Error) => {
          assert.ok(err.message.includes("(404)"));
          assert.ok(err.message.includes("/graphql"));
          return true;
        }
      );

      globalThis.fetch = async () => {
        return new Response(
          JSON.stringify({
            data: { recipe: null },
            errors: [{ message: "Subgraph errors redacted", path: ["recipe"] }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const details = await client.getRecipeDetails("999999");
      assert.strictEqual((details as any).error, "Not Found");
      assert.ok((details as any).message.includes("999999"));

      await assert.rejects(
        () => client.getRecipeDetails("not-a-number"),
        /Invalid recipe ID/
      );
    });
  });

  describe("API method mappings", () => {
    it("getProfile maps profile details correctly", async () => {
      globalThis.fetch = async () => {
        return new Response(
          JSON.stringify({
            data: {
              member: {
                id: "mem_1001",
                emailAddress: "jan@example.com",
                name: {
                  first: "Jan",
                  last: "Jansen",
                },
                loyaltyCards: {
                  loyaltyCards: [
                    {
                      cardNumber: "2620123456789",
                      type: "BONUS",
                      barcodeNumber: "2620123456789",
                    },
                  ],
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const profile = await client.getProfile();
      assert.equal(profile.name, "Jan Jansen");
      assert.equal(profile.email, "jan@example.com");
      assert.equal(profile.bonusCardNumber, "2620123456789");
      assert.equal(profile.hasBonusCard, true);
      assert.equal(profile.memberId, "mem_1001");
    });

    it("searchRecipes queries FetchRecipes via GraphQL and maps recipe summaries", async () => {
      let capturedBody: any;
      globalThis.fetch = async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            data: {
              recipeSearchV2: {
                page: { total: 1, hasNextPage: false },
                result: [
                  {
                    id: 1194170,
                    title: "Tortellini-soep",
                    slug: "tortellini-soep",
                    time: { cook: 35, oven: null, wait: null },
                    serving: { number: 4 },
                    images: [
                      { width: 445, height: 297, url: "https://static.ah.nl/small.jpg" },
                      { width: 890, height: 594, url: "https://static.ah.nl/large.jpg" },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const recipes = await client.searchRecipes("soep", 2, 5);
      assert.equal(capturedBody.operationName, "FetchRecipes");
      assert.deepStrictEqual(capturedBody.variables, {
        searchText: "soep",
        start: 10,
        size: 5,
        sortBy: "MOST_RELEVANT",
        filters: [],
        priorityRecipeIds: [],
        boostFavoriteRecipeIds: [],
        recipeIds: [],
        ingredients: [],
      });
      assert.equal(recipes.length, 1);
      assert.deepStrictEqual(recipes[0], {
        id: 1194170,
        title: "Tortellini-soep",
        servings: 4,
        prepTimeMinutes: 35,
        ovenTimeMinutes: undefined,
        waitTimeMinutes: undefined,
        imageUrl: "https://static.ah.nl/large.jpg",
        url: "https://www.ah.nl/allerhande/recept/R-R1194170/tortellini-soep",
        ingredients: [],
      });
    });

    it("getRecipeDetails queries FetchRecipeDetails via GraphQL and maps ingredients and steps", async () => {
      let capturedBody: any;
      globalThis.fetch = async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            data: {
              recipe: {
                id: 1194170,
                title: "Tortellini-soep",
                href: "/allerhande/recept/R-R1194170/tortellini-soep",
                cookTime: 35,
                ovenTime: 10,
                waitTime: null,
                servings: { number: 4 },
                images: [
                  { width: 445, height: 297, url: "https://static.ah.nl/small.jpg" },
                  { width: 2048, height: 1496, url: "https://static.ah.nl/xl.jpg" },
                ],
                ingredients: [
                  {
                    id: 1251911,
                    name: { singular: "middelgrote ui", plural: "middelgrote uien" },
                    quantity: 2,
                    quantityUnit: { singular: "", plural: null },
                    text: "2 middelgrote uien",
                  },
                  {
                    id: 399,
                    name: { singular: "knoflook", plural: "knoflook" },
                    quantity: 1,
                    quantityUnit: { singular: "teen", plural: "tenen" },
                    text: "1 teen knoflook",
                  },
                ],
                preparation: {
                  steps: ["Snipper de uien.", "Kook de soep."],
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const recipe = (await client.getRecipeDetails("R-R1194170")) as any;
      assert.equal(capturedBody.operationName, "FetchRecipeDetails");
      assert.deepStrictEqual(capturedBody.variables, { id: 1194170 });
      assert.equal(recipe.id, 1194170);
      assert.equal(recipe.title, "Tortellini-soep");
      assert.equal(recipe.servings, 4);
      assert.equal(recipe.prepTimeMinutes, 35);
      assert.equal(recipe.ovenTimeMinutes, 10);
      assert.equal(recipe.waitTimeMinutes, undefined);
      assert.equal(recipe.imageUrl, "https://static.ah.nl/xl.jpg");
      assert.equal(recipe.url, "https://www.ah.nl/allerhande/recept/R-R1194170/tortellini-soep");
      assert.deepStrictEqual(recipe.instructions, ["Snipper de uien.", "Kook de soep."]);
      assert.deepStrictEqual(recipe.ingredients, [
        { name: "middelgrote uien", amount: 2, unit: undefined },
        { name: "knoflook", amount: 1, unit: "teen" },
      ]);
    });

    it("getShoppingList maps product items and free text items correctly", async () => {
      globalThis.fetch = async () => {
        return new Response(
          JSON.stringify({
            id: "list_abc",
            items: [
              { id: "item_1", text: "Appels", checked: false, quantity: 2 },
              {
                id: "item_2",
                product: { webshopId: 196825, title: "AH Zaanse Mayonaise", currentPrice: 1.89 },
                checked: true,
                quantity: 1,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const list = await client.getShoppingList();
      assert.equal(list.id, "list_abc");
      assert.equal(list.totalItems, 2);

      assert.equal(list.items[0].type, "FREE_TEXT");
      assert.equal(list.items[0].text, "Appels");
      assert.equal(list.items[0].checked, false);

      assert.equal(list.items[1].type, "PRODUCT");
      assert.equal(list.items[1].checked, true);
      assert.equal(list.items[1].product?.title, "AH Zaanse Mayonaise");
      assert.equal(list.items[1].product?.price.now, 1.89);
    });

    it("listReceipts and getReceiptDetails map receipt and line item data", async () => {
      globalThis.fetch = async (_input, init) => {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (body.operationName === "FetchPosReceiptsPage") {
          return new Response(
            JSON.stringify({
              data: {
                posReceiptsPage: {
                  pagination: { totalElements: 1 },
                  posReceipts: [
                    {
                      id: "tx_987",
                      dateTime: "2026-10-15T12:30:00.000Z",
                      totalAmount: { amount: 15.5 },
                      storeAddress: {
                        street: "Dam",
                        houseNumber: "",
                        city: "Amsterdam",
                      },
                    },
                  ],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        // FetchPosReceiptsDetails
        return new Response(
          JSON.stringify({
            data: {
              posReceiptDetails: {
                total: { amount: 15.5 },
                subtotalDiscount: { amount: 2.5 },
                transaction: { dateTime: "2026-10-15T12:30:00.000Z" },
                products: [
                  {
                    name: "Halfvolle Melk 1L",
                    quantity: 2,
                    amount: { amount: 2.58 },
                    price: { amount: 1.29 },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const receipts = await client.listReceipts();
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].transactionId, "tx_987");
      assert.equal(receipts[0].total, 15.5);
      assert.equal(receipts[0].storeName, "AH Dam, Amsterdam");

      const details = await client.getReceiptDetails("tx_987");
      assert.equal(details.transactionId, "tx_987");
      assert.equal(details.total, 15.5);
      assert.equal(details.totalDiscount, 2.5);
      assert.equal(details.lines?.length, 1);
      assert.equal(details.lines?.[0].description, "Halfvolle Melk 1L");
      assert.equal(details.lines?.[0].quantity, 2);
      assert.equal(details.lines?.[0].price, 2.58);
      assert.equal(details.lines?.[0].unitPrice, 1.29);
    });

    it("searchStores maps store addresses and filters city/postalCode via GraphQL", async () => {
      let capturedVariables: any = null;
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        capturedVariables = body.variables;
        return new Response(
          JSON.stringify({
            data: {
              storesSearch: {
                pageInfo: { total: 2, hasNextPage: false },
                result: [
                  {
                    id: 1234,
                    name: "AH Museumplein",
                    address: {
                      street: "Van Baerlestraat",
                      houseNumber: 33,
                      postalCode: "1071AP",
                      city: "Amsterdam",
                    },
                    openingDays: [],
                    services: [
                      { code: "ZELFSCAN", description: "Zelfscan" },
                      { code: "GALL_AND_GALL", description: "Gall & Gall" },
                    ],
                  },
                  {
                    id: 5678,
                    name: "AH Utrecht CS",
                    address: {
                      street: "Stationshal",
                      houseNumber: 1,
                      postalCode: "3511CE",
                      city: "Utrecht",
                    },
                    openingDays: [],
                    services: [],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const stores = await client.searchStores("Amsterdam");
      assert.deepEqual(capturedVariables, { filter: {}, limit: 1500 });
      assert.equal(stores.length, 1);
      assert.equal(stores[0].id, 1234);
      assert.equal(stores[0].name, "AH Museumplein");
      assert.equal(stores[0].street, "Van Baerlestraat 33");
      assert.equal(stores[0].postalCode, "1071AP");
      assert.equal(stores[0].city, "Amsterdam");
      assert.deepEqual(stores[0].facilities, ["ZELFSCAN", "GALL_AND_GALL"]);

      await client.searchStores("1071 ap");
      assert.deepEqual(capturedVariables, { filter: { postalCode: "1071AP" }, limit: 20 });
    });

    it("searchStores slices city matches to the requested limit", async () => {
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            data: {
              storesSearch: {
                result: [
                  { id: 1, name: "AH Dam", address: { city: "Amsterdam" } },
                  { id: 2, name: "AH Leidseplein", address: { city: "Amsterdam" } },
                  { id: 3, name: "AH Utrecht", address: { city: "Utrecht" } },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );

      const stores = await client.searchStores("Amsterdam", 1);

      assert.equal(stores.length, 1);
      assert.equal(stores[0].id, 1);
    });

    it("getProductAlternatives, getCategories, and getSubCategories query GraphQL", async () => {
      const operations: Array<{ op: string; vars: any }> = [];
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        operations.push({ op: body.operationName, vars: body.variables });
        if (body.operationName === "FetchProductAlternatives") {
          return new Response(
            JSON.stringify({
              data: {
                productAlternatives: {
                  products: [{ id: 222, title: "Alt Melk", priceV2: { now: { amount: 1.49 } } }],
                },
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (body.operationName === "FetchCategories") {
          return new Response(
            JSON.stringify({
              data: {
                productTopLevelTaxonomies: [{ id: 1, name: "Zuivel", slug: "zuivel", active: true }],
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              productTaxonomyById: [
                { id: 1, name: "Zuivel" },
                { id: 10, name: "Melk" },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const alts = await client.getProductAlternatives("wi111");
      assert.equal(alts.length, 1);
      assert.equal(alts[0].id, 222);

      const cats = await client.getCategories();
      assert.equal(cats.length, 1);
      assert.equal(cats[0].name, "Zuivel");

      const subs = await client.getSubCategories(1);
      assert.deepEqual(subs, [{ id: 10, name: "Melk" }]);
      assert.deepEqual(
        operations.map((o) => o.op),
        ["FetchProductAlternatives", "FetchCategories", "FetchSubCategories"]
      );
    });

    it("getBonusGroupProducts and getPersonalBonus use bonuspage/v3/metadata dates", async () => {
      const urls: string[] = [];
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        urls.push(url);
        if (url.includes("/mobile-services/bonuspage/v3/metadata")) {
          return new Response(
            JSON.stringify({ periods: [{ bonusStartDate: "2026-11-09", bonusEndDate: "2026-11-15" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (url.includes("/mobile-services/bonuspage/v1/personal")) {
          return new Response(
            JSON.stringify({
              bonusGroupOrProducts: [{ product: { webshopId: 123, title: "Persoonlijke Bonus" } }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        const body = JSON.parse(String(init?.body ?? "{}"));
        assert.equal(body.operationName, "FetchBonusPromotionWithProducts");
        assert.equal(body.variables.id, "42");
        assert.equal(body.variables.periodStart, "2026-11-09");
        assert.equal(body.variables.periodEnd, "2026-11-15");
        return new Response(
          JSON.stringify({
            data: {
              bonusPromotions: [
                { id: "42", title: "Koffie", products: [{ id: 99, title: "Bonus Koffie", priceV2: { now: { amount: 4.5 } } }] },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const groupProducts = await client.getBonusGroupProducts(42);
      assert.equal(groupProducts.length, 1);
      assert.equal(groupProducts[0].title, "Bonus Koffie");

      const personal = await client.getPersonalBonus();
      assert.equal(personal.length, 1);
      assert.equal(personal[0].title, "Persoonlijke Bonus");
      assert.ok(urls.some((u) => u.includes("bonusStartDate=2026-11-09")));
    });

    it("getClearanceBargains queries BargainItems and handles missing store gracefully", async () => {
      let requestedOp = "";
      globalThis.fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}"));
        requestedOp = body.operationName;
        if (body.variables.storeId === "999999") {
          return new Response(
            JSON.stringify({
              data: null,
              errors: [{ message: "Store not found", path: ["bargainItems"] }],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({
            data: {
              bargainItems: [
                {
                  product: { id: "555", title: "Brood", brand: "AH", salesUnitSize: "1 stuk" },
                  categoryTitle: "Bakkerij",
                  markdown: { markdownType: "35%", markdownPercentage: 35, markdownExpirationDate: "2026-11-15" },
                  stock: 3,
                  bargainPrice: { priceWas: 2.0, priceNow: 1.3 },
                },
              ],
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const bargains = await client.getClearanceBargains(1234);
      assert.equal(requestedOp, "BargainItems");
      assert.equal(bargains.length, 1);
      assert.equal(bargains[0].productId, "555");
      assert.equal(bargains[0].nowPrice, 1.3);
      assert.equal(bargains[0].discountPercentage, 35);

      const missing = await client.getClearanceBargains(999999);
      assert.deepEqual(missing, []);
    });

    it("removeShoppingListItem removes PRD and TXT items via PATCH quantity 0", async () => {
      const patches: any[] = [];
      globalThis.fetch = async (input, init) => {
        const method = init?.method || "GET";
        if (method === "GET") {
          return new Response(
            JSON.stringify({
              items: [
                {
                  listItemId: 0,
                  originCode: "PRD",
                  quantity: 2,
                  strikedthrough: false,
                  productDetails: { product: { webshopId: 196825, title: "Melk" } },
                },
                {
                  listItemId: 0,
                  originCode: "TXT",
                  quantity: 1,
                  strikedthrough: false,
                  vagueTermDetails: { searchTermValue: "Bio bananen" },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        patches.push({ url: String(input), method, body: JSON.parse(String(init?.body ?? "{}")) });
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };

      await client.removeShoppingListItem("prd:196825");
      await client.removeShoppingListItem("txt:Bio bananen");

      assert.equal(patches.length, 2);
      assert.equal(patches[0].method, "PATCH");
      assert.equal(patches[0].body.items[0].originCode, "PRD");
      assert.equal(patches[0].body.items[0].productId, 196825);
      assert.equal(patches[0].body.items[0].quantity, 0);

      assert.equal(patches[1].body.items[0].originCode, "TXT");
      assert.equal(patches[1].body.items[0].description, "Bio bananen");
      assert.equal(patches[1].body.items[0].quantity, 0);
    });

    it("favorite lists, getCart, and getPredictiveFavorites use updated GraphQL and REST endpoints", async () => {
      const requests: Array<{ url: string; method: string; body: any }> = [];
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        const method = init?.method || "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push({ url, method, body });

        if (url.endsWith("/mobile-services/v2/recommendations/dontforgetlane")) {
          return new Response(
            JSON.stringify({ productCards: [{ webshopId: 777, title: "Havermout" }] }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (body?.operationName === "FetchFavoriteLists") {
          return new Response(
            JSON.stringify({
              data: { favoriteListV2: [{ id: "abc-1", description: "Weekboodschappen", totalSize: 1, items: [{ id: "item-1", productId: 777, quantity: 2 }] }] },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (body?.operationName === "AddProductsToFavoriteList") {
          return new Response(
            JSON.stringify({ data: { favoriteListProductsAddV2: { status: "SUCCESS", errorMessage: null } } }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        if (body?.operationName === "DeleteProductsFromFavoriteList") {
          return new Response(
            JSON.stringify({ data: { favoriteListProductsDeleteV2: { status: "SUCCESS", errorMessage: null } } }),
            { status: 200, headers: { "Content-Type": "application/json" } }
          );
        }
        return new Response(
          JSON.stringify({ data: { basket: { summary: { quantity: 1 } }, order: null } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      };

      const lists = await client.getFavoriteLists();
      assert.equal(lists[0].id, "abc-1");
      assert.equal(lists[0].title, "Weekboodschappen");
      assert.equal(lists[0].itemCount, 1);

      await client.addFavoriteListItem("abc-1", { productId: 777, quantity: 2 });
      await client.removeFavoriteListItem("abc-1", "item-1");
      assert.equal(requests[1].body.variables.favoriteListId, "ABC-1");
      assert.equal(requests[2].body.variables.favoriteListId, "ABC-1");

      const cart = await client.getCart();
      assert.equal(cart.basket.summary.quantity, 1);

      const predictive = await client.getPredictiveFavorites();
      assert.equal(predictive.length, 1);
      assert.equal(predictive[0].title, "Havermout");
      assert.equal(requests[4].method, "POST");
    });
  });
});

describe("client.ts - AhClient.listReceipts pagination", () => {
  let client: AhClient;
  let tmpDir: string;
  let originalTokensFile: string | undefined;
  let originalFetch: typeof globalThis.fetch;
  let calls: Array<{ offset: number; limit: number }>;

  function receiptRows(offset: number, count: number): any[] {
    return Array.from({ length: count }, (_, i) => ({
      id: `tx_${offset + i}`,
      dateTime: "2026-10-15T12:30:00.000Z",
      totalAmount: { amount: 10 + offset + i },
      storeAddress: { street: "Dam", houseNumber: "1", city: "Amsterdam" },
    }));
  }

  /** Fake upstream: serves `available` receipts starting at `offset`. */
  function stubFeed(available: number): void {
    globalThis.fetch = async (_input, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      assert.equal(body.operationName, "FetchPosReceiptsPage");
      const paging = body.variables?.pagination;
      assert.ok(paging, "pagination variables must be sent");
      calls.push({ offset: paging.offset, limit: paging.limit });

      const start = paging.offset;
      const count = Math.max(0, Math.min(paging.limit, available - start));

      return new Response(
        JSON.stringify({
          data: {
            posReceiptsPage: {
              pagination: { totalElements: available },
              posReceipts: receiptRows(start, count),
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appie-receipts-test-"));
    originalTokensFile = process.env.APPIE_TOKENS_FILE;
    process.env.APPIE_TOKENS_FILE = path.join(tmpDir, "tokens.json");
    originalFetch = globalThis.fetch;
    calls = [];

    saveTokens({
      access_token: "test_access_token_12345",
      expires_in: 7200,
      saved_at: new Date().toISOString(),
    });

    // The response cache is process-wide; each case starts from a clean one.
    resetSharedCache();
    client = new AhClient("https://api.ah.nl");
  });

  afterEach(() => {
    if (originalTokensFile !== undefined) {
      process.env.APPIE_TOKENS_FILE = originalTokensFile;
    } else {
      delete process.env.APPIE_TOKENS_FILE;
    }
    globalThis.fetch = originalFetch;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });

  it("requests the page as an offset/limit window instead of slicing locally", async () => {
    stubFeed(200);

    const receipts = await client.listReceipts(2, 5);

    assert.deepEqual(calls, [{ offset: 10, limit: 5 }]);
    assert.deepEqual(
      receipts.map((r) => r.transactionId),
      ["tx_10", "tx_11", "tx_12", "tx_13", "tx_14"]
    );
  });

  it("walks the feed in 100-row windows when more than one page is asked for", async () => {
    stubFeed(400);

    const receipts = await client.listReceipts(0, 250);

    assert.deepEqual(calls, [
      { offset: 0, limit: 100 },
      { offset: 100, limit: 100 },
      { offset: 200, limit: 50 },
    ]);
    assert.equal(receipts.length, 250);
    assert.equal(receipts[0].transactionId, "tx_0");
    assert.equal(receipts[249].transactionId, "tx_249");
  });

  it("stops when the feed is exhausted instead of padding the window", async () => {
    stubFeed(3);

    const receipts = await client.listReceipts(0, 20);

    assert.equal(calls.length, 1);
    assert.equal(receipts.length, 3);
  });

  it("returns an empty list for a page past the end of the feed", async () => {
    stubFeed(12);

    const receipts = await client.listReceipts(3, 10);

    assert.deepEqual(calls, [{ offset: 30, limit: 10 }]);
    assert.deepEqual(receipts, []);
  });
});

describe("client.ts - AhClient pagination: bonus offers and promo digest", () => {
  let client: AhClient;
  let tmpDir: string;
  let originalTokensFile: string | undefined;
  let originalFetch: typeof globalThis.fetch;
  let receiptOffsets: number[];
  let detailCalls: number;
  let batchCalls = 0;
  let lastBatchQuery = "";
  let lastSearchUrl: string;

  function rows(offset: number, count: number, daysAgo: number): any[] {
    const stamp = new Date(Date.now() - daysAgo * 86400_000).toISOString();
    return Array.from({ length: count }, (_, i) => ({
      id: `tx_${offset + i}`,
      dateTime: stamp,
      totalAmount: { amount: 10 },
      storeAddress: { street: "Dam", houseNumber: "1", city: "Amsterdam" },
    }));
  }

  /** mode "window": page 0 is recent, page 1+ is older than any cutoff. */
  function stubUpstream(mode: "window" | "endless" | "batch-fail"): void {
    globalThis.fetch = async (input, init) => {
      const url = String(input);

      if (url.includes("/mobile-services/product/search/v2")) {
        lastSearchUrl = url;
        return new Response(
          JSON.stringify({ products: [], page: { totalElements: 0, size: 0, number: 0 } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      const body = init?.body ? JSON.parse(String(init.body)) : {};

      if (body.operationName === "FetchPosReceiptsPage") {
        const { offset, limit } = body.variables.pagination;
        receiptOffsets.push(offset);
        const daysAgo = mode === "endless" ? 1 : offset === 0 ? 5 : 200;
        return new Response(
          JSON.stringify({
            data: {
              posReceiptsPage: {
                pagination: { totalElements: 400 },
                posReceipts: rows(offset, limit, daysAgo),
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (body.operationName === "FetchPosReceiptsDetailsBatch") {
        batchCalls += 1;
        if (mode === "batch-fail") {
          return new Response("upstream down", { status: 500 });
        }
        lastBatchQuery = body.query;
        const data: Record<string, any> = {};
        for (const [key, value] of Object.entries(body.variables || {})) {
          if (!key.startsWith("id")) continue;
          detailCalls += 1;
          const alias = `r${key.slice(2)}`;
          data[alias] = {
            total: { amount: 10 },
            subtotalDiscount: { amount: 0 },
            transaction: { dateTime: new Date().toISOString() },
            products: [],
          };
          assert.ok(
            body.query.includes(`${alias}: posReceiptDetails(id: $${key})`),
            `batch query must alias ${alias}`
          );
        }
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      detailCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            posReceiptDetails: {
              total: { amount: 10 },
              subtotalDiscount: { amount: 0 },
              transaction: { dateTime: new Date().toISOString() },
              products: [],
            },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    };
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "appie-offers-test-"));
    originalTokensFile = process.env.APPIE_TOKENS_FILE;
    process.env.APPIE_TOKENS_FILE = path.join(tmpDir, "tokens.json");
    originalFetch = globalThis.fetch;
    receiptOffsets = [];
    detailCalls = 0;
    batchCalls = 0;
    lastBatchQuery = "";
    lastSearchUrl = "";

    saveTokens({
      access_token: "test_access_token_12345",
      expires_in: 7200,
      saved_at: new Date().toISOString(),
    });

    // The response cache is process-wide; each case starts from a clean one.
    resetSharedCache();
    client = new AhClient("https://api.ah.nl");
  });

  afterEach(() => {
    if (originalTokensFile !== undefined) {
      process.env.APPIE_TOKENS_FILE = originalTokensFile;
    } else {
      delete process.env.APPIE_TOKENS_FILE;
    }
    globalThis.fetch = originalFetch;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  });

  it("passes the requested page and size to the bonus search", async () => {
    stubUpstream("window");

    const offers = await client.getBonusOffers("", 2, 40);

    assert.deepEqual(offers, []);
    assert.ok(lastSearchUrl.includes("page=2"), `page not forwarded: ${lastSearchUrl}`);
    assert.ok(lastSearchUrl.includes("size=40"), `size not forwarded: ${lastSearchUrl}`);
    assert.ok(lastSearchUrl.includes("bonus%3DBonus"), `bonus filter missing: ${lastSearchUrl}`);
  });

  it("mines receipts past the first page until the requested window ends", async () => {
    stubUpstream("window");

    await client.getPromoDigest({ days: 30, minTimes: 2 });

    assert.deepEqual(receiptOffsets, [0, 50]);
    assert.equal(detailCalls, 50, "only receipts inside the window cost a details lookup");
    assert.equal(batchCalls, 3, "50 receipts are fetched in 20-receipt batches");
    assert.ok(lastBatchQuery.includes("r0: posReceiptDetails(id: $id0)"));
  });

  it("bounds the receipt walk at 150 receipts", async () => {
    stubUpstream("endless");

    await client.getPromoDigest({ days: 365, minTimes: 2 });

    assert.deepEqual(receiptOffsets, [0, 50, 100]);
    assert.equal(detailCalls, 150);
    assert.equal(batchCalls, 8, "150 receipts are fetched in 20-receipt batches");
  });

  it("falls back to per-receipt lookups when a batch request fails", async () => {
    stubUpstream("batch-fail");

    await client.getPromoDigest({ days: 30, minTimes: 2 });

    assert.equal(batchCalls, 3, "the three 20-receipt batches were attempted");
    assert.equal(
      detailCalls,
      50,
      "every receipt in the window still got a per-receipt lookup"
    );
  });

  it("scans catalog searches with the bonus filter", async () => {
    let searchUrl = "";
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/mobile-services/product/search/v2")) {
        searchUrl = url;
        return new Response(
          JSON.stringify({
            products: [
              {
                webshopId: 111,
                title: "Halfvolle melk",
                currentPrice: 1.0,
                priceBeforeBonus: 1.5,
                isBonus: true,
              },
            ],
            page: { totalElements: 1 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      if (body.operationName === "FetchPosReceiptsPage") {
        return new Response(
          JSON.stringify({
            data: {
              posReceiptsPage: {
                pagination: { totalElements: 1 },
                posReceipts: rows(0, 1, 2),
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (body.operationName === "FetchPosReceiptsDetailsBatch") {
        const data: Record<string, any> = {};
        for (const key of Object.keys(body.variables || {})) {
          if (!key.startsWith("id")) continue;
          data[`r${key.slice(2)}`] = {
            total: { amount: 10 },
            transaction: { dateTime: new Date().toISOString() },
            products: [
              {
                name: "Halfvolle Melk",
                quantity: 1,
                amount: { amount: 1.5 },
                price: { amount: 1.5 },
              },
            ],
          };
        }
        return new Response(JSON.stringify({ data }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected request", { status: 500 });
    };

    const digest = await client.getPromoDigest({ days: 30, minTimes: 1 });

    assert.ok(searchUrl.includes("bonus%3DBonus"), `bonus filter missing: ${searchUrl}`);
    assert.equal(digest.offers.length, 1);
    assert.equal(digest.offers[0].matchedProduct, "Halfvolle melk");
    assert.equal(digest.offers[0].purchasedTimes, 1);
  });
});
