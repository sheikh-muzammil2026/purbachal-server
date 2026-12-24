const express = require("express");
const { ObjectId } = require("mongodb");
const { requireSuperAdmin } = require("../middleware/authMiddleware");

function auditLogRoutes(collections, authHelpers, database) {
  const router = express.Router();
  const auditLogsCollection =
    collections.auditLogsCollection || database.collection("audit_logs");
  const { getAuthUser, escapeRegex } = authHelpers;

  const superAdminOnly = requireSuperAdmin(getAuthUser);

  /**
   * ১. সুপার অ্যাডমিন গ্লোবাল অডিট লগ তালিকা (ফিল্টার ও পেজিনেশনসহ)
   * Endpoint: GET /api/superadmin/audit-logs
   */
  router.get("/api/superadmin/audit-logs", superAdminOnly, async (req, res) => {
    try {
      const {
        role = "all",
        action = "all",
        module: moduleFilter = "all",
        search = "",
        startDate = "",
        endDate = "",
        page = 1,
        limit = 25,
      } = req.query;

      const andClauses = [];

      if (role && role !== "all") {
        const cleanRole = String(role).trim().toLowerCase();
        if (cleanRole === "superadmin" || cleanRole === "super_admin") {
          andClauses.push({ "actor.role": { $in: ["superadmin", "super_admin"] } });
        } else {
          andClauses.push({ "actor.role": cleanRole });
        }
      }

      if (action && action !== "all") {
        andClauses.push({ action: String(action).trim().toUpperCase() });
      }

      if (moduleFilter && moduleFilter !== "all") {
        andClauses.push({ module: String(moduleFilter).trim().toLowerCase() });
      }

      if (startDate || endDate) {
        const dateRange = {};
        if (startDate) {
          const s = new Date(`${startDate}T00:00:00.000Z`);
          if (!Number.isNaN(s.getTime())) dateRange.$gte = s;
        }
        if (endDate) {
          const e = new Date(`${endDate}T23:59:59.999Z`);
          if (!Number.isNaN(e.getTime())) dateRange.$lte = e;
        }
        if (Object.keys(dateRange).length > 0) {
          andClauses.push({ timestamp: dateRange });
        }
      }

      if (search && String(search).trim()) {
        const safe = escapeRegex
          ? escapeRegex(String(search).trim())
          : String(search)
              .trim()
              .replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = new RegExp(safe, "i");
        andClauses.push({
          $or: [
            { "actor.name": regex },
            { "actor.email": regex },
            { targetSummary: regex },
            { targetId: regex },
            { endpoint: regex },
            { collection: regex },
          ],
        });
      }

      const query = andClauses.length > 0 ? { $and: andClauses } : {};
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, Math.min(100, parseInt(limit, 10) || 25));
      const skip = (pageNum - 1) * limitNum;

      const [logs, total, creates, updates, deletes] = await Promise.all([
        auditLogsCollection
          .find(query)
          .sort({ timestamp: -1 })
          .skip(skip)
          .limit(limitNum)
          .toArray(),
        auditLogsCollection.countDocuments(query),
        auditLogsCollection.countDocuments({ ...query, action: "CREATE" }),
        auditLogsCollection.countDocuments({ ...query, action: "UPDATE" }),
        auditLogsCollection.countDocuments({ ...query, action: "DELETE" }),
      ]);

      res.json({
        success: true,
        logs: logs.map((l) => ({ ...l, _id: String(l._id) })),
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        stats: {
          total,
          creates,
          updates,
          deletes,
        },
      });
    } catch (err) {
      console.error("GET /api/superadmin/audit-logs error:", err);
      res.status(500).json({
        success: false,
        message: "অডিট লগ লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ২. নির্দিষ্ট অডিট লগ বিস্তারিত (Before/After সহ)
   * Endpoint: GET /api/superadmin/audit-logs/:id
   */
  router.get(
    "/api/superadmin/audit-logs/:id",
    superAdminOnly,
    async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            message: "অকার্যকর অডিট লগ আইডি।",
          });
        }

        const log = await auditLogsCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!log) {
          return res.status(404).json({
            success: false,
            message: "অডিট লগ রেকর্ড পাওয়া যায়নি।",
          });
        }

        res.json({
          success: true,
          log: { ...log, _id: String(log._id) },
        });
      } catch (err) {
        console.error("GET /api/superadmin/audit-logs/:id error:", err);
        res.status(500).json({
          success: false,
          message: "অডিট লগ বিস্তারিত লোড করতে সমস্যা হয়েছে।",
        });
      }
    },
  );

  return router;
}

module.exports = auditLogRoutes;
