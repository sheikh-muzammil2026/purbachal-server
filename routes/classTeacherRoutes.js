const express = require("express");
const { ObjectId } = require("mongodb");
const {
  requireAdmin,
  requireRolesOrPermissions,
} = require("../middleware/authMiddleware");
const { extractStudentProfile } = require("../utils/studentFinanceLedger");
const institutionConfig = require("../config/institutionConfig");

function classTeacherRoutes(collections, authHelpers, database) {
  const router = express.Router();
  const {
    classTeacherAssignmentsCollection,
    studentsCollection,
    noticesCollection: injectedNotices,
  } = collections;
  const noticesCollection = injectedNotices || database.collection("notices");
  const { getAuthUser, isAdminUser, escapeRegex, sanitizeYear } = authHelpers;

  const adminOnly = requireAdmin(getAuthUser);
  const teacherOrAdmin = requireRolesOrPermissions(getAuthUser, {
    roles: ["teacher"],
    permissions: ["manage_teachers", "manage_academics", "teacher"],
  });

  const normalizeClassStr = (val = "") => {
    const s = String(val || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (s === "আমপারা/কায়দা" || s === "কায়দা/আমপারা" || s === "কায়দা / আমপারা") {
      return "কায়দা/আমপারা";
    }
    if (s === "নাযেরা" || s === "নাজেরা") return "নাজেরা";
    if (s === "অষ্টম" || s === "৮ম শ্রেণি" || s === "৮ম") return "অষ্টম";
    return s;
  };

  /**
   * ১. সকল শ্রেণি শিক্ষক অ্যাসাইনমেন্ট তালিকা (Admin / Super Admin)
   * Endpoint: GET /api/admin/class-teachers
   */
  router.get("/api/admin/class-teachers", adminOnly, async (req, res) => {
    try {
      const assignments = await classTeacherAssignmentsCollection
        .find({ isActive: { $ne: false } })
        .sort({ className: 1, updatedAt: -1 })
        .toArray();

      res.json({
        success: true,
        data: assignments.map((a) => ({
          ...a,
          _id: String(a._id),
        })),
      });
    } catch (err) {
      console.error("GET /api/admin/class-teachers error:", err);
      res.status(500).json({
        success: false,
        message: "শ্রেণি শিক্ষক তালিকা লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ২. কোনো শ্রেণি নির্দিষ্ট শিক্ষককে শ্রেণি শিক্ষক হিসেবে হস্তান্তর/নির্ধারণ (Admin / Super Admin)
   * Endpoint: POST /api/admin/class-teachers
   */
  router.post("/api/admin/class-teachers", adminOnly, async (req, res) => {
    try {
      const {
        teacherEmail,
        teacherName,
        teacherUserId = "",
        className,
        division = "all",
        section = "",
        sessionYear = institutionConfig.academics.currentSessionBn,
      } = req.body || {};

      const cleanEmail = String(teacherEmail || "").trim().toLowerCase();
      const cleanClass = String(className || "").trim();
      const cleanDivision = String(division || "all").trim();
      const cleanSection = String(section || "").trim();
      const cleanYear = sanitizeYear(
        sessionYear,
        institutionConfig.academics.currentSessionBn,
      );

      if (!cleanEmail || !cleanClass) {
        return res.status(400).json({
          success: false,
          message: "শিক্ষকের ইমেইল এবং শ্রেণি নির্বাচন করা আবশ্যক।",
        });
      }

      const now = new Date();
      const filter = {
        className: cleanClass,
        division: cleanDivision,
        section: cleanSection,
        sessionYear: cleanYear,
      };

      const updateDoc = {
        $set: {
          teacherUserId: String(teacherUserId || "").trim(),
          teacherEmail: cleanEmail,
          teacherName: String(teacherName || cleanEmail).trim(),
          className: cleanClass,
          division: cleanDivision,
          section: cleanSection,
          sessionYear: cleanYear,
          isActive: true,
          assignedBy: req.authUser?.email || "admin",
          assignedAt: now,
          updatedAt: now,
        },
      };

      await classTeacherAssignmentsCollection.updateOne(filter, updateDoc, {
        upsert: true,
      });

      const saved = await classTeacherAssignmentsCollection.findOne(filter);

      res.status(200).json({
        success: true,
        message: `"${cleanClass}" শ্রেণির শ্রেণি শিক্ষক হিসেবে ${saved.teacherName} সফলভাবে নির্ধারিত হয়েছেন।`,
        data: { ...saved, _id: String(saved._id) },
      });
    } catch (err) {
      console.error("POST /api/admin/class-teachers error:", err);
      res.status(500).json({
        success: false,
        message: "শ্রেণি শিক্ষক নির্ধারণ করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৩. শ্রেণি শিক্ষক অ্যাসাইনমেন্ট বাতিল করা (Admin / Super Admin)
   * Endpoint: DELETE /api/admin/class-teachers/:id
   */
  router.delete("/api/admin/class-teachers/:id", adminOnly, async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অকার্যকর অ্যাসাইনমেন্ট আইডি।",
        });
      }

      const result = await classTeacherAssignmentsCollection.deleteOne({
        _id: new ObjectId(id),
      });

      if (result.deletedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "অ্যাসাইনমেন্ট রেকর্ড পাওয়া যায়নি।",
        });
      }

      res.json({
        success: true,
        message: "শ্রেণি শিক্ষক অ্যাসাইনমেন্ট সফলভাবে সরানো হয়েছে।",
      });
    } catch (err) {
      console.error("DELETE /api/admin/class-teachers/:id error:", err);
      res.status(500).json({
        success: false,
        message: "অ্যাসাইনমেন্ট মুছে ফেলতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৪. লগইনকৃত শিক্ষকের অ্যাসাইনকৃত শ্রেণিসমূহ ও সংশ্লিষ্ট শ্রেণির শিক্ষার্থীরা
   * Endpoint: GET /api/teacher/my-classes
   */
  router.get("/api/teacher/my-classes", teacherOrAdmin, async (req, res) => {
    try {
      const email = String(req.authUser?.email || "").trim().toLowerCase();
      const isAdmin = isAdminUser(req.authUser);

      const query = isAdmin
        ? { isActive: { $ne: false } }
        : {
            teacherEmail: { $regex: new RegExp(`^${escapeRegex(email)}$`, "i") },
            isActive: { $ne: false },
          };

      const assignments = await classTeacherAssignmentsCollection
        .find(query)
        .sort({ className: 1 })
        .toArray();

      const includeStudents = req.query.includeStudents !== "false";

      const enriched = await Promise.all(
        assignments.map(async (asgn) => {
          let students = [];
          if (includeStudents && studentsCollection) {
            const stuQuery = {
              $or: [
                { "divisionAcademy.class": asgn.className },
                { "divisionHifz.class": asgn.className },
                { "divisionPreHifz.class": asgn.className },
              ],
              status: { $regex: /^approved$/i },
              activity: "active",
            };
            const rawStudents = await studentsCollection
              .find(stuQuery)
              .sort({ roll: 1, studentId: 1 })
              .collation({ locale: "en", numericOrdering: true })
              .toArray()
              .catch(() => []);

            students = rawStudents.map((s) => {
              const p = extractStudentProfile(s);
              return {
                _id: String(s._id),
                studentId: p.studentId,
                name: p.name,
                roll: p.roll,
                className: p.className,
                division: p.division,
              };
            });
          }

          return {
            _id: String(asgn._id),
            className: asgn.className,
            division: asgn.division || "all",
            section: asgn.section || "",
            sessionYear: asgn.sessionYear || "",
            teacherName: asgn.teacherName,
            teacherEmail: asgn.teacherEmail,
            studentsCount: students.length,
            students,
          };
        }),
      );

      res.json({
        success: true,
        isAdmin,
        assignedClasses: enriched,
      });
    } catch (err) {
      console.error("GET /api/teacher/my-classes error:", err);
      res.status(500).json({
        success: false,
        message: "অ্যাসাইনকৃত শ্রেণির তথ্য লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫. শ্রেণি শিক্ষকের পাঠানো নোটিশ তালিকা
   * Endpoint: GET /api/teacher/class-notices
   */
  router.get("/api/teacher/class-notices", teacherOrAdmin, async (req, res) => {
    try {
      const email = String(req.authUser?.email || "").trim().toLowerCase();
      const isAdmin = isAdminUser(req.authUser);

      const query = isAdmin
        ? { senderRole: "class_teacher" }
        : {
            senderRole: "class_teacher",
            senderEmail: { $regex: new RegExp(`^${escapeRegex(email)}$`, "i") },
          };

      const notices = await noticesCollection
        .find(query)
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();

      res.json({
        success: true,
        notices: notices.map((n) => ({ ...n, _id: String(n._id) })),
      });
    } catch (err) {
      console.error("GET /api/teacher/class-notices error:", err);
      res.status(500).json({
        success: false,
        message: "শ্রেণি নোটিশ লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৬. শ্রেণি শিক্ষক কর্তৃক অফিসিয়াল নোটিশ প্রেরণ (অ্যাসাইনকৃত শ্রেণি বা উক্ত শ্রেণির নির্দিষ্ট শিক্ষার্থী)
   * Endpoint: POST /api/teacher/class-notices
   */
  router.post("/api/teacher/class-notices", teacherOrAdmin, async (req, res) => {
    try {
      const {
        title,
        description = "",
        category = "academic",
        priority = "normal",
        audienceType = "class_students",
        targetClass,
        targetStudentId = "",
        attachmentUrl = "",
      } = req.body || {};

      if (!title || !String(title).trim()) {
        return res.status(400).json({
          success: false,
          message: "নোটিশের শিরোনাম প্রদান করা আবশ্যক।",
        });
      }

      const cleanClass = String(targetClass || "").trim();
      if (!cleanClass) {
        return res.status(400).json({
          success: false,
          message: "লক্ষ্য শ্রেণি নির্বাচন করুন।",
        });
      }

      if (
        audienceType !== "class_students" &&
        audienceType !== "specific_student"
      ) {
        return res.status(400).json({
          success: false,
          message:
            "শ্রেণি শিক্ষক শুধুমাত্র নিজ শ্রেণির সকল শিক্ষার্থী অথবা নির্দিষ্ট শিক্ষার্থীর নিকট নোটিশ পাঠাতে পারবেন।",
        });
      }

      const email = String(req.authUser?.email || "").trim().toLowerCase();
      const isAdmin = isAdminUser(req.authUser);

      // যাচাই: শিক্ষক এই শ্রেণির অ্যাসাইনকৃত শ্রেণি শিক্ষক কিনা
      if (!isAdmin) {
        const assignment = await classTeacherAssignmentsCollection.findOne({
          teacherEmail: { $regex: new RegExp(`^${escapeRegex(email)}$`, "i") },
          className: cleanClass,
          isActive: { $ne: false },
        });
        if (!assignment) {
          return res.status(403).json({
            success: false,
            message: `আপনি "${cleanClass}" শ্রেণির নির্ধারিত শ্রেণি শিক্ষক নন।`,
          });
        }
      }

      let resolvedStudentName = null;
      let resolvedStudentId = null;

      // নির্দিষ্ট শিক্ষার্থী হলে যাচাই করতে হবে যে শিক্ষার্থীটি অবশ্যই এই অ্যাসাইনকৃত শ্রেণির!
      if (audienceType === "specific_student") {
        const cleanSid = String(targetStudentId || "").trim();
        if (!cleanSid) {
          return res.status(400).json({
            success: false,
            message: "নির্দিষ্ট শিক্ষার্থী নির্বাচন করুন।",
          });
        }

        const student = await studentsCollection.findOne({
          studentId: cleanSid,
          status: { $regex: /^approved$/i },
          activity: "active",
        });

        if (!student) {
          return res.status(404).json({
            success: false,
            message: "নির্বাচিত শিক্ষার্থী পাওয়া যায়নি।",
          });
        }

        const studentProfile = extractStudentProfile(student);
        if (
          normalizeClassStr(studentProfile.className) !==
          normalizeClassStr(cleanClass)
        ) {
          return res.status(403).json({
            success: false,
            message: `শিক্ষার্থী (${studentProfile.name}) আপনার অ্যাসাইনকৃত "${cleanClass}" শ্রেণির নয়।`,
          });
        }

        resolvedStudentId = studentProfile.studentId;
        resolvedStudentName = studentProfile.name;
      }

      const now = new Date();
      const newNotice = {
        title: String(title).trim(),
        description: String(description || "").trim(),
        category: String(category || "academic").trim().toLowerCase(),
        priority: String(priority || "normal").trim().toLowerCase(),
        audienceType,
        targetClass: cleanClass,
        targetDivision: null,
        targetStudentId: resolvedStudentId,
        targetStudentName: resolvedStudentName,
        showInTicker: false, // শ্রেণি নোটিশ কখনোই হোমপেজ টিকারে যাবে না
        isActive: true,
        publishDate: now,
        expiryDate: null,
        attachmentUrl: String(attachmentUrl || "").trim(),
        senderRole: "class_teacher",
        senderEmail: email,
        senderName: req.authUser?.name || "শ্রেণি শিক্ষক",
        createdBy: req.authUser?.name || "শ্রেণি শিক্ষক",
        createdAt: now,
        updatedAt: now,
      };

      const result = await noticesCollection.insertOne(newNotice);

      res.status(201).json({
        success: true,
        message:
          audienceType === "specific_student"
            ? `${resolvedStudentName}-এর নিকট অফিসিয়াল নোটিশ সফলভাবে পাঠানো হয়েছে।`
            : `"${cleanClass}" শ্রেণির সকল শিক্ষার্থীর নিকট অফিসিয়াল নোটিশ সফলভাবে পাঠানো হয়েছে।`,
        notice: { ...newNotice, _id: String(result.insertedId) },
      });
    } catch (err) {
      console.error("POST /api/teacher/class-notices error:", err);
      res.status(500).json({
        success: false,
        message: "শ্রেণি নোটিশ পাঠাতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৭. শ্রেণি শিক্ষকের নিজের পাঠানো নোটিশ মুছে ফেলা
   * Endpoint: DELETE /api/teacher/class-notices/:id
   */
  router.delete(
    "/api/teacher/class-notices/:id",
    teacherOrAdmin,
    async (req, res) => {
      try {
        const { id } = req.params;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            message: "অকার্যকর নোটিশ আইডি।",
          });
        }

        const existing = await noticesCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!existing) {
          return res.status(404).json({
            success: false,
            message: "নোটিশ পাওয়া যায়নি।",
          });
        }

        const email = String(req.authUser?.email || "").trim().toLowerCase();
        const isOwner =
          existing.senderRole === "class_teacher" &&
          String(existing.senderEmail || "").toLowerCase() === email;

        if (!isOwner && !isAdminUser(req.authUser)) {
          return res.status(403).json({
            success: false,
            message: "এই নোটিশটি মুছে ফেলার অনুমতি আপনার নেই।",
          });
        }

        await noticesCollection.deleteOne({ _id: new ObjectId(id) });

        res.json({
          success: true,
          message: "নোটিশ সফলভাবে মুছে ফেলা হয়েছে।",
        });
      } catch (err) {
        console.error("DELETE /api/teacher/class-notices/:id error:", err);
        res.status(500).json({
          success: false,
          message: "নোটিশ মুছে ফেলতে সমস্যা হয়েছে।",
        });
      }
    },
  );

  return router;
}

module.exports = classTeacherRoutes;
