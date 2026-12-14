import { mapWithConcurrency } from "../concurrency.js";
import {
  GRAPHQL_QUERIES,
  buildReceiptDetailsBatchQuery,
} from "../graphql-queries.js";
import { mapReceiptDetails, mapReceiptSummary } from "../mappers.js";
import { PromoDigestOffer, PromoDigestResult, Receipt } from "../types.js";
import { searchProducts } from "./catalog.js";
import { AhTransport } from "./transport.js";

/**
 * Albert Heijn's receipt feed is offset/limit paginated and rejects a limit
 * above 100, so larger windows have to be walked in server-sized chunks.
 */
const AH_RECEIPTS_MAX_LIMIT = 100;

/**
 * How far the promo digest may walk back: pages of 50 receipts, bounded because
 * every receipt in the window costs one details call.
 */
const AH_DIGEST_PAGE_SIZE = 50;
const AH_DIGEST_MAX_RECEIPTS = 150;
const AH_DIGEST_DETAIL_BATCH_SIZE = 20;
const AH_DIGEST_BATCH_CONCURRENCY = 4;
const AH_DIGEST_MAX_SEARCHES = 40;
const DIGEST_CONCURRENCY = 5;

export async function listReceipts(
  t: AhTransport,
  page: number = 0,
  size: number = 10
): Promise<Receipt[]> {
  const wanted = Math.max(1, Math.trunc(size));
  const first = Math.max(0, Math.trunc(page)) * wanted;
  const receipts: Receipt[] = [];

  for (let fetched = 0; fetched < wanted; ) {
    const limit = Math.min(wanted - fetched, AH_RECEIPTS_MAX_LIMIT);
    const resp = await t.graphql<any>(
      "FetchPosReceiptsPage",
      GRAPHQL_QUERIES.FetchPosReceiptsPage,
      { pagination: { offset: first + fetched, limit } }
    );

    const rawList = resp.data?.posReceiptsPage?.posReceipts;
    if (!Array.isArray(rawList) || rawList.length === 0) break;

    receipts.push(...rawList.map(mapReceiptSummary));
    fetched += rawList.length;
    if (rawList.length < limit) break;
  }

  return receipts;
}

async function listReceiptsInWindow(
  t: AhTransport,
  cutoff: number
): Promise<Receipt[]> {
  const collected: Receipt[] = [];

  for (let page = 0; collected.length < AH_DIGEST_MAX_RECEIPTS; page++) {
    const batch = await listReceipts(t, page, AH_DIGEST_PAGE_SIZE);
    if (batch.length === 0) break;

    collected.push(...batch);
    const oldest = new Date(batch[batch.length - 1].transactionDate).getTime();
    if (oldest < cutoff) break;
    if (batch.length < AH_DIGEST_PAGE_SIZE) break;
  }

  return collected.slice(0, AH_DIGEST_MAX_RECEIPTS);
}

export async function getReceiptDetails(
  t: AhTransport,
  transactionId: string
): Promise<Receipt> {
  const resp = await t.graphql<any>(
    "FetchPosReceiptsDetails",
    GRAPHQL_QUERIES.FetchPosReceiptsDetails,
    { id: transactionId }
  );

  const details = resp.data?.posReceiptDetails;
  if (!details) {
    throw new Error(
      `Receipt details not found for transaction ID: ${transactionId}`
    );
  }

  return mapReceiptDetails(details, transactionId);
}

/**
 * Resolve several receipts in one aliased GraphQL request. Missing receipts come
 * back as null instead of aborting the batch.
 */
async function getReceiptDetailsBatch(
  t: AhTransport,
  transactionIds: string[]
): Promise<Array<Receipt | null>> {
  if (transactionIds.length === 0) return [];
  const variables: Record<string, string> = {};
  const aliases: string[] = [];
  transactionIds.forEach((id, index) => {
    variables[`id${index}`] = id;
    aliases.push(`r${index}`);
  });

  const resp = await t.graphql<any>(
    "FetchPosReceiptsDetailsBatch",
    buildReceiptDetailsBatchQuery(transactionIds.length),
    variables,
    { allowPartialErrorPaths: aliases }
  );

  return transactionIds.map((id, index) => {
    const details = resp?.data?.[`r${index}`];
    return details ? mapReceiptDetails(details, id) : null;
  });
}

export async function getPromoDigest(
  t: AhTransport,
  options: {
    days?: number;
    minTimes?: number;
    limit?: number;
  } = {}
): Promise<PromoDigestResult> {
  const days = options.days || 90;
  const minTimes = options.minTimes || 2;
  const limit = options.limit || 20;

  const cutoff = Date.now() - days * 86400 * 1000;
  const receipts = (await listReceiptsInWindow(t, cutoff)).filter(
    (r) => new Date(r.transactionDate).getTime() >= cutoff
  );

  const receiptIds = receipts.map((r) => r.transactionId);
  const batches: string[][] = [];
  for (let i = 0; i < receiptIds.length; i += AH_DIGEST_DETAIL_BATCH_SIZE) {
    batches.push(receiptIds.slice(i, i + AH_DIGEST_DETAIL_BATCH_SIZE));
  }
  const detailsBatches = await mapWithConcurrency(
    batches,
    AH_DIGEST_BATCH_CONCURRENCY,
    async (batch) => {
      try {
        return await getReceiptDetailsBatch(t, batch);
      } catch {
        // A failed batch falls back to the per-receipt path so one transport
        // error cannot silently drop up to 20 receipts from the digest.
        const fallback: Array<Receipt | null> = [];
        for (const id of batch) {
          try {
            fallback.push(await getReceiptDetails(t, id));
          } catch {
            fallback.push(null);
          }
        }
        return fallback;
      }
    }
  );
  const detailsList = detailsBatches.flat();

  const itemCounts = new Map<string, { count: number; name: string }>();
  for (const details of detailsList) {
    if (!details) continue;
    for (const line of details.lines || []) {
      const key = line.description.trim().toLowerCase();
      if (!key || line.price <= 0) continue;
      const prev = itemCounts.get(key) || { count: 0, name: line.description };
      prev.count += 1;
      itemCounts.set(key, prev);
    }
  }

  const frequent = Array.from(itemCounts.values())
    .filter((x) => x.count >= minTimes)
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  // Each frequent item costs a catalog search: cap the scan so a long purchase
  // history cannot fan out into unbounded upstream traffic, but never search
  // fewer candidates than the caller's requested limit.
  const searchTargets = frequent.slice(
    0,
    Math.max(limit, AH_DIGEST_MAX_SEARCHES)
  );

  const searchCandidates = await mapWithConcurrency(
    searchTargets,
    DIGEST_CONCURRENCY,
    async (item): Promise<PromoDigestOffer | null> => {
      try {
        const searchRes = await searchProducts(t, {
          query: item.name,
          bonusOnly: true,
          size: 3,
        });
        const match = searchRes.products.find((p) => p.bonus);
        if (!match) return null;
        return {
          frequentItem: item.name,
          purchasedTimes: item.count,
          matchedProduct: match.title,
          currentPrice: match.price.now,
          regularPrice: match.price.was,
          discountType: match.discountType,
          bonusMechanism: match.bonusMechanism,
        };
      } catch {
        return null;
      }
    }
  );

  const digestResults = searchCandidates
    .filter((x): x is PromoDigestOffer => x !== null)
    .slice(0, limit);

  return {
    frequentProductsFound: frequent.length,
    currentOffersFound: digestResults.length,
    offers: digestResults,
  };
}
