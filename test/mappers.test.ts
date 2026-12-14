import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { cacheKeyFor, cachePolicyFor } from "../src/cache-policy.js";
import { mapWithConcurrency } from "../src/concurrency.js";
import { buildReceiptDetailsBatchQuery } from "../src/graphql-queries.js";
import {
  PRODUCT_SUMMARY_MAX_CHARS,
  mapCategory,
  mapGraphqlProduct,
  mapProduct,
  mapStore,
  parsePositiveIntId,
  truncateSummary,
} from "../src/mappers.js";

describe("mappers & pure helpers", () => {
  it("parsePositiveIntId strips optional prefixes and validates positive integers", () => {
    assert.equal(parsePositiveIntId("wi196825", /^wi/i, "product"), 196825);
    assert.equal(parsePositiveIntId("R-R1195610", /^R-R/i, "recipe"), 1195610);
    assert.equal(parsePositiveIntId("42", null, "category"), 42);
    assert.throws(() => parsePositiveIntId("wi0", /^wi/i, "product"), /Invalid product ID/);
    assert.throws(() => parsePositiveIntId("abc", /^R-R/i, "recipe"), /Invalid recipe ID/);
  });

  it("mapGraphqlProduct keeps the largest image as a single imageUrl", () => {
    const product = mapGraphqlProduct({
      id: "196825",
      title: "AH Halfvolle melk",
      brand: "AH",
      salesUnitSize: "1 l",
      priceV2: {
        now: { amount: 1.09 },
        was: { amount: 1.39 },
        unitInfo: { price: { formattedV2: "€ 1.09 / l" } },
        discount: { description: "Bonus", promotionType: "BONUS" },
      },
      availability: { isOrderable: true, online: { status: "ORDERABLE" } },
      imagePack: [
        {
          large: { url: "https://static.ah.nl/large.jpg", width: 800, height: 800 },
          medium: { url: "https://static.ah.nl/med.jpg", width: 400, height: 400 },
        },
        {
          medium: "https://static.ah.nl/string-fallback.jpg",
        },
      ],
    });

    assert.equal(product.id, 196825);
    assert.equal(product.webProductId, "wi196825");
    assert.equal(product.price.now, 1.09);
    assert.equal(product.price.was, 1.39);
    assert.equal(product.unitPriceDescription, "€ 1.09 / l");
    assert.equal(product.bonus, true);
    assert.equal(product.imageUrl, "https://static.ah.nl/large.jpg");
    assert.equal((product as any).images, undefined);
  });

  it("mapProduct keeps only the largest image URL", () => {
    const product = mapProduct({
      id: 1,
      title: "AH Melk",
      images: [
        { url: "https://static.ah.nl/small.jpg", width: 200, height: 200 },
        { url: "https://static.ah.nl/large.jpg", width: 800, height: 800 },
        { url: "https://static.ah.nl/no-dimensions.jpg" },
      ],
    });

    assert.equal(product.imageUrl, "https://static.ah.nl/large.jpg");
    assert.equal((product as any).images, undefined);
  });

  it("mapGraphqlProduct shortens list summaries but keeps fullSummary on detail views", () => {
    const long = "z".repeat(PRODUCT_SUMMARY_MAX_CHARS + 80);
    const raw = { id: 5, title: "AH Melk", summary: long };

    assert.equal(mapGraphqlProduct(raw).summary, `${"z".repeat(PRODUCT_SUMMARY_MAX_CHARS)}…`);
    assert.equal(mapGraphqlProduct(raw, { fullSummary: true }).summary, long);
  });

  it("truncateSummary caps product summaries at the configured length", () => {
    const long = "a".repeat(PRODUCT_SUMMARY_MAX_CHARS + 40);
    const truncated = truncateSummary(long)!;

    assert.equal(truncated.length, PRODUCT_SUMMARY_MAX_CHARS + 1);
    assert.ok(truncated.endsWith("…"));
    assert.equal(truncateSummary("short"), "short");
    assert.equal(truncateSummary(undefined), undefined);
    assert.equal(truncateSummary(123 as any), undefined);
    assert.equal(truncateSummary(""), undefined);

    const emojis = truncateSummary("😀".repeat(PRODUCT_SUMMARY_MAX_CHARS + 5))!;
    assert.equal(Array.from(emojis).length, PRODUCT_SUMMARY_MAX_CHARS + 1);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojis), "no lone surrogate");
  });

  it("pickImageUrl falls back to a valid URL when dimensions are unusable", () => {
    const weird = mapProduct({
      id: 1,
      title: "Weird image",
      images: [{ url: "https://static.ah.nl/only.jpg", width: "abc", height: 500 }],
    });
    assert.equal(weird.imageUrl, "https://static.ah.nl/only.jpg");

    const noDims = mapProduct({
      id: 2,
      title: "No dims",
      images: [{ url: "https://static.ah.nl/first.jpg" }, { url: "https://static.ah.nl/second.jpg" }],
    });
    assert.equal(noDims.imageUrl, "https://static.ah.nl/first.jpg");
  });

  it("mapCategory keeps only the slim category fields that are present", () => {
    const category = mapCategory({
      id: 7,
      name: "Zuivel",
      slug: "zuivel",
      active: true,
      totalProductCount: 120,
      topLevelImage: { url: "https://static.ah.nl/huge-blob.jpg" },
      children: [{ id: 8, name: "Melk" }],
    });

    assert.deepEqual(category, {
      id: 7,
      name: "Zuivel",
      slug: "zuivel",
      active: true,
      totalProductCount: 120,
    });
    assert.deepEqual(mapCategory({ id: 9, name: "Brood" }), { id: 9, name: "Brood" });
  });

  it("buildReceiptDetailsBatchQuery aliases one receipt field per id variable", () => {
    const query = buildReceiptDetailsBatchQuery(2);

    assert.ok(query.startsWith("query FetchPosReceiptsDetailsBatch($id0: String!, $id1: String!)"));
    assert.ok(query.includes("r0: posReceiptDetails(id: $id0)"));
    assert.ok(query.includes("r1: posReceiptDetails(id: $id1)"));
    assert.equal((query.match(/posReceiptDetails\(/g) || []).length, 2);
    assert.throws(() => buildReceiptDetailsBatchQuery(0), /positive integer/);
  });

  it("mapStore formats street house numbers and service codes cleanly", () => {
    const store = mapStore({
      id: 1001,
      name: "AH Dam",
      address: {
        street: "Nieuwendijk",
        houseNumber: 120,
        houseNumberExtra: "A",
        postalCode: "1012MR",
        city: "Amsterdam",
      },
      services: [{ code: "ZELFSCAN", description: "Zelfscan" }, { description: "Bakery" }],
    });

    assert.equal(store.street, "Nieuwendijk 120A");
    assert.deepEqual(store.facilities, ["ZELFSCAN", "Bakery"]);
  });

  it("mapWithConcurrency preserves output order and bounds active workers", async () => {
    let active = 0;
    let maxActive = 0;
    const output = await mapWithConcurrency([10, 20, 30, 40, 50], 2, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active -= 1;
      return item * 2;
    });

    assert.deepEqual(output, [20, 40, 60, 80, 100]);
    assert.ok(maxActive <= 2, `expected max concurrency <= 2, got ${maxActive}`);
  });

  it("cachePolicyFor and cacheKeyFor classify routes declaratively", () => {
    assert.ok(cachePolicyFor("/mobile-services/product/search/v2/products", { method: "GET" }));
    assert.equal(cachePolicyFor("/mobile-services/shoppinglist/v2/items", { method: "GET" }), null);
    assert.ok(
      cachePolicyFor("/graphql", {
        method: "POST",
        body: { operationName: "FetchProductDetails" },
      })
    );
    const batchPolicy = cachePolicyFor("/graphql", {
      method: "POST",
      body: { operationName: "FetchPosReceiptsDetailsBatch" },
    });
    assert.ok(batchPolicy);
    assert.equal(
      batchPolicy!.shouldCache!({ data: { r0: { id: 1 }, r1: { id: 2 } } }),
      true
    );
    assert.equal(
      batchPolicy!.shouldCache!({ data: { r0: { id: 1 }, r1: null } }),
      false,
      "a partial batch must not be cached"
    );
    assert.equal(
      batchPolicy!.shouldCache!({
        data: { r0: { id: 1 } },
        errors: [{ message: "Subgraph errors redacted", path: ["r1"] }],
      }),
      false
    );
    assert.equal(
      cachePolicyFor("/graphql", {
        method: "POST",
        body: { operationName: "FetchMember" },
      }),
      null
    );

    const k1 = cacheKeyFor(
      "https://api.ah.nl",
      "/mobile-services/product/search/v2",
      { query: { query: "melk", size: 10 } },
      "anon"
    );
    const k2 = cacheKeyFor(
      "https://api.ah.nl",
      "/mobile-services/product/search/v2",
      { query: { size: 10, query: "melk" } },
      "anon"
    );
    assert.equal(k1, k2);
  });
});
