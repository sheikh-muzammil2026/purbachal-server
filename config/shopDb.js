require("dotenv").config();
const { MongoClient, ServerApiVersion } = require("mongodb");
const dns = require("node:dns");

try {
  dns.setDefaultResultOrder("ipv4first");
} catch (_) {}

const SHOP_DB_NAME = "aimshop";

let cachedClient = null;
let cachedPromise = null;
let indexesEnsured = false;
let indexesPromise = null;

async function getShopClient() {
  if (cachedClient) {
    return cachedClient;
  }

  const uri = process.env.SHOP_MONGODB_URI;
  if (!uri) {
    throw new Error(
      "Missing SHOP_MONGODB_URI environment variable for AIM Shop database.",
    );
  }

  if (!cachedPromise) {
    const client = new MongoClient(uri, {
      serverApi: {
        version: ServerApiVersion.v1,
        strict: false,
        deprecationErrors: true,
      },
    });

    cachedPromise = client
      .connect()
      .then((connectedClient) => {
        cachedClient = connectedClient;
        return connectedClient;
      })
      .catch((err) => {
        cachedPromise = null;
        cachedClient = null;
        throw err;
      });
  }

  return cachedPromise;
}

async function ensureShopIndexes(db) {
  if (indexesEnsured) return;
  if (!indexesPromise) {
    indexesPromise = Promise.all([
      db
        .collection("shop_products")
        .createIndex(
          { code: 1 },
          { unique: true, sparse: true, name: "unique_shop_product_code" },
        ),
      db
        .collection("shop_products")
        .createIndex(
          { category: 1, isActive: 1 },
          { name: "idx_shop_products_category_active" },
        ),
      db
        .collection("shop_purchases")
        .createIndex(
          { purchaseNo: 1 },
          { unique: true, name: "unique_shop_purchase_no" },
        ),
      db
        .collection("shop_purchases")
        .createIndex(
          { date: -1, createdAt: -1 },
          { name: "idx_shop_purchases_date_created" },
        ),
      db
        .collection("shop_vouchers")
        .createIndex(
          { voucherNo: 1 },
          { unique: true, name: "unique_shop_voucher_no" },
        ),
      db
        .collection("shop_vouchers")
        .createIndex(
          { date: -1, createdAt: -1 },
          { name: "idx_shop_vouchers_date_created" },
        ),
      db
        .collection("shop_vouchers")
        .createIndex(
          { paymentStatus: 1, date: -1 },
          { name: "idx_shop_vouchers_status_date" },
        ),
      db
        .collection("shop_expenses")
        .createIndex(
          { date: -1, createdAt: -1 },
          { name: "idx_shop_expenses_date_created" },
        ),
    ])
      .then(() => {
        indexesEnsured = true;
      })
      .catch((err) => {
        indexesPromise = null;
        console.warn("AIM Shop index warning:", err?.message || err);
      });
  }
  await indexesPromise;
}

async function getShopDb() {
  const client = await getShopClient();
  const db = client.db(SHOP_DB_NAME);
  await ensureShopIndexes(db);
  return db;
}

module.exports = {
  SHOP_DB_NAME,
  getShopClient,
  getShopDb,
};
