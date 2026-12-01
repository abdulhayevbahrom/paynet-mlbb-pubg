import Order from "../../models/order.model.js";
import { games } from "../../config/products.js";
import { paynetErrors } from "../../constants/paynetErrors.js";
import {
  notifyOrder,
  updateOrderNotification,
} from "../../services/telegram.service.js";
import { checkMlbbAccount } from "../../services/mlbb.service.js";
import { findActivePackage } from "../../services/package.service.js";
import { getNextSequence } from "../../services/counter.service.js";
import {
  createGwOrder,
  getGwOrder,
  verifyGwAccount,
  GwApiError,
} from "../../services/gw.service.js";
import { createPubgOrder, fazerCardsRateLimitUntil, getPubgOrder, validatePubgId } from "../../services/fazercards.service.js";
import { isRateLimit, rateLimitDelay } from "../../utils/rateLimit.js";
import {
  internalPaynetError,
  paynetError,
  paynetResult,
} from "../../utils/paynetResponse.js";
import {
  tashkentTimestamp,
  tashkentTransactionTimestamp,
} from "../../utils/time.js";

const gwOrderTrackers = new Map();
const statusQueue = [];
const GW_POLL_INTERVAL_MS = 30000;
const GW_POLL_MAX_ATTEMPTS = 120;
const STATUS_REQUEST_SPACING_MS = 12000;
let statusTimer;
let statusPolling = false;
let nextStatusRequestAt = 0;
let backgroundRateLimitUntil = 0;

function registerBackgroundRateLimit(error) {
  backgroundRateLimitUntil = Math.max(backgroundRateLimitUntil, Date.now() + rateLimitDelay(error) + 1000);
}

export function deferOrderStatusAfterRateLimit(order, game, error) {
  registerBackgroundRateLimit(error);
  trackGwOrder(order._id, game, 0, true);
}

export function ensureOrderStatusTracked(order, game) {
  trackGwOrder(order._id, game, 0, true);
}

export function isOrderStatusRateLimited() {
  return Date.now() < Math.max(backgroundRateLimitUntil, fazerCardsRateLimitUntil());
}

function providerTransactionId(order) {
  const providerTrnId = Number(order.providerTrnId);
  return Number.isInteger(providerTrnId) ? providerTrnId : order.orderNumber;
}

function validateGameFields(game, fields = {}) {
  if (game.key === "mlbb") {
    const { user_id: userId, zone_id: zoneId, product } = fields;

    if (!userId || !zoneId || !product) {
      return { ok: false, error: paynetErrors.invalidParams };
    }

    if (String(zoneId).startsWith("6")) {
      return {
        ok: false,
        error: { ...paynetErrors.validationFailed, message: "Zone ID 6 bilan boshlanmasin" },
      };
    }

    return {
      ok: true,
      identity: { userId: String(userId), zoneId: String(zoneId) },
      quantity: String(product),
    };
  }

  const { player_id: playerId, product } = fields;

  if (!playerId || !product) {
    return { ok: false, error: paynetErrors.invalidParams };
  }

  if (!String(playerId).startsWith("5")) {
    return {
      ok: false,
      error: { ...paynetErrors.invalidClient, message: "Player ID 5 bilan boshlansin" },
    };
  }

  return {
    ok: true,
    identity: { playerId: String(playerId) },
    quantity: String(product),
  };
}

async function enrichInformation(game, identity) {
  if (game.key === "pubg") {
    const account = await validatePubgId(identity.playerId);

    if (!account?.valid) {
      return null;
    }

    return {
      player_id: identity.playerId,
      player_name: account.player_name || "",
    };
  }

  const account = await checkMlbbAccount({
    userId: identity.userId,
    zoneId: identity.zoneId,
  });

  if (!account.exists) {
    return null;
  }

  return {
    name: account.username,
  };
}

function buildOrderMessage({ game, identity, quantity, order }) {
  const gateway = [
    `🔗 GW order: <code>${order.gwOrderId || "-"}</code>`,
    `⚙️ GW status: <b>${order.gwStatus || "-"}</b>`,
  ];

  if (game.key === "mlbb") {
    return [
      `📦 Order: <b>#${order.orderNumber}</b>`,
      `🆔 MLBB ID: <code>${identity.userId}</code>`,
      `🌐 Zone ID: <code>${identity.zoneId}</code>`,
      `💎 Miqdori: <b>${quantity}</b> ${game.quantityLabel}`,
      `💰 From: <b>Paynet</b>`,
      `📅 Sana: <i>${order.createdAt.toLocaleString()}</i>`,
      ...gateway,
    ];
  }

  return [
    `📦 Order: <b>#${order.orderNumber}</b>`,
    `🆔 Player ID: <code>${identity.playerId}</code>`,
    `🪙 Miqdori: <b>${quantity}</b> ${game.quantityLabel}`,
    `💰 From: <b>Paynet</b>`,
    `📅 Sana: <i>${order.createdAt.toLocaleString()}</i>`,
    ...gateway,
  ];
}

function identityFromOrder(order) {
  if (order.game === "mlbb") {
    return {
      userId: String(order.fields?.user_id || ""),
      zoneId: String(order.fields?.zone_id || ""),
    };
  }

  return { playerId: String(order.fields?.player_id || "") };
}

const notificationLocks = new Map();

export function refreshOrderNotification(order, game) {
  const key = String(order._id);
  const previous = notificationLocks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(async () => {
    const latest = await Order.findById(order._id);
    if (!latest) return;
    const lines = buildOrderMessage({
      game,
      identity: identityFromOrder(latest),
      quantity: latest.quantity,
      order: latest,
    });
    const text = lines.join("\n");

    if (!latest.telegramMessageId) {
      const message = await notifyOrder({ game: game.key, groupId: game.groupId, lines });
      if (message?.message_id) {
        await Order.updateOne(
          { _id: latest._id, telegramMessageId: { $exists: false } },
          { $set: { telegramMessageId: message.message_id, telegramMessageText: text } },
        );
      }
      return;
    }

    if (latest.telegramMessageText === text) return;

    await updateOrderNotification({
      game: game.key,
      groupId: game.groupId,
      messageId: latest.telegramMessageId,
      lines,
      onApplied: () => Order.updateOne(
        { _id: latest._id, telegramMessageId: latest.telegramMessageId },
        { $set: { telegramMessageText: text } },
      ),
    });
  });
  notificationLocks.set(key, current);
  current.finally(() => {
    if (notificationLocks.get(key) === current) notificationLocks.delete(key);
  }).catch(() => {});
  return current;
}

function localStatus(gwStatus) {
  if (gwStatus === "completed") return "success";
  if (["cancelled", "failed", "refunded"].includes(gwStatus)) return "failed";
  return "pending";
}

export async function applyGwResponse(order, response) {
  const incomingStatus = response?.order?.status || response?.status;
  if (localStatus(incomingStatus) === "pending") {
    const finalOrder = await Order.findOne({
      _id: order._id,
      status: { $in: ["success", "failed", "reversed"] },
    });
    if (finalOrder) {
      order.set(finalOrder.toObject());
      return order;
    }
  }
  order.gwOrderId = response?.order?.id || response?.orderId || order.gwOrderId;
  order.gwStatus = response?.order?.status || response?.status || order.gwStatus;
  order.gwError = response?.order?.fail_reason || response?.error || undefined;
  order.gwResponse = response;
  order.status = localStatus(response?.order?.status || response?.status);
  await order.save();
  return order;
}

function scheduleStatusWorker() {
  while (statusQueue.length && !gwOrderTrackers.has(statusQueue[0])) statusQueue.shift();
  if (statusPolling || !statusQueue.length) return;
  if (statusTimer) clearTimeout(statusTimer);
  const job = gwOrderTrackers.get(statusQueue[0]);
  const runAt = Math.max(job.notBefore, nextStatusRequestAt, backgroundRateLimitUntil, fazerCardsRateLimitUntil());
  statusTimer = setTimeout(processNextStatus, Math.max(0, runAt - Date.now()));
  statusTimer.unref?.();
}

async function processNextStatus() {
  statusTimer = undefined;
  const trackerKey = statusQueue.shift();
  const job = gwOrderTrackers.get(trackerKey);
  if (!job) return scheduleStatusWorker();
  const readyAt = Math.max(job.notBefore, nextStatusRequestAt, backgroundRateLimitUntil, fazerCardsRateLimitUntil());
  if (Date.now() < readyAt) {
    statusQueue.unshift(trackerKey);
    return scheduleStatusWorker();
  }

  statusPolling = true;
  job.inFlight = true;
  nextStatusRequestAt = Date.now() + STATUS_REQUEST_SPACING_MS;
  let retry = false;
  try {
    const order = await Order.findById(job.orderId);
    if (order?.status === "pending" && order.gwOrderId) {
      const response = await (job.game.key === "pubg" && /^ord-\d+$/.test(order.gwOrderId) ? getPubgOrder(order.gwOrderId) : getGwOrder(order.gwOrderId));
      await applyGwResponse(order, response);
      await refreshOrderNotification(order, job.game);
      if (order.status === "pending") {
        job.attempt += 1;
        retry = true;
      }
    }
  } catch (error) {
    if (isRateLimit(error)) {
      registerBackgroundRateLimit(error);
    } else {
      console.error(`GW ${job.game.key} background status error:`, error.message);
      job.attempt += 1;
    }
    retry = true;
  } finally {
    statusPolling = false;
    job.inFlight = false;
    if (retry && job.attempt < GW_POLL_MAX_ATTEMPTS) {
      job.notBefore = Date.now() + GW_POLL_INTERVAL_MS;
      statusQueue.push(trackerKey);
    } else {
      gwOrderTrackers.delete(trackerKey);
    }
    scheduleStatusWorker();
  }
}

function trackGwOrder(orderId, game, attempt = 0, urgent = false) {
  const trackerKey = String(orderId);
  const existing = gwOrderTrackers.get(trackerKey);
  if (existing) {
    if (urgent && !existing.inFlight) {
      existing.notBefore = Date.now();
      const index = statusQueue.indexOf(trackerKey);
      if (index >= 0) statusQueue.splice(index, 1);
      statusQueue.unshift(trackerKey);
      scheduleStatusWorker();
    }
    return;
  }
  if (attempt >= GW_POLL_MAX_ATTEMPTS) return;
  gwOrderTrackers.set(trackerKey, { orderId, game, attempt, notBefore: Date.now() + (urgent ? 0 : GW_POLL_INTERVAL_MS), inFlight: false });
  if (urgent) statusQueue.unshift(trackerKey);
  else statusQueue.push(trackerKey);
  if (!statusTimer) scheduleStatusWorker();
}

export async function resumeRecentPubgNotifications() {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const orders = await Order.find({
    game: "pubg",
    provider: "paynet",
    status: { $in: ["success", "failed"] },
    telegramMessageId: { $exists: true, $ne: null },
    updatedAt: { $gte: since },
  }).sort({ updatedAt: -1 }).limit(100);

  for (const order of orders) {
    await refreshOrderNotification(order, games.pubg);
  }
}

export async function resumePendingGwOrders(game) {
  const pendingOrders = await Order.find({
    provider: "paynet",
    game: game.key,
    status: "pending",
    gwOrderId: { $exists: true, $ne: "" },
  }).select("_id");

  for (const order of pendingOrders) {
    trackGwOrder(order._id, game);
  }
}

function gwPaynetError(error) {
  const message = error?.message || "Top-up provider xatosi";
  const validationCodes = new Set([
    "INVALID BODY",
    "INVALID REQUEST",
    "UNKNOWN PID",
    "INVALID PACK",
    "GAME DISABLED",
    "INVALID_PRODUCT",
    "PRODUCT_DISABLED",
  ]);

  if (validationCodes.has(error?.code) || validationCodes.has(message)) {
    return { ...paynetErrors.validationFailed, message };
  }

  if (message === "INSUFFICIENT BALANCE") {
    return { ...paynetErrors.internalError, message: "Top-up balansida mablag' yetarli emas" };
  }

  return { ...paynetErrors.internalError, message };
}

export function createGamePaynetController(game) {
  return {
    async getInformation(req, res) {
      const { id, params } = req.body;

      try {
        if (!params || typeof params !== "object") {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        if (params.serviceId !== game.serviceId) {
          return res.json(paynetError(id, paynetErrors.invalidService));
        }

        const validated = validateGameFields(game, params.fields);
        if (!validated.ok) {
          return res.json(paynetError(id, validated.error));
        }

        const selectedPackage = await findActivePackage({
          game: game.key,
          quantity: validated.quantity,
        });
        if (!selectedPackage) {
          return res.json(paynetError(id, paynetErrors.invalidQuantity));
        }

        if (!selectedPackage.gwPid || (game.key === "pubg" && !selectedPackage.gwPid.includes("|"))) {
          return res.json(
            paynetError(id, {
              ...paynetErrors.invalidQuantity,
              message: game.key === "pubg" ? "FazerCards paketini admin botda qayta tanlang" : "Paket uchun GW PID sozlanmagan",
            }),
          );
        }

        const fields = await enrichInformation(game, validated.identity);
        if (!fields) {
          return res.json(
            paynetError(id, {
              ...paynetErrors.invalidClient,
              message: "Mijoz ma'lumotlari topilmadi",
            }),
          );
        }

        return res.json(
          paynetResult(id, {
            status: "0",
            timestamp: tashkentTimestamp(),
            fields: {
              ...fields,
              amount: selectedPackage.price,
            },
          }),
        );
      } catch (error) {
        if (!isRateLimit(error)) console.error(`Paynet ${game.key} GetInformation error:`, error);
        return res.json(internalPaynetError(id));
      }
    },

    async performTransaction(req, res) {
      const { id, params } = req.body;

      try {
        if (!params || typeof params !== "object") {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        const transactionId = params?.transactionId;
        const amount = Number(params?.amount);

        if (params.serviceId !== game.serviceId) {
          return res.json(paynetError(id, paynetErrors.invalidService));
        }

        if (!transactionId || !amount) {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        const validated = validateGameFields(game, params.fields);
        if (!validated.ok) {
          return res.json(paynetError(id, validated.error));
        }

        const selectedPackage = await findActivePackage({
          game: game.key,
          quantity: validated.quantity,
        });
        if (!selectedPackage) {
          return res.json(paynetError(id, paynetErrors.invalidQuantity));
        }

        if (!selectedPackage.gwPid || (game.key === "pubg" && !selectedPackage.gwPid.includes("|"))) {
          return res.json(
            paynetError(id, {
              ...paynetErrors.invalidQuantity,
              message: game.key === "pubg" ? "FazerCards paketini admin botda qayta tanlang" : "Paket uchun GW PID sozlanmagan",
            }),
          );
        }

        if (Number.isNaN(amount) || amount !== selectedPackage.price * 100) {
          return res.json(paynetError(id, paynetErrors.invalidAmount));
        }

        let order = await Order.findOne({ transId: transactionId });
        if (order && (
          order.game !== game.key
          || order.quantity !== validated.quantity
          || order.amountInTiyin !== amount
        )) {
          return res.json(paynetError(id, paynetErrors.transactionExists));
        }

        if (order && (order.status !== "pending" || order.gwOrderId)) {
          return res.json(paynetError(id, paynetErrors.transactionExists));
        }

        if (!order) {
          const orderNumber = await getNextSequence("order");
          order = await Order.create({
            provider: "paynet",
            game: game.key,
            orderNumber,
            transId: transactionId,
            quantity: validated.quantity,
            priceAmount: selectedPackage.price,
            amountInTiyin: amount,
            status: "pending",
            fields: game.key === "pubg"
              ? {
                  player_id: validated.identity.playerId,
                  product: validated.quantity,
                }
              : params.fields,
          });
        }

        let gwResponse;

        try {
          gwResponse = game.key === "pubg"
            ? await createPubgOrder({ productId: selectedPackage.gwPid, playerId: validated.identity.playerId, transactionId: String(transactionId) })
            : await createGwOrder({ pid: selectedPackage.gwPid, trxid: String(transactionId), game: game.key, identity: validated.identity });
          await applyGwResponse(order, gwResponse);
        } catch (error) {
          // A timeout/network failure is ambiguous: GW may already have accepted
          // the idempotent trxid. Keep it pending so the same Paynet request can retry.
          const definitiveFailure = Boolean(error.status) && !isRateLimit(error);
          order.status = definitiveFailure ? "failed" : "pending";
          order.gwStatus = definitiveFailure ? "cancelled" : "processing";
          order.gwError = error.message;
          order.gwResponse = error.response;
          await order.save();

          if (!isRateLimit(error)) console.error(`GW ${game.key} create order error:`, error);
          return res.json(paynetError(id, gwPaynetError(error)));
        }

        if (order.status === "failed") {
          return res.json(
            paynetError(id, gwPaynetError({
              message: gwResponse?.error || "Top-up bekor qilindi",
              code: gwResponse?.code,
            })),
          );
        }

        await refreshOrderNotification(order, game);

        if (order.status === "pending") {
          trackGwOrder(order._id, game);
        }

        return res.json(
          paynetResult(id, {
            timestamp: tashkentTimestamp(),
            providerTrnId: providerTransactionId(order),
            fields: {
              price: amount,
              message: "To'lov muvaffaqiyatli amalga oshirildi",
            },
          }),
        );
      } catch (error) {
        console.error(`Paynet ${game.key} PerformTransaction error:`, error);
        return res.json(internalPaynetError(id));
      }
    },

    async checkTransaction(req, res) {
      const { id, params } = req.body;

      try {
        if (!params || typeof params !== "object") {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        if (params.serviceId !== game.serviceId) {
          return res.json(paynetError(id, paynetErrors.invalidService));
        }

        const transactionId = params?.transactionId;

        if (!transactionId) {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        const order = await Order.findOne({
          transId: transactionId,
          game: game.key,
          provider: "paynet",
        });

        if (!order) {
          return res.json(paynetError(id, paynetErrors.transactionNotFound));
        }

        if (order.status === "pending" && order.gwOrderId && game.key === "pubg") {
          ensureOrderStatusTracked(order, game);
        } else if (order.status === "pending" && order.gwOrderId && !isOrderStatusRateLimited()) {
          try {
            const gwResponse = await (game.key === "pubg" && /^ord-\d+$/.test(order.gwOrderId) ? getPubgOrder(order.gwOrderId) : getGwOrder(order.gwOrderId));
            await applyGwResponse(order, gwResponse);
            await refreshOrderNotification(order, game);
          } catch (error) {
            if (isRateLimit(error)) {
              deferOrderStatusAfterRateLimit(order, game, error);
            } else {
              console.error(`GW ${game.key} status error:`, error);
            }

            if (error instanceof GwApiError && error.status === 404) {
              order.status = "failed";
              order.gwStatus = "cancelled";
              order.gwError = error.message;
              await order.save();
            }
          }
        }

        if (order.status === "failed" || order.status === "reversed") {
          return res.json(paynetError(id, paynetErrors.transactionCanceled));
        }

        return res.json(
          paynetResult(id, {
            transactionState: 1,
            timestamp: tashkentTransactionTimestamp(order.updatedAt),
            providerTrnId: providerTransactionId(order),
          }),
        );
      } catch (error) {
        console.error(`Paynet ${game.key} CheckTransaction error:`, error);
        return res.json(internalPaynetError(id));
      }
    },

    async getStatement(req, res) {
      const { id, params } = req.body;

      try {
        if (!params || typeof params !== "object") {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        const { dateFrom, dateTo, serviceId } = params ?? {};

        if (!dateFrom || !dateTo || !serviceId) {
          return res.json(paynetError(id, paynetErrors.invalidParams));
        }

        if (serviceId !== game.serviceId) {
          return res.json(paynetError(id, paynetErrors.invalidService));
        }

        const orders = await Order.find({
          game: game.key,
          provider: "paynet",
          status: { $in: ["pending", "success"] },
          createdAt: {
            $gte: new Date(dateFrom),
            $lte: new Date(dateTo),
          },
        }).sort({ createdAt: 1 });

        return res.json(
          paynetResult(id, {
            statements: orders.map((order) => ({
              transactionId: order.transId,
              amount: order.amountInTiyin,
              providerTrnId: providerTransactionId(order),
              timestamp: tashkentTimestamp(order.updatedAt),
            })),
          }),
        );
      } catch (error) {
        console.error(`Paynet ${game.key} GetStatement error:`, error);
        return res.json(internalPaynetError(id));
      }
    },
  };
}
