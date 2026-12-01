import test from "node:test";
import assert from "node:assert/strict";

Object.assign(process.env, {
  MONGO_URI: "mongodb://localhost:27017/test",
  PAYNET_LOGIN: "test",
  PAYNET_PASSWORD: "test",
  BOT_TOKEN: "123456:test-token",
  ADMIN_IDS: "1",
  TG_GROUP_ID_MLBB: "-1",
  TG_GROUP_ID_PUBG: "-2",
  GW_API_KEY: "test",
});

const [{ default: Order }, { games }, { bot }, { refreshOrderNotification }] = await Promise.all([
  import("../src/models/order.model.js"),
  import("../src/config/products.js"),
  import("../src/services/telegram.service.js"),
  import("../src/modules/paynet/gamePaynet.controller.js"),
]);

test("o‘zgarmagan Telegram xabariga edit yuborilmaydi", async () => {
  const order = {
    _id: "test-order",
    game: "pubg",
    orderNumber: 1,
    quantity: "60",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    fields: { player_id: "52214852002" },
    telegramMessageId: 123,
    gwOrderId: "ord-1",
    gwStatus: "processing",
  };
  const originalFind = Order.findById;
  const originalUpdate = Order.updateOne;
  const originalEdit = bot.editMessageText;
  let edits = 0;
  let editedText;
  Order.findById = async () => order;
  Order.updateOne = async () => ({ acknowledged: true });
  bot.editMessageText = async (text) => { edits += 1; editedText = text; };
  try {
    await refreshOrderNotification(order, games.pubg);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(edits, 1);

    order.telegramMessageText = editedText;
    await refreshOrderNotification(order, games.pubg);
    assert.equal(edits, 1);
  } finally {
    Order.findById = originalFind;
    Order.updateOne = originalUpdate;
    bot.editMessageText = originalEdit;
  }
});
