const { ObjectId } = require("mongodb");

const getIdFilter = (id) => {
  if (ObjectId.isValid(id)) {
    try {
      return { $or: [{ _id: new ObjectId(id) }, { _id: String(id) }] };
    } catch {
      return { _id: String(id) };
    }
  }
  return { _id: String(id) };
};

const VALID_AUDIENCES = new Set([
  "public",
  "all_students",
  "class_students",
  "specific_student",
]);

const PUBLIC_AUDIENCE_FILTER = {
  $or: [
    { audienceType: "public" },
    { audienceType: { $exists: false } },
    { audienceType: null },
    { audienceType: "" },
  ],
};

function noticesRoutes(app, db, authHelpers = {}) {
  const noticesCollection = db.collection("notices");
  const getAuthUser = authHelpers.getAuthUser || (async () => null);
  const isAdminUser = authHelpers.isAdminUser || (() => false);

  const canManageNotices = (user) => {
    if (!user) return false;
    if (isAdminUser(user)) return true;
    const perms = Array.isArray(user.permissions)
      ? user.permissions.map((p) => String(p).toLowerCase())
      : [];
    return perms.includes("manage_notices");
  };

  // 1. GET /api/notices - Public homepage gets public notices ONLY; Admin panel (scope=all) gets all targeted notices
  app.get("/api/notices", async (req, res) => {
    try {
      const {
        search = "",
        category = "all",
        status = "all",
        audienceType = "all",
        scope = "public",
        page = 1,
        limit = 50,
      } = req.query;

      const andClauses = [];

      // পাবলিক হোমপেজ / ডিফল্ট রিকোয়েস্টে শুধুমাত্র পাবলিক নোটিশ দেখাবে
      let allowAllScope = false;
      if (scope === "all") {
        const authUser = await getAuthUser(req);
        allowAllScope = canManageNotices(authUser);
      }

      if (!allowAllScope) {
        andClauses.push(PUBLIC_AUDIENCE_FILTER);
      } else if (audienceType && audienceType !== "all") {
        if (audienceType === "public") {
          andClauses.push(PUBLIC_AUDIENCE_FILTER);
        } else if (VALID_AUDIENCES.has(audienceType)) {
          andClauses.push({ audienceType });
        }
      }

      if (search && search.trim()) {
        const regex = new RegExp(search.trim(), "i");
        andClauses.push({
          $or: [
            { title: regex },
            { description: regex },
            { targetClass: regex },
            { targetStudentId: regex },
            { targetStudentName: regex },
          ],
        });
      }

      if (category && category !== "all") {
        andClauses.push({
          category: { $regex: new RegExp(`^${category.trim()}$`, "i") },
        });
      }

      if (status === "active") {
        andClauses.push({ isActive: { $ne: false } });
      } else if (status === "inactive") {
        andClauses.push({ isActive: false });
      }

      const query = andClauses.length > 0 ? { $and: andClauses } : {};

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 50);
      const skip = (pageNum - 1) * limitNum;

      const total = await noticesCollection.countDocuments(query);
      const notices = await noticesCollection
        .find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .toArray();

      res.json({
        success: true,
        notices,
        total,
        page: pageNum,
        totalPages: Math.ceil(total / limitNum) || 1,
      });
    } catch (error) {
      console.error("GET /api/notices error:", error);
      res.status(500).json({
        success: false,
        message: "নোটিশ লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // 2. GET /api/notices/ticker - Strictly public active notices ONLY
  app.get("/api/notices/ticker", async (req, res) => {
    try {
      let tickerNotices = await noticesCollection
        .find({
          $and: [
            PUBLIC_AUDIENCE_FILTER,
            { isActive: { $ne: false }, showInTicker: true },
          ],
        })
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(5)
        .toArray();

      if (!tickerNotices || tickerNotices.length === 0) {
        tickerNotices = await noticesCollection
          .find({
            $and: [PUBLIC_AUDIENCE_FILTER, { isActive: { $ne: false } }],
          })
          .sort({ createdAt: -1 })
          .limit(1)
          .toArray();
      }

      res.json({
        success: true,
        tickerNotices,
        latestNotice: tickerNotices[0] || null,
      });
    } catch (error) {
      console.error("GET /api/notices/ticker error:", error);
      res.status(500).json({
        success: false,
        message: "টিকার নোটিশ লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  // 3. GET /api/notices/:id - Get single notice
  app.get("/api/notices/:id", async (req, res) => {
    try {
      const { id } = req.params;
      const notice = await noticesCollection.findOne(getIdFilter(id));
      if (!notice) {
        return res
          .status(404)
          .json({ success: false, message: "নোটিশটি পাওয়া যায়নি।" });
      }
      res.json({ success: true, notice });
    } catch (error) {
      console.error("GET /api/notices/:id error:", error);
      res.status(500).json({
        success: false,
        message: "নোটিশ লোড করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  // 4. POST /api/notices - Create new notice (Public / All Students / Class / Specific Student)
  app.post("/api/notices", async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!canManageNotices(authUser)) {
        return res.status(403).json({
          success: false,
          message: "নোটিশ তৈরি করার অনুমতি আপনার নেই।",
        });
      }

      const {
        title,
        description = "",
        category = "general",
        priority = "normal",
        showInTicker = false,
        isActive = true,
        publishDate = new Date(),
        expiryDate = null,
        attachmentUrl = "",
        audienceType = "public",
        targetClass = "",
        targetDivision = "",
        targetStudentId = "",
        targetStudentName = "",
      } = req.body || {};

      if (!title || !String(title).trim()) {
        return res
          .status(400)
          .json({ success: false, message: "নোটিশের শিরোনাম আবশ্যক।" });
      }

      const normalizedAudience = VALID_AUDIENCES.has(audienceType)
        ? audienceType
        : "public";

      if (normalizedAudience === "class_students" && !String(targetClass).trim()) {
        return res.status(400).json({
          success: false,
          message: "শ্রেণিভিত্তিক নোটিশের জন্য শ্রেণি নির্বাচন করুন।",
        });
      }

      if (
        normalizedAudience === "specific_student" &&
        !String(targetStudentId).trim()
      ) {
        return res.status(400).json({
          success: false,
          message: "নির্দিষ্ট শিক্ষার্থীর জন্য শিক্ষার্থী আইডি নির্বাচন করুন।",
        });
      }

      const newNotice = {
        title: String(title).trim(),
        description: String(description || "").trim(),
        category: String(category || "general").trim().toLowerCase(),
        priority: String(priority || "normal").trim().toLowerCase(),
        audienceType: normalizedAudience,
        targetClass:
          normalizedAudience === "class_students"
            ? String(targetClass).trim()
            : null,
        targetDivision:
          normalizedAudience === "class_students" && targetDivision
            ? String(targetDivision).trim()
            : null,
        targetStudentId:
          normalizedAudience === "specific_student"
            ? String(targetStudentId).trim()
            : null,
        targetStudentName:
          normalizedAudience === "specific_student"
            ? String(targetStudentName || "").trim()
            : null,
        showInTicker:
          normalizedAudience === "public" ? Boolean(showInTicker) : false,
        isActive: isActive !== false,
        publishDate: publishDate ? new Date(publishDate) : new Date(),
        expiryDate: expiryDate ? new Date(expiryDate) : null,
        attachmentUrl: String(attachmentUrl || "").trim(),
        senderRole: authUser?.role || "admin",
        senderEmail: authUser?.email || "",
        senderName: authUser?.name || "প্রশাসন",
        createdBy: authUser?.name || "Admin",
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const result = await noticesCollection.insertOne(newNotice);
      res.status(201).json({
        success: true,
        message: "নোটিশ সফলভাবে তৈরি করা হয়েছে!",
        insertedId: result.insertedId,
        notice: { ...newNotice, _id: result.insertedId },
      });
    } catch (error) {
      console.error("POST /api/notices error:", error);
      res.status(500).json({
        success: false,
        message: "নোটিশ সংরক্ষণ করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  // 5. PUT /api/notices/:id - Update notice
  app.put("/api/notices/:id", async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!canManageNotices(authUser)) {
        return res.status(403).json({
          success: false,
          message: "নোটিশ সম্পাদনা করার অনুমতি আপনার নেই।",
        });
      }

      const { id } = req.params;
      const {
        title,
        description,
        category,
        priority,
        showInTicker,
        isActive,
        publishDate,
        expiryDate,
        attachmentUrl,
        audienceType,
        targetClass,
        targetDivision,
        targetStudentId,
        targetStudentName,
      } = req.body || {};

      const updateFields = {
        updatedAt: new Date(),
      };

      if (title !== undefined) updateFields.title = String(title).trim();
      if (description !== undefined)
        updateFields.description = String(description || "").trim();
      if (category !== undefined)
        updateFields.category = String(category || "general").trim().toLowerCase();
      if (priority !== undefined)
        updateFields.priority = String(priority || "normal").trim().toLowerCase();

      if (audienceType !== undefined) {
        const normalizedAudience = VALID_AUDIENCES.has(audienceType)
          ? audienceType
          : "public";
        updateFields.audienceType = normalizedAudience;
        updateFields.targetClass =
          normalizedAudience === "class_students"
            ? String(targetClass || "").trim()
            : null;
        updateFields.targetDivision =
          normalizedAudience === "class_students" && targetDivision
            ? String(targetDivision).trim()
            : null;
        updateFields.targetStudentId =
          normalizedAudience === "specific_student"
            ? String(targetStudentId || "").trim()
            : null;
        updateFields.targetStudentName =
          normalizedAudience === "specific_student"
            ? String(targetStudentName || "").trim()
            : null;
        if (normalizedAudience !== "public") {
          updateFields.showInTicker = false;
        }
      }

      if (showInTicker !== undefined && updateFields.showInTicker !== false) {
        updateFields.showInTicker = Boolean(showInTicker);
      }
      if (isActive !== undefined) updateFields.isActive = Boolean(isActive);
      if (publishDate !== undefined)
        updateFields.publishDate = publishDate
          ? new Date(publishDate)
          : new Date();
      if (expiryDate !== undefined)
        updateFields.expiryDate = expiryDate ? new Date(expiryDate) : null;
      if (attachmentUrl !== undefined)
        updateFields.attachmentUrl = String(attachmentUrl || "").trim();

      const result = await noticesCollection.updateOne(getIdFilter(id), {
        $set: updateFields,
      });

      if (result.matchedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "নোটিশটি পাওয়া যায়নি।" });
      }

      res.json({
        success: true,
        message: "নোটিশ সফলভাবে আপডেট করা হয়েছে!",
      });
    } catch (error) {
      console.error("PUT /api/notices/:id error:", error);
      res.status(500).json({
        success: false,
        message: "নোটিশ আপডেট করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  // 6. PATCH /api/notices/:id/ticker - Toggle ticker status (only allowed for public notices)
  app.patch("/api/notices/:id/ticker", async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!canManageNotices(authUser)) {
        return res.status(403).json({
          success: false,
          message: "টিকার পরিবর্তনের অনুমতি আপনার নেই।",
        });
      }

      const { id } = req.params;
      const { showInTicker } = req.body || {};

      const filter = getIdFilter(id);
      const current = await noticesCollection.findOne(filter);
      if (!current) {
        return res
          .status(404)
          .json({ success: false, message: "নোটিশটি পাওয়া যায়নি।" });
      }

      if (current.audienceType && current.audienceType !== "public") {
        return res.status(400).json({
          success: false,
          message: "শুধুমাত্র পাবলিক (হোমপেজ) নোটিশ টিকারে প্রদর্শন করা যাবে।",
        });
      }

      const nextStatus =
        typeof showInTicker === "boolean"
          ? showInTicker
          : !current.showInTicker;

      await noticesCollection.updateOne(filter, {
        $set: {
          showInTicker: nextStatus,
          updatedAt: new Date(),
        },
      });

      res.json({
        success: true,
        message: nextStatus
          ? "নোটিশটি টিকারে যুক্ত করা হয়েছে!"
          : "নোটিশটি টিকার থেকে সরিয়ে নেওয়া হয়েছে।",
        showInTicker: nextStatus,
      });
    } catch (error) {
      console.error("PATCH /api/notices/:id/ticker error:", error);
      res.status(500).json({
        success: false,
        message: "টিকার স্ট্যাটাস পরিবর্তন করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  // 7. PATCH /api/notices/:id/status - Toggle active/inactive status
  app.patch("/api/notices/:id/status", async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!canManageNotices(authUser)) {
        return res.status(403).json({
          success: false,
          message: "স্ট্যাটাস পরিবর্তনের অনুমতি আপনার নেই।",
        });
      }

      const { id } = req.params;
      const { isActive } = req.body || {};

      const filter = getIdFilter(id);
      const current = await noticesCollection.findOne(filter);
      if (!current) {
        return res
          .status(404)
          .json({ success: false, message: "নোটিশটি পাওয়া যায়নি।" });
      }

      const nextStatus =
        typeof isActive === "boolean" ? isActive : !current.isActive;

      await noticesCollection.updateOne(filter, {
        $set: {
          isActive: nextStatus,
          updatedAt: new Date(),
        },
      });

      res.json({
        success: true,
        message: nextStatus
          ? "নোটিশটি সক্রিয় করা হয়েছে!"
          : "নোটিশটি নিষ্ক্রিয় করা হয়েছে।",
        isActive: nextStatus,
      });
    } catch (error) {
      console.error("PATCH /api/notices/:id/status error:", error);
      res.status(500).json({
        success: false,
        message: "স্ট্যাটাস পরিবর্তন করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  // 8. DELETE /api/notices/:id - Delete notice
  app.delete("/api/notices/:id", async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!canManageNotices(authUser)) {
        return res.status(403).json({
          success: false,
          message: "নোটিশ মুছে ফেলার অনুমতি আপনার নেই।",
        });
      }

      const { id } = req.params;
      const result = await noticesCollection.deleteOne(getIdFilter(id));
      if (result.deletedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "নোটিশটি পাওয়া যায়নি।" });
      }

      res.json({
        success: true,
        message: "নোটিশ সফলভাবে মুছে ফেলা হয়েছে!",
      });
    } catch (error) {
      console.error("DELETE /api/notices/:id error:", error);
      res.status(500).json({
        success: false,
        message: "নোটিশ মুছে ফেলতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });
}

module.exports = noticesRoutes;
