const express = require("express");
const { ObjectId } = require("mongodb");
const { getShopDb, SHOP_DB_NAME } = require("../config/shopDb");
const { requireRolesOrPermissions } = require("../middleware/authMiddleware");

const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const round2 = (val) =>
  Math.round(((Number(val) || 0) + Number.EPSILON) * 100) / 100;

function formatProduct(doc) {
  if (!doc) return null;
  const currentStock = Number(doc.currentStock) || 0;
  const lowStockAlert =
    doc.lowStockAlert !== undefined && doc.lowStockAlert !== null
      ? Number(doc.lowStockAlert)
      : 5;

  return {
    ...doc,
    _id: String(doc._id),
    code: doc.code || "",
    category: doc.category || "Other",
    unit: doc.unit || "pcs",
    buyPrice: Number(doc.buyPrice) || 0,
    sellPrice: Number(doc.sellPrice) || 0,
    currentStock,
    lowStockAlert,
    isActive: doc.isActive !== false,
    isLowStock: currentStock <= lowStockAlert,
  };
}

async function getNextPurchaseNo(db) {
  const counters = db.collection("shop_counters");
  const result = await counters.findOneAndUpdate(
    { _id: "purchase_no" },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  const seq = Number(result?.seq || result?.value?.seq || 1);
  return `PUR-${1000 + seq}`;
}

async function getNextVoucherNo(db) {
  const counters = db.collection("shop_counters");
  const result = await counters.findOneAndUpdate(
    { _id: "voucher_no" },
    { $inc: { seq: 1 } },
    { upsert: true, returnDocument: "after" },
  );
  const seq = Number(result?.seq || result?.value?.seq || 1);
  return `SHP-${1000 + seq}`;
}

function formatVoucher(doc) {
  if (!doc) return null;
  return {
    ...doc,
    _id: String(doc._id),
    buyerName: doc.buyerName || "",
    buyerType: doc.buyerType || "other",
    buyerPhone: doc.buyerPhone || "",
    subtotal: Number(doc.subtotal) || 0,
    discount: Number(doc.discount) || 0,
    totalAmount: Number(doc.totalAmount) || 0,
    paidAmount: Number(doc.paidAmount) || 0,
    dueAmount: Number(doc.dueAmount) || 0,
    paymentStatus: doc.paymentStatus || "paid",
    note: doc.note || "",
  };
}

function formatExpense(doc) {
  if (!doc) return null;
  return {
    ...doc,
    _id: String(doc._id),
    title: doc.title || "",
    amount: Number(doc.amount) || 0,
    category: doc.category || "Other",
    note: doc.note || "",
    recordedBy: doc.recordedBy || "",
  };
}

function getDhakaTodayYmd(baseDate = new Date()) {
  const dhakaMs = baseDate.getTime() + 6 * 60 * 60 * 1000;
  return new Date(dhakaMs).toISOString().slice(0, 10);
}

function getCurrentMonthRangeYmd(baseDate = new Date()) {
  const todayYmd = getDhakaTodayYmd(baseDate);
  const [yStr, mStr] = todayYmd.split("-");
  const year = Number(yStr);
  const month = Number(mStr);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    todayYmd,
    fromYmd: `${yStr}-${mStr}-01`,
    toYmd: `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`,
  };
}

function buildDateRangeMatch(fromStr, toStr, defaultToCurrentMonth = false) {
  let cleanFrom = String(fromStr || "").trim();
  let cleanTo = String(toStr || "").trim();

  if (defaultToCurrentMonth && !cleanFrom && !cleanTo) {
    const def = getCurrentMonthRangeYmd();
    cleanFrom = def.fromYmd;
    cleanTo = def.toYmd;
  }

  const dateQuery = {};
  if (cleanFrom) {
    const fromDate = new Date(`${cleanFrom}T00:00:00.000Z`);
    if (!Number.isNaN(fromDate.getTime())) {
      dateQuery.$gte = fromDate;
    }
  }
  if (cleanTo) {
    const toDate = new Date(`${cleanTo}T23:59:59.999Z`);
    if (!Number.isNaN(toDate.getTime())) {
      dateQuery.$lte = toDate;
    }
  }

  return {
    fromYmd: cleanFrom,
    toYmd: cleanTo,
    match: Object.keys(dateQuery).length > 0 ? { date: dateQuery } : {},
  };
}

function createShopRoutes(authHelpers = {}) {
  const router = express.Router();
  const resolveAuthUser = authHelpers.getAuthUser || (async () => null);

  const baseShopGuard = requireRolesOrPermissions(resolveAuthUser, {
    roles: [],
    permissions: ["shop_access"],
  });

  const shopGuard = (req, res, next) => {
    baseShopGuard(req, res, (err) => {
      if (err) return next(err);
      if (req.authUser?.isBanned) {
        return res.status(403).json({
          success: false,
          message: "আপনার অ্যাকাউন্টটি স্থগিত করা হয়েছে।",
        });
      }
      return next();
    });
  };

  // Protect every /api/shop/* route (admin/superadmin or explicit `shop_access`)
  router.use("/api/shop", shopGuard);

  // Health check for separate AIM Shop MongoDB Atlas database (`aimshop`)
  router.get("/api/shop/health", async (req, res) => {
    try {
      const db = await getShopDb();
      await db.command({ ping: 1 });
      return res.json({ ok: true, db: SHOP_DB_NAME });
    } catch (error) {
      console.error("AIM Shop DB health check failed:", error);
      return res.status(500).json({
        ok: false,
        db: SHOP_DB_NAME,
        error: error?.message || "Failed to connect to AIM Shop database",
      });
    }
  });

  // =========================================================================
  // 1. PRODUCTS (`shop_products`)
  // =========================================================================

  // GET /api/shop/products — list products with optional ?search=, ?category=, ?activeOnly=true
  router.get("/api/shop/products", async (req, res) => {
    try {
      const db = await getShopDb();
      const productsCol = db.collection("shop_products");

      const filter = {};
      const search = String(req.query.search || "").trim();
      const category = String(req.query.category || "").trim();
      const activeOnly = String(req.query.activeOnly || "").toLowerCase() === "true";

      if (activeOnly) {
        filter.isActive = { $ne: false };
      }

      if (category && category.toLowerCase() !== "all") {
        filter.category = {
          $regex: new RegExp(`^${escapeRegex(category)}$`, "i"),
        };
      }

      if (search) {
        const regex = new RegExp(escapeRegex(search), "i");
        filter.$or = [{ name: regex }, { code: regex }, { category: regex }];
      }

      const docs = await productsCol
        .find(filter)
        .sort({ isActive: -1, name: 1, createdAt: -1 })
        .toArray();

      return res.json({
        success: true,
        data: docs.map(formatProduct),
      });
    } catch (error) {
      console.error("GET /api/shop/products error:", error);
      return res.status(500).json({
        success: false,
        message: "পণ্যের তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // POST /api/shop/products — create a new product
  router.post("/api/shop/products", async (req, res) => {
    try {
      const body = req.body || {};
      const name = String(body.name || "").trim();
      if (!name) {
        return res.status(400).json({
          success: false,
          message: "পণ্যের নাম প্রদান করা বাধ্যতামূলক।",
        });
      }

      const sellPrice = Number(body.sellPrice);
      if (
        body.sellPrice === undefined ||
        body.sellPrice === null ||
        body.sellPrice === "" ||
        !Number.isFinite(sellPrice) ||
        sellPrice < 0
      ) {
        return res.status(400).json({
          success: false,
          message: "বৈধ বিক্রয় মূল্য (Sell Price) প্রদান করুন।",
        });
      }

      const buyPrice =
        body.buyPrice !== undefined && body.buyPrice !== ""
          ? Number(body.buyPrice)
          : 0;
      if (!Number.isFinite(buyPrice) || buyPrice < 0) {
        return res.status(400).json({
          success: false,
          message: "বৈধ ক্রয় মূল্য (Buy Price) প্রদান করুন।",
        });
      }

      const currentStock =
        body.currentStock !== undefined && body.currentStock !== ""
          ? Number(body.currentStock)
          : 0;
      if (!Number.isFinite(currentStock) || currentStock < 0) {
        return res.status(400).json({
          success: false,
          message: "বৈধ প্রারম্ভিক স্টক পরিমাণ প্রদান করুন।",
        });
      }

      const lowStockAlert =
        body.lowStockAlert !== undefined && body.lowStockAlert !== ""
          ? Number(body.lowStockAlert)
          : 5;
      if (!Number.isFinite(lowStockAlert) || lowStockAlert < 0) {
        return res.status(400).json({
          success: false,
          message: "বৈধ লো-স্টক অ্যালার্ট সংখ্যা প্রদান করুন।",
        });
      }

      const rawCode = String(body.code ?? body.sku ?? "").trim();
      const category = String(body.category || "Other").trim() || "Other";
      const unit = String(body.unit || "pcs").trim() || "pcs";
      const isActive = body.isActive !== undefined ? Boolean(body.isActive) : true;
      const now = new Date();

      const newDoc = {
        name,
        category,
        unit,
        buyPrice: round2(buyPrice),
        sellPrice: round2(sellPrice),
        currentStock,
        lowStockAlert,
        isActive,
        createdAt: now,
        updatedAt: now,
      };
      if (rawCode) {
        newDoc.code = rawCode;
      }

      const db = await getShopDb();
      const productsCol = db.collection("shop_products");
      const insertResult = await productsCol.insertOne(newDoc);

      return res.status(201).json({
        success: true,
        message: "নতুন পণ্য সফলভাবে যোগ করা হয়েছে।",
        data: formatProduct({ ...newDoc, _id: insertResult.insertedId }),
      });
    } catch (error) {
      if (error?.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "এই কোড / SKU দিয়ে ইতিমধ্যেই একটি পণ্য সংরক্ষিত আছে।",
        });
      }
      console.error("POST /api/shop/products error:", error);
      return res.status(500).json({
        success: false,
        message: "পণ্য সংরক্ষণ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // PATCH /api/shop/products/:id — update product details (does NOT overwrite currentStock)
  router.patch("/api/shop/products/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অবৈধ পণ্যের আইডি।",
        });
      }

      const body = req.body || {};
      const $set = { updatedAt: new Date() };
      const $unset = {};

      if (body.name !== undefined) {
        const name = String(body.name || "").trim();
        if (!name) {
          return res.status(400).json({
            success: false,
            message: "পণ্যের নাম খালি রাখা যাবে না।",
          });
        }
        $set.name = name;
      }

      if (body.code !== undefined || body.sku !== undefined) {
        const rawCode = String(body.code ?? body.sku ?? "").trim();
        if (rawCode) {
          $set.code = rawCode;
        } else {
          $unset.code = "";
        }
      }

      if (body.category !== undefined) {
        $set.category = String(body.category || "Other").trim() || "Other";
      }

      if (body.unit !== undefined) {
        $set.unit = String(body.unit || "pcs").trim() || "pcs";
      }

      if (body.buyPrice !== undefined && body.buyPrice !== "") {
        const buyPrice = Number(body.buyPrice);
        if (!Number.isFinite(buyPrice) || buyPrice < 0) {
          return res.status(400).json({
            success: false,
            message: "বৈধ ক্রয় মূল্য (Buy Price) প্রদান করুন।",
          });
        }
        $set.buyPrice = round2(buyPrice);
      }

      if (body.sellPrice !== undefined && body.sellPrice !== "") {
        const sellPrice = Number(body.sellPrice);
        if (!Number.isFinite(sellPrice) || sellPrice < 0) {
          return res.status(400).json({
            success: false,
            message: "বৈধ বিক্রয় মূল্য (Sell Price) প্রদান করুন।",
          });
        }
        $set.sellPrice = round2(sellPrice);
      }

      if (body.lowStockAlert !== undefined && body.lowStockAlert !== "") {
        const lowStockAlert = Number(body.lowStockAlert);
        if (!Number.isFinite(lowStockAlert) || lowStockAlert < 0) {
          return res.status(400).json({
            success: false,
            message: "বৈধ লো-স্টক অ্যালার্ট সংখ্যা প্রদান করুন।",
          });
        }
        $set.lowStockAlert = lowStockAlert;
      }

      if (body.isActive !== undefined) {
        $set.isActive = Boolean(body.isActive);
      }

      const updateOps = { $set };
      if (Object.keys($unset).length > 0) {
        updateOps.$unset = $unset;
      }

      const db = await getShopDb();
      const productsCol = db.collection("shop_products");
      const updated = await productsCol.findOneAndUpdate(
        { _id: new ObjectId(id) },
        updateOps,
        { returnDocument: "after" },
      );

      const doc = updated?.value !== undefined ? updated.value : updated;
      if (!doc) {
        return res.status(404).json({
          success: false,
          message: "পণ্যটি খুঁজে পাওয়া যায়নি।",
        });
      }

      return res.json({
        success: true,
        message: "পণ্যের তথ্য সফলভাবে আপডেট করা হয়েছে।",
        data: formatProduct(doc),
      });
    } catch (error) {
      if (error?.code === 11000) {
        return res.status(409).json({
          success: false,
          message: "এই কোড / SKU দিয়ে ইতিমধ্যেই অন্য একটি পণ্য সংরক্ষিত আছে।",
        });
      }
      console.error("PATCH /api/shop/products/:id error:", error);
      return res.status(500).json({
        success: false,
        message: "পণ্যের তথ্য আপডেট করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // DELETE /api/shop/products/:id — soft-delete if stock/purchase history exists, else hard-delete
  router.delete("/api/shop/products/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অবৈধ পণ্যের আইডি।",
        });
      }

      const db = await getShopDb();
      const productsCol = db.collection("shop_products");
      const purchasesCol = db.collection("shop_purchases");
      const vouchersCol = db.collection("shop_vouchers");
      const objectId = new ObjectId(id);

      const existing = await productsCol.findOne({ _id: objectId });
      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "পণ্যটি খুঁজে পাওয়া যায়নি।",
        });
      }

      const [purchaseRef, voucherRef] = await Promise.all([
        purchasesCol.findOne(
          { "items.productId": { $in: [id, objectId] } },
          { projection: { _id: 1 } },
        ),
        vouchersCol.findOne(
          { "items.productId": { $in: [id, objectId] } },
          { projection: { _id: 1 } },
        ),
      ]);
      const hasHistory = Boolean(purchaseRef || voucherRef);
      const hasStock = (Number(existing.currentStock) || 0) > 0;

      if (hasHistory || hasStock) {
        const updated = await productsCol.findOneAndUpdate(
          { _id: objectId },
          { $set: { isActive: false, updatedAt: new Date() } },
          { returnDocument: "after" },
        );
        const doc = updated?.value !== undefined ? updated.value : updated;
        return res.json({
          success: true,
          softDeleted: true,
          deleted: false,
          message:
            "স্টক বা ক্রয় ইতিহাস থাকায় পণ্যটি মুছে ফেলা হয়নি; নিষ্ক্রিয় (Inactive) করা হয়েছে।",
          data: formatProduct(doc),
        });
      }

      await productsCol.deleteOne({ _id: objectId });
      return res.json({
        success: true,
        softDeleted: false,
        deleted: true,
        message: "পণ্যটি সফলভাবে মুছে ফেলা হয়েছে।",
      });
    } catch (error) {
      console.error("DELETE /api/shop/products/:id error:", error);
      return res.status(500).json({
        success: false,
        message: "পণ্য মুছে ফেলতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // =========================================================================
  // 2. STOCK IN / PURCHASES (`shop_purchases`)
  // =========================================================================

  // GET /api/shop/stock-in — list Stock In records (newest first, optional ?from=&to=)
  router.get("/api/shop/stock-in", async (req, res) => {
    try {
      const db = await getShopDb();
      const purchasesCol = db.collection("shop_purchases");

      const filter = {};
      const fromStr = String(req.query.from || "").trim();
      const toStr = String(req.query.to || "").trim();

      if (fromStr || toStr) {
        const dateQuery = {};
        if (fromStr) {
          const fromDate = new Date(`${fromStr}T00:00:00.000Z`);
          if (!Number.isNaN(fromDate.getTime())) {
            dateQuery.$gte = fromDate;
          }
        }
        if (toStr) {
          const toDate = new Date(`${toStr}T23:59:59.999Z`);
          if (!Number.isNaN(toDate.getTime())) {
            dateQuery.$lte = toDate;
          }
        }
        if (Object.keys(dateQuery).length > 0) {
          filter.date = dateQuery;
        }
      }

      const rawLimit = Number(req.query.limit);
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, 200)
          : 100;

      const docs = await purchasesCol
        .find(filter)
        .sort({ date: -1, createdAt: -1 })
        .limit(limit)
        .toArray();

      const formatted = docs.map((doc) => ({
        ...doc,
        _id: String(doc._id),
      }));

      return res.json({
        success: true,
        data: formatted,
      });
    } catch (error) {
      console.error("GET /api/shop/stock-in error:", error);
      return res.status(500).json({
        success: false,
        message: "স্টক-ইন ইতিহাস লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // POST /api/shop/stock-in — record a Stock In purchase and atomically $inc stock
  router.post("/api/shop/stock-in", async (req, res) => {
    try {
      const body = req.body || {};
      const rawItems = Array.isArray(body.items) ? body.items : [];

      if (rawItems.length === 0) {
        return res.status(400).json({
          success: false,
          message: "কমপক্ষে একটি পণ্য নির্বাচন করুন।",
        });
      }

      const parsedDate = body.date ? new Date(body.date) : new Date();
      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: "বৈধ তারিখ প্রদান করুন।",
        });
      }

      // Validate every item before touching DB
      const validatedRows = [];
      const uniqueIds = new Set();

      for (let i = 0; i < rawItems.length; i += 1) {
        const row = rawItems[i] || {};
        const productId = String(row.productId || "").trim();
        const qty = Number(row.qty);
        const buyPrice = Number(row.buyPrice);

        if (!ObjectId.isValid(productId)) {
          return res.status(400).json({
            success: false,
            message: `সারি #${i + 1}: বৈধ পণ্য নির্বাচন করুন।`,
          });
        }
        if (!Number.isFinite(qty) || qty <= 0) {
          return res.status(400).json({
            success: false,
            message: `সারি #${i + 1}: পরিমাণ (Qty) অবশ্যই ০-এর বেশি হতে হবে।`,
          });
        }
        if (!Number.isFinite(buyPrice) || buyPrice < 0) {
          return res.status(400).json({
            success: false,
            message: `সারি #${i + 1}: বৈধ ক্রয় মূল্য (Buy Price) প্রদান করুন।`,
          });
        }

        uniqueIds.add(productId);
        validatedRows.push({
          productId,
          qty,
          buyPrice: round2(buyPrice),
        });
      }

      const db = await getShopDb();
      const productsCol = db.collection("shop_products");
      const purchasesCol = db.collection("shop_purchases");

      const objectIds = Array.from(uniqueIds).map((id) => new ObjectId(id));
      const existingProducts = await productsCol
        .find({ _id: { $in: objectIds } })
        .toArray();
      const productMap = new Map(
        existingProducts.map((p) => [String(p._id), p]),
      );

      for (const row of validatedRows) {
        if (!productMap.has(row.productId)) {
          return res.status(404).json({
            success: false,
            message: "নির্বাচিত একটি পণ্য ডাটাবেজে খুঁজে পাওয়া যায়নি।",
          });
        }
      }

      // Server-side subtotal & totalCost calculation
      let totalCost = 0;
      const items = validatedRows.map((row) => {
        const prod = productMap.get(row.productId);
        const subtotal = round2(row.qty * row.buyPrice);
        totalCost = round2(totalCost + subtotal);
        return {
          productId: row.productId,
          productName: prod.name,
          qty: row.qty,
          buyPrice: row.buyPrice,
          subtotal,
        };
      });

      const now = new Date();
      const purchaseNo = await getNextPurchaseNo(db);
      const supplierName = String(body.supplierName || "").trim();
      const note = String(body.note || "").trim();
      const recordedBy =
        req.authUser?.name ||
        req.authUser?.email ||
        req.authUser?.id ||
        "Admin";

      const purchaseDoc = {
        purchaseNo,
        date: parsedDate,
        supplierName,
        note,
        items,
        totalCost,
        recordedBy,
        createdAt: now,
      };

      const insertResult = await purchasesCol.insertOne(purchaseDoc);

      // Atomically increment currentStock & update buyPrice + updatedAt on each product
      const bulkOps = items.map((item) => ({
        updateOne: {
          filter: { _id: new ObjectId(item.productId) },
          update: {
            $inc: { currentStock: item.qty },
            $set: { buyPrice: item.buyPrice, updatedAt: now },
          },
        },
      }));

      if (bulkOps.length > 0) {
        await productsCol.bulkWrite(bulkOps, { ordered: true });
      }

      return res.status(201).json({
        success: true,
        message: `স্টক-ইন (${purchaseNo}) সফলভাবে সংরক্ষণ এবং স্টক আপডেট করা হয়েছে।`,
        data: {
          ...purchaseDoc,
          _id: String(insertResult.insertedId),
        },
      });
    } catch (error) {
      console.error("POST /api/shop/stock-in error:", error);
      return res.status(500).json({
        success: false,
        message: "স্টক-ইন সংরক্ষণ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // =========================================================================
  // 3. SALES / VOUCHERS (`shop_vouchers`)
  // =========================================================================

  // GET /api/shop/vouchers — list vouchers (newest first; ?search=, ?from=, ?to=, ?status=)
  router.get("/api/shop/vouchers", async (req, res) => {
    try {
      const db = await getShopDb();
      const vouchersCol = db.collection("shop_vouchers");

      const filter = {};
      const search = String(req.query.search || "").trim();
      const status = String(req.query.status || "").trim().toLowerCase();
      const fromStr = String(req.query.from || "").trim();
      const toStr = String(req.query.to || "").trim();

      if (search) {
        const regex = new RegExp(escapeRegex(search), "i");
        filter.$or = [
          { voucherNo: regex },
          { buyerName: regex },
          { buyerPhone: regex },
        ];
      }

      if (status && ["paid", "partial", "due"].includes(status)) {
        filter.paymentStatus = status;
      }

      if (fromStr || toStr) {
        const dateQuery = {};
        if (fromStr) {
          const fromDate = new Date(`${fromStr}T00:00:00.000Z`);
          if (!Number.isNaN(fromDate.getTime())) {
            dateQuery.$gte = fromDate;
          }
        }
        if (toStr) {
          const toDate = new Date(`${toStr}T23:59:59.999Z`);
          if (!Number.isNaN(toDate.getTime())) {
            dateQuery.$lte = toDate;
          }
        }
        if (Object.keys(dateQuery).length > 0) {
          filter.date = dateQuery;
        }
      }

      const rawLimit = Number(req.query.limit);
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, 200)
          : 100;

      const docs = await vouchersCol
        .find(filter)
        .sort({ date: -1, createdAt: -1 })
        .limit(limit)
        .toArray();

      return res.json({
        success: true,
        data: docs.map(formatVoucher),
      });
    } catch (error) {
      console.error("GET /api/shop/vouchers error:", error);
      return res.status(500).json({
        success: false,
        message: "ভাউচার তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // GET /api/shop/vouchers/:id — single voucher details
  router.get("/api/shop/vouchers/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const db = await getShopDb();
      const vouchersCol = db.collection("shop_vouchers");

      const query = ObjectId.isValid(id)
        ? { $or: [{ _id: new ObjectId(id) }, { voucherNo: id }] }
        : { voucherNo: id };

      const doc = await vouchersCol.findOne(query);
      if (!doc) {
        return res.status(404).json({
          success: false,
          message: "ভাউচারটি খুঁজে পাওয়া যায়নি।",
        });
      }

      return res.json({
        success: true,
        data: formatVoucher(doc),
      });
    } catch (error) {
      console.error("GET /api/shop/vouchers/:id error:", error);
      return res.status(500).json({
        success: false,
        message: "ভাউচার তথ্য লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // POST /api/shop/vouchers — create sale voucher, snapshot buyPriceAtSale, decrement stock
  router.post("/api/shop/vouchers", async (req, res) => {
    try {
      const body = req.body || {};
      const rawItems = Array.isArray(body.items) ? body.items : [];

      if (rawItems.length === 0) {
        return res.status(400).json({
          success: false,
          message: "কমপক্ষে একটি পণ্য নির্বাচন করুন।",
        });
      }

      const parsedDate = body.date ? new Date(body.date) : new Date();
      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: "বৈধ তারিখ প্রদান করুন।",
        });
      }

      const rawBuyerType = String(body.buyerType || "other")
        .trim()
        .toLowerCase();
      const buyerType = ["student", "teacher", "other"].includes(rawBuyerType)
        ? rawBuyerType
        : "other";
      const buyerName = String(body.buyerName || "").trim();
      const buyerPhone = String(body.buyerPhone || "").trim();
      const note = String(body.note || "").trim();

      // Validate rows and aggregate requested qty per productId
      const validatedRows = [];
      const requestedQtyMap = new Map();

      for (let i = 0; i < rawItems.length; i += 1) {
        const row = rawItems[i] || {};
        const productId = String(row.productId || "").trim();
        const qty = Number(row.qty);
        const sellPrice = Number(row.sellPrice);

        if (!ObjectId.isValid(productId)) {
          return res.status(400).json({
            success: false,
            message: `সারি #${i + 1}: বৈধ পণ্য নির্বাচন করুন।`,
          });
        }
        if (!Number.isFinite(qty) || qty <= 0) {
          return res.status(400).json({
            success: false,
            message: `সারি #${i + 1}: পরিমাণ (Qty) অবশ্যই ০-এর বেশি হতে হবে।`,
          });
        }
        if (!Number.isFinite(sellPrice) || sellPrice < 0) {
          return res.status(400).json({
            success: false,
            message: `সারি #${i + 1}: বৈধ বিক্রয় মূল্য (Sell Price) প্রদান করুন।`,
          });
        }

        requestedQtyMap.set(
          productId,
          (requestedQtyMap.get(productId) || 0) + qty,
        );
        validatedRows.push({
          productId,
          qty,
          sellPrice: round2(sellPrice),
        });
      }

      const db = await getShopDb();
      const productsCol = db.collection("shop_products");
      const vouchersCol = db.collection("shop_vouchers");

      const objectIds = Array.from(requestedQtyMap.keys()).map(
        (id) => new ObjectId(id),
      );
      const existingProducts = await productsCol
        .find({ _id: { $in: objectIds } })
        .toArray();
      const productMap = new Map(
        existingProducts.map((p) => [String(p._id), p]),
      );

      // Verify every product exists and has sufficient stock
      for (const [productId, totalQty] of requestedQtyMap.entries()) {
        const prod = productMap.get(productId);
        if (!prod) {
          return res.status(404).json({
            success: false,
            message: "নির্বাচিত একটি পণ্য ডাটাবেজে খুঁজে পাওয়া যায়নি।",
          });
        }
        const available = Number(prod.currentStock) || 0;
        if (available < totalQty) {
          return res.status(400).json({
            success: false,
            message: `"${prod.name}"-এর পর্যাপ্ত স্টক নেই (মজুদ: ${available} ${prod.unit || "pcs"}, অনুরোধকৃত: ${totalQty})।`,
          });
        }
      }

      // Build items with buyPriceAtSale snapshot and compute totals server-side
      let subtotal = 0;
      const items = validatedRows.map((row) => {
        const prod = productMap.get(row.productId);
        const lineSubtotal = round2(row.qty * row.sellPrice);
        subtotal = round2(subtotal + lineSubtotal);
        return {
          productId: row.productId,
          productName: prod.name,
          unit: prod.unit || "pcs",
          qty: row.qty,
          sellPrice: row.sellPrice,
          buyPriceAtSale: round2(Number(prod.buyPrice) || 0),
          subtotal: lineSubtotal,
        };
      });

      const discountRaw =
        body.discount !== undefined && body.discount !== ""
          ? Number(body.discount)
          : 0;
      if (!Number.isFinite(discountRaw) || discountRaw < 0) {
        return res.status(400).json({
          success: false,
          message: "বৈধ ডিসকাউন্ট (Discount) প্রদান করুন।",
        });
      }
      const discount = round2(discountRaw);
      if (discount > subtotal) {
        return res.status(400).json({
          success: false,
          message: "ডিসকাউন্ট উপমোট (Subtotal)-এর চেয়ে বেশি হতে পারে না।",
        });
      }

      const totalAmount = round2(subtotal - discount);

      const paidRaw =
        body.paidAmount !== undefined &&
        body.paidAmount !== null &&
        body.paidAmount !== ""
          ? Number(body.paidAmount)
          : totalAmount;
      if (!Number.isFinite(paidRaw) || paidRaw < 0) {
        return res.status(400).json({
          success: false,
          message: "বৈধ পরিশোধিত টাকার পরিমাণ (Paid Amount) প্রদান করুন।",
        });
      }
      const paidAmount = round2(paidRaw);
      if (paidAmount > totalAmount) {
        return res.status(400).json({
          success: false,
          message: "পরিশোধিত টাকা সর্বমোট টাকার চেয়ে বেশি হতে পারে না।",
        });
      }

      const dueAmount = round2(totalAmount - paidAmount);
      const paymentStatus =
        dueAmount <= 0 ? "paid" : paidAmount > 0 ? "partial" : "due";

      const now = new Date();
      const createdBy =
        req.authUser?.name ||
        req.authUser?.email ||
        req.authUser?.id ||
        "Admin";

      // Atomically decrement stock with $gte guard & rollback protection
      const deducted = [];
      try {
        for (const [productId, totalQty] of requestedQtyMap.entries()) {
          const upd = await productsCol.updateOne(
            { _id: new ObjectId(productId), currentStock: { $gte: totalQty } },
            {
              $inc: { currentStock: -totalQty },
              $set: { updatedAt: now },
            },
          );
          if (upd.matchedCount === 0) {
            const prod = productMap.get(productId);
            throw Object.assign(
              new Error(
                `"${prod?.name || "পণ্য"}"-এর পর্যাপ্ত স্টক নেই। অনুগ্রহ করে পুনরায় চেষ্টা করুন।`,
              ),
              { statusCode: 400 },
            );
          }
          deducted.push({ productId, totalQty });
        }

        const voucherNo = await getNextVoucherNo(db);
        const voucherDoc = {
          voucherNo,
          date: parsedDate,
          buyerName,
          buyerType,
          buyerPhone,
          items,
          subtotal,
          discount,
          totalAmount,
          paidAmount,
          dueAmount,
          paymentStatus,
          note,
          createdBy,
          createdAt: now,
          updatedAt: now,
        };

        const insertResult = await vouchersCol.insertOne(voucherDoc);

        return res.status(201).json({
          success: true,
          message: `বিক্রয় ভাউচার (${voucherNo}) সফলভাবে তৈরি করা হয়েছে।`,
          data: formatVoucher({
            ...voucherDoc,
            _id: insertResult.insertedId,
          }),
        });
      } catch (txErr) {
        // Roll back any already-decremented stock items
        for (const item of deducted) {
          await productsCol
            .updateOne(
              { _id: new ObjectId(item.productId) },
              {
                $inc: { currentStock: item.totalQty },
                $set: { updatedAt: new Date() },
              },
            )
            .catch(() => {});
        }
        if (txErr.statusCode === 400) {
          return res.status(400).json({
            success: false,
            message: txErr.message,
          });
        }
        throw txErr;
      }
    } catch (error) {
      console.error("POST /api/shop/vouchers error:", error);
      return res.status(500).json({
        success: false,
        message: "ভাউচার তৈরি করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // PATCH /api/shop/vouchers/:id/pay — collect due payment on partial/due voucher
  router.patch("/api/shop/vouchers/:id/pay", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অবৈধ ভাউচার আইডি।",
        });
      }

      const body = req.body || {};
      const amount = round2(Number(body.amount));
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          success: false,
          message: "পরিশোধের পরিমাণ অবশ্যই ০-এর বেশি হতে হবে।",
        });
      }

      const db = await getShopDb();
      const vouchersCol = db.collection("shop_vouchers");
      const objectId = new ObjectId(id);

      const voucher = await vouchersCol.findOne({ _id: objectId });
      if (!voucher) {
        return res.status(404).json({
          success: false,
          message: "ভাউচারটি খুঁজে পাওয়া যায়নি।",
        });
      }

      const totalAmount = round2(Number(voucher.totalAmount) || 0);
      const currentPaid = round2(Number(voucher.paidAmount) || 0);
      const currentDue = round2(Math.max(0, totalAmount - currentPaid));

      if (currentDue <= 0) {
        return res.status(400).json({
          success: false,
          message: "এই ভাউচারের কোনো বকেয়া নেই।",
        });
      }

      if (amount > currentDue) {
        return res.status(400).json({
          success: false,
          message: `সর্বোচ্চ বকেয়া পরিমাণ ৳ ${currentDue}। এর বেশি গ্রহণ করা যাবে না।`,
        });
      }

      const nextPaid = round2(currentPaid + amount);
      const nextDue = round2(Math.max(0, totalAmount - nextPaid));
      const nextStatus =
        nextDue <= 0 ? "paid" : nextPaid > 0 ? "partial" : "due";
      const now = new Date();
      const collectedBy =
        req.authUser?.name ||
        req.authUser?.email ||
        req.authUser?.id ||
        "Admin";
      const paymentNote = String(body.note || "").trim();

      const updated = await vouchersCol.findOneAndUpdate(
        { _id: objectId },
        {
          $set: {
            paidAmount: nextPaid,
            dueAmount: nextDue,
            paymentStatus: nextStatus,
            updatedAt: now,
          },
          $push: {
            paymentHistory: {
              amount,
              date: now,
              note: paymentNote,
              collectedBy,
            },
          },
        },
        { returnDocument: "after" },
      );

      const doc = updated?.value !== undefined ? updated.value : updated;

      return res.json({
        success: true,
        message: `৳ ${amount} বকেয়া সফলভাবে আদায় করা হয়েছে।`,
        data: formatVoucher(doc),
      });
    } catch (error) {
      console.error("PATCH /api/shop/vouchers/:id/pay error:", error);
      return res.status(500).json({
        success: false,
        message: "বকেয়া আদায় করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // =========================================================================
  // 4. OTHER SHOP EXPENSES (`shop_expenses`)
  // =========================================================================

  // GET /api/shop/expenses — list expenses (newest first, optional ?from=&to=)
  router.get("/api/shop/expenses", async (req, res) => {
    try {
      const db = await getShopDb();
      const expensesCol = db.collection("shop_expenses");

      const { match } = buildDateRangeMatch(
        req.query.from,
        req.query.to,
        false,
      );

      const rawLimit = Number(req.query.limit);
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0
          ? Math.min(rawLimit, 300)
          : 200;

      const docs = await expensesCol
        .find(match)
        .sort({ date: -1, createdAt: -1 })
        .limit(limit)
        .toArray();

      return res.json({
        success: true,
        data: docs.map(formatExpense),
      });
    } catch (error) {
      console.error("GET /api/shop/expenses error:", error);
      return res.status(500).json({
        success: false,
        message: "খরচের তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // POST /api/shop/expenses — create a new shop expense
  router.post("/api/shop/expenses", async (req, res) => {
    try {
      const body = req.body || {};
      const title = String(body.title || "").trim();
      if (!title) {
        return res.status(400).json({
          success: false,
          message: "খরচের শিরোনাম (Title) প্রদান করা বাধ্যতামূলক।",
        });
      }

      const amount = round2(Number(body.amount));
      if (!Number.isFinite(amount) || amount <= 0) {
        return res.status(400).json({
          success: false,
          message: "বৈধ টাকার পরিমাণ (Amount > 0) প্রদান করুন।",
        });
      }

      const parsedDate = body.date ? new Date(body.date) : new Date();
      if (Number.isNaN(parsedDate.getTime())) {
        return res.status(400).json({
          success: false,
          message: "বৈধ তারিখ প্রদান করুন।",
        });
      }

      const category = String(body.category || "Other").trim() || "Other";
      const note = String(body.note || "").trim();
      const recordedBy =
        req.authUser?.name ||
        req.authUser?.email ||
        req.authUser?.id ||
        "Admin";
      const now = new Date();

      const expenseDoc = {
        title,
        amount,
        category,
        date: parsedDate,
        note,
        recordedBy,
        createdAt: now,
      };

      const db = await getShopDb();
      const expensesCol = db.collection("shop_expenses");
      const insertResult = await expensesCol.insertOne(expenseDoc);

      return res.status(201).json({
        success: true,
        message: "নতুন খরচ সফলভাবে সংরক্ষণ করা হয়েছে।",
        data: formatExpense({ ...expenseDoc, _id: insertResult.insertedId }),
      });
    } catch (error) {
      console.error("POST /api/shop/expenses error:", error);
      return res.status(500).json({
        success: false,
        message: "খরচ সংরক্ষণ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // DELETE /api/shop/expenses/:id — delete an expense record
  router.delete("/api/shop/expenses/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অবৈধ খরচের আইডি।",
        });
      }

      const db = await getShopDb();
      const expensesCol = db.collection("shop_expenses");
      const result = await expensesCol.deleteOne({ _id: new ObjectId(id) });

      if (result.deletedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "খরচের রেকর্ডটি খুঁজে পাওয়া যায়নি।",
        });
      }

      return res.json({
        success: true,
        message: "খরচের রেকর্ডটি সফলভাবে মুছে ফেলা হয়েছে।",
      });
    } catch (error) {
      console.error("DELETE /api/shop/expenses/:id error:", error);
      return res.status(500).json({
        success: false,
        message: "খরচ মুছে ফেলতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // =========================================================================
  // 5. ACCOUNTS SUMMARY (`GET /api/shop/accounts/summary`)
  // =========================================================================

  router.get("/api/shop/accounts/summary", async (req, res) => {
    try {
      const db = await getShopDb();
      const vouchersCol = db.collection("shop_vouchers");
      const purchasesCol = db.collection("shop_purchases");
      const expensesCol = db.collection("shop_expenses");

      const { fromYmd, toYmd, match } = buildDateRangeMatch(
        req.query.from,
        req.query.to,
        true,
      );

      const [voucherAggArr, purchaseAggArr, expenseAggArr] = await Promise.all([
        vouchersCol
          .aggregate([
            { $match: match },
            {
              $project: {
                totalAmount: { $ifNull: ["$totalAmount", 0] },
                paidAmount: { $ifNull: ["$paidAmount", 0] },
                dueAmount: { $ifNull: ["$dueAmount", 0] },
                voucherCOGS: {
                  $reduce: {
                    input: { $ifNull: ["$items", []] },
                    initialValue: 0,
                    in: {
                      $add: [
                        "$$value",
                        {
                          $multiply: [
                            { $ifNull: ["$$this.buyPriceAtSale", 0] },
                            { $ifNull: ["$$this.qty", 0] },
                          ],
                        },
                      ],
                    },
                  },
                },
              },
            },
            {
              $group: {
                _id: null,
                totalSales: { $sum: "$totalAmount" },
                totalCollected: { $sum: "$paidAmount" },
                totalDue: { $sum: "$dueAmount" },
                totalCOGS: { $sum: "$voucherCOGS" },
                voucherCount: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        purchasesCol
          .aggregate([
            { $match: match },
            {
              $group: {
                _id: null,
                totalPurchaseCost: { $sum: { $ifNull: ["$totalCost", 0] } },
                purchaseCount: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        expensesCol
          .aggregate([
            { $match: match },
            {
              $group: {
                _id: null,
                totalOtherExpenses: { $sum: { $ifNull: ["$amount", 0] } },
                expenseCount: { $sum: 1 },
              },
            },
          ])
          .toArray(),
      ]);

      const vAgg = voucherAggArr[0] || {};
      const pAgg = purchaseAggArr[0] || {};
      const eAgg = expenseAggArr[0] || {};

      const totalSales = round2(vAgg.totalSales || 0);
      const totalCollected = round2(vAgg.totalCollected || 0);
      const totalDue = round2(vAgg.totalDue || 0);
      const totalCOGS = round2(vAgg.totalCOGS || 0);
      const totalPurchaseCost = round2(pAgg.totalPurchaseCost || 0);
      const totalOtherExpenses = round2(eAgg.totalOtherExpenses || 0);
      const grossProfit = round2(totalSales - totalCOGS);
      const netProfit = round2(grossProfit - totalOtherExpenses);

      return res.json({
        success: true,
        data: {
          range: { from: fromYmd, to: toYmd },
          totalSales,
          totalCollected,
          totalDue,
          totalPurchaseCost,
          totalOtherExpenses,
          totalCOGS,
          grossProfit,
          netProfit,
          voucherCount: Number(vAgg.voucherCount) || 0,
          purchaseCount: Number(pAgg.purchaseCount) || 0,
          expenseCount: Number(eAgg.expenseCount) || 0,
        },
      });
    } catch (error) {
      console.error("GET /api/shop/accounts/summary error:", error);
      return res.status(500).json({
        success: false,
        message: "শপ হিসাব সারসংক্ষেপ লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // =========================================================================
  // 6. OVERVIEW DASHBOARD (`GET /api/shop/dashboard`)
  // =========================================================================

  router.get("/api/shop/dashboard", async (req, res) => {
    try {
      const db = await getShopDb();
      const productsCol = db.collection("shop_products");
      const vouchersCol = db.collection("shop_vouchers");
      const purchasesCol = db.collection("shop_purchases");
      const expensesCol = db.collection("shop_expenses");

      const { todayYmd, fromYmd, toYmd } = getCurrentMonthRangeYmd();
      const todayMatch = buildDateRangeMatch(todayYmd, todayYmd, false).match;
      const monthMatch = buildDateRangeMatch(fromYmd, toYmd, false).match;

      const [
        todayVoucherAgg,
        todayExpenseAgg,
        allDueAgg,
        monthDueAgg,
        activeProducts,
        recentVouchers,
        recentPurchases,
      ] = await Promise.all([
        vouchersCol
          .aggregate([
            { $match: todayMatch },
            {
              $group: {
                _id: null,
                todaySales: { $sum: { $ifNull: ["$totalAmount", 0] } },
                todayCollected: { $sum: { $ifNull: ["$paidAmount", 0] } },
                todayVoucherCount: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        expensesCol
          .aggregate([
            { $match: todayMatch },
            {
              $group: {
                _id: null,
                todayExpenses: { $sum: { $ifNull: ["$amount", 0] } },
              },
            },
          ])
          .toArray(),
        vouchersCol
          .aggregate([
            { $match: { dueAmount: { $gt: 0 } } },
            {
              $group: {
                _id: null,
                totalDue: { $sum: "$dueAmount" },
                dueVoucherCount: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        vouchersCol
          .aggregate([
            { $match: monthMatch },
            {
              $group: {
                _id: null,
                monthSales: { $sum: { $ifNull: ["$totalAmount", 0] } },
                monthDue: { $sum: { $ifNull: ["$dueAmount", 0] } },
              },
            },
          ])
          .toArray(),
        productsCol.find({ isActive: { $ne: false } }).toArray(),
        vouchersCol
          .find({})
          .sort({ date: -1, createdAt: -1 })
          .limit(5)
          .toArray(),
        purchasesCol
          .find({})
          .sort({ date: -1, createdAt: -1 })
          .limit(5)
          .toArray(),
      ]);

      let totalInventoryValue = 0;
      let totalStockUnits = 0;
      const lowStockProducts = [];

      for (const rawProd of activeProducts) {
        const formatted = formatProduct(rawProd);
        totalInventoryValue = round2(
          totalInventoryValue + formatted.currentStock * formatted.buyPrice,
        );
        totalStockUnits += formatted.currentStock;
        if (formatted.isLowStock) {
          lowStockProducts.push(formatted);
        }
      }

      lowStockProducts.sort((a, b) => a.currentStock - b.currentStock);

      const tV = todayVoucherAgg[0] || {};
      const tE = todayExpenseAgg[0] || {};
      const aD = allDueAgg[0] || {};
      const mD = monthDueAgg[0] || {};

      return res.json({
        success: true,
        data: {
          todayDate: todayYmd,
          monthRange: { from: fromYmd, to: toYmd },
          todaySales: round2(tV.todaySales || 0),
          todayCollected: round2(tV.todayCollected || 0),
          todayVoucherCount: Number(tV.todayVoucherCount) || 0,
          todayExpenses: round2(tE.todayExpenses || 0),
          totalDue: round2(aD.totalDue || 0),
          dueVoucherCount: Number(aD.dueVoucherCount) || 0,
          monthSales: round2(mD.monthSales || 0),
          monthDue: round2(mD.monthDue || 0),
          activeProductsCount: activeProducts.length,
          totalStockUnits,
          totalInventoryValue,
          lowStockCount: lowStockProducts.length,
          lowStockProducts,
          recentVouchers: recentVouchers.map(formatVoucher),
          recentPurchases: recentPurchases.map((doc) => ({
            ...doc,
            _id: String(doc._id),
          })),
        },
      });
    } catch (error) {
      console.error("GET /api/shop/dashboard error:", error);
      return res.status(500).json({
        success: false,
        message: "শপ ড্যাশবোর্ড তথ্য লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  return router;
}

module.exports = createShopRoutes;
