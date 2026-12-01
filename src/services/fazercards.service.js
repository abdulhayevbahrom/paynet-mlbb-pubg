import axios from "axios";
import { env } from "../config/env.js";
import { isRateLimit, rateLimitDelay } from "../utils/rateLimit.js";

let rateLimitUntil = 0;
let validationCategory;
let validationCategoryExpiresAt = 0;
let validationCategoryRequest;

export function isFazerCardsRateLimited() {
  return Date.now() < rateLimitUntil;
}

export function fazerCardsRateLimitUntil() {
  return rateLimitUntil;
}

const client = axios.create({
  baseURL: env.fazercards.baseUrl,
  timeout: env.fazercards.timeoutMs,
  headers: { "X-API-Key": env.fazercards.apiKey, "Content-Type": "application/json" },
});

async function request(config) {
  if (!env.fazercards.apiKey) throw new Error("FAZERCARDS_API_KEY sozlanmagan");
  if (isFazerCardsRateLimited()) {
    const error = new Error("FazerCards request limitida kutish davom etmoqda");
    error.status = 429;
    error.retryAfterMs = rateLimitUntil - Date.now();
    throw error;
  }
  try {
    const { data } = await client.request(config);
    if (data?.ok === false) throw new Error(data.error || "FazerCards xatosi");
    return data;
  } catch (error) {
    if (error.response) {
      const detail = error.response.data;
      const wrapped = new Error(detail?.error || error.message);
      wrapped.status = error.response.status;
      wrapped.code = detail?.code;
      wrapped.retryAfter = error.response.headers?.get?.("retry-after") ?? error.response.headers?.["retry-after"];
      if (isRateLimit(wrapped)) {
        wrapped.retryAfterMs = rateLimitDelay(wrapped);
        rateLimitUntil = Math.max(rateLimitUntil, Date.now() + wrapped.retryAfterMs + 1000);
      }
      throw wrapped;
    }
    throw error;
  }
}

export async function getPubgOffers() {
  const products = [];
  let cursor;
  do {
    const { items = [], meta = {} } = await request({ method: "GET", url: "/topups", params: { limit: 50, ...(cursor ? { cursor } : {}) } });
    for (const category of items.filter((item) => /pubg mobile/i.test(item.name))) {
      const detail = await request({ method: "GET", url: "/topups/offers", params: { category_id: category.category_id } });
      for (const offer of detail.offers || []) {
        if (/\buc\b/i.test(offer.name)) products.push({
          id: `${category.category_id}|${offer.offer_id}`,
          productName: offer.name,
          categoryName: category.name,
          price: offer.price_usd,
        });
      }
    }
    cursor = meta.has_more ? meta.next_cursor : null;
  } while (cursor);
  return products;
}

export async function validatePubgId(playerId) {
  if (!validationCategory || Date.now() >= validationCategoryExpiresAt) {
    if (!validationCategoryRequest) {
      validationCategoryRequest = request({ method: "GET", url: "/topups/validate-id" })
        .then(({ items = [] }) => {
          const category = items.find((item) => /pubg mobile/i.test(item.name));
          if (!category) throw new Error("PUBG ID tekshirish mavjud emas");
          validationCategory = category.category_id;
          validationCategoryExpiresAt = Date.now() + 60 * 60 * 1000;
        })
        .finally(() => { validationCategoryRequest = null; });
    }
    await validationCategoryRequest;
  }
  return request({ method: "POST", url: "/topups/validate-id", data: { category_id: validationCategory, fields: { player_id: playerId } } });
}

export function createPubgOrder({ productId, playerId, transactionId }) {
  const [category_id, offer_id] = String(productId).split("|");
  if (!category_id || !offer_id) throw new Error("FazerCards paketi qayta tanlanishi kerak");
  return request({ method: "POST", url: "/topups/order", headers: { "Idempotency-Key": `paynet-pubg-${transactionId}` }, data: { category_id, offer_id, fields: { player_id: playerId } } });
}

export function getPubgOrder(orderId) {
  return request({ method: "GET", url: `/orders/${encodeURIComponent(orderId)}` });
}

export function getFazerBalance() {
  return request({ method: "GET", url: "/balance" });
}
