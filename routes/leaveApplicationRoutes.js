const express = require("express");
const { ObjectId } = require("mongodb");
const institutionConfig = require("../config/institutionConfig");
const { requireRolesOrPermissions } = require("../middleware/authMiddleware");
const { isValidDateStr, getDhakaTime } = require("../utils/attendanceConfig");
const {
  DEFAULT_YEARLY_CASUAL_LEAVE_DAYS,
  toEnglishDigits,
  calculateInclusiveDays,
  getBengaliWeekdayFromDateStr,
  getTeacherYearlyCasualLeaveSummary,
  generateNextLeaveApplicationNo,
  validateLeaveApplicationForAttendance,
  syncApprovedLeaveToAttendance,
  unsyncApprovedLeaveFromAttendance,
} = require("../utils/leaveSummaryHelper");

const DEFAULT_SUBJECTS = {
  advance: "অগ্রিম ছুটির জন্য আবেদন।",
  past: "অতিবাহিত/অনুপস্থিত ছুটির অনুমোদনের জন্য আবেদন।",
};

function escapeRegex(str = "") {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLeaveType(raw = "advance") {
  const clean = String(raw || "advance").trim().toLowerCase();
  if (
    clean === "past" ||
    clean === "post_facto" ||
    clean === "post-leave" ||
    clean === "absence_resolution"
  ) {
    return "past";
  }
  return "advance";
}

function createLeaveApplicationRoutes(collections, authHelpers = {}, database) {
  const router = express.Router();
  const {
    teachersCollection,
    usersCollection,
    countersCollection,
    teacherLeavesCollection,
    teacherAttendanceCollection,
    offDaysCollection,
  } = collections;

  const leaveApplicationsCollection =
    collections.leaveApplicationsCollection ||
    (database ? database.collection("leave_applications") : null);

  const getAuthUser = authHelpers?.getAuthUser;

  const requireAdminLeaveAccess = getAuthUser
    ? requireRolesOrPermissions(getAuthUser, {
        roles: ["admin", "superadmin"],
        permissions: ["manage_users", "manage_teachers", "manage_attendance"],
      })
    : (req, res) =>
        res.status(401).json({
          success: false,
          message: "অনুমতি নেই।",
        });

  /**
   * Resolves the authenticated teacher profile from teachersCollection / usersCollection.
   */
  async function resolveTeacherProfile(req, body = {}) {
    const email =
      req.headers["x-user-email"] ||
      body.teacherEmail ||
      body.email ||
      req.query.teacherEmail ||
      req.query.email;

    if (!email) return null;
    const cleanEmail = String(email).trim().toLowerCase();
    const emailRegex = new RegExp(`^${escapeRegex(cleanEmail)}$`, "i");

    let teacherDoc = teachersCollection
      ? await teachersCollection.findOne({ email: { $regex: emailRegex } })
      : null;

    let userDoc = usersCollection
      ? await usersCollection.findOne({ email: { $regex: emailRegex } })
      : null;

    if (!teacherDoc && !userDoc) return null;

    const rawCustomId = String(
      teacherDoc?.teacherId ||
        teacherDoc?.idNo ||
        userDoc?.teacherId ||
        "",
    ).trim();

    const resolvedId =
      rawCustomId && !/^[a-f\d]{24}$/i.test(rawCustomId)
        ? rawCustomId
        : `${institutionConfig.name.short}-T-${String(
            teacherDoc?._id || userDoc?._id || "001",
          )
            .slice(-4)
            .toUpperCase()}`;

    const resolvedName =
      teacherDoc?.fullName ||
      teacherDoc?.name ||
      userDoc?.name ||
      cleanEmail.split("@")[0];

    const resolvedDepartment = String(
      teacherDoc?.department ||
        teacherDoc?.subject ||
        teacherDoc?.division ||
        "",
    ).trim();

    const resolvedDesignation = String(
      teacherDoc?.designation || userDoc?.designation || "শিক্ষক",
    ).trim();

    return {
      email: cleanEmail,
      mongoId: String(teacherDoc?._id || userDoc?._id || ""),
      teacherId: resolvedId,
      name: resolvedName,
      department: resolvedDepartment,
      designation: resolvedDesignation,
    };
  }

  function formatDoc(doc) {
    if (!doc) return null;
    return {
      ...doc,
      _id: doc._id.toString(),
      id: doc._id.toString(),
    };
  }

  /**
   * ============================================================================
   * 1. TEACHER: Live Yearly Casual Leave Summary + Profile
   * Endpoint: GET /api/leave-applications/summary?year=2026
   * ============================================================================
   */
  router.get("/api/leave-applications/summary", async (req, res) => {
    try {
      const teacher = await resolveTeacherProfile(req);
      if (!teacher) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const currentYear = Number(getDhakaTime().dateStr.slice(0, 4));
      const targetYear =
        parseInt(toEnglishDigits(String(req.query.year || "")), 10) ||
        currentYear;

      const summary = await getTeacherYearlyCasualLeaveSummary({
        leaveApplicationsCollection,
        teacherEmail: teacher.email,
        year: targetYear,
        currentApprovedDays: null,
      });

      return res.status(200).json({
        success: true,
        year: targetYear,
        teacher,
        summary,
      });
    } catch (error) {
      console.error("GET /api/leave-applications/summary error:", error);
      return res.status(500).json({
        success: false,
        message: "ছুটির সারাংশ লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * ============================================================================
   * 2. TEACHER: Submit New Leave Application (Advance or Past)
   * Endpoint: POST /api/leave-applications
   * ============================================================================
   */
  router.post("/api/leave-applications", async (req, res) => {
    try {
      const body = req.body || {};
      const teacher = await resolveTeacherProfile(req, body);
      if (!teacher) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      if (!leaveApplicationsCollection) {
        return res.status(503).json({
          success: false,
          message: "ছুটির আবেদন সংরক্ষণ ব্যবস্থা প্রস্তুত নয়।",
        });
      }

      const leaveType = normalizeLeaveType(body.leaveType);
      const todayStr = getDhakaTime().dateStr;
      const applicationDate = isValidDateStr(String(body.applicationDate || "").trim())
        ? String(body.applicationDate).trim()
        : todayStr;
      const fromDate = String(body.fromDate || "").trim();
      const toDate = String(body.toDate || "").trim();
      const department = String(body.department || teacher.department || "").trim();
      const reason = String(body.reason || "").trim();
      const subject =
        String(body.subject || "").trim() || DEFAULT_SUBJECTS[leaveType];

      if (!isValidDateStr(fromDate) || !isValidDateStr(toDate)) {
        return res.status(400).json({
          success: false,
          message: "সঠিক শুরুর তারিখ ও শেষের তারিখ নির্বাচন করুন।",
        });
      }

      if (toDate < fromDate) {
        return res.status(400).json({
          success: false,
          message: "শেষের তারিখ শুরুর তারিখের আগে হতে পারবে না।",
        });
      }

      if (!department) {
        return res.status(400).json({
          success: false,
          message: "আপনার বিভাগ উল্লেখ করা বাধ্যতামূলক।",
        });
      }

      if (!reason) {
        return res.status(400).json({
          success: false,
          message: "ছুটির কারণ উল্লেখ করা বাধ্যতামূলক।",
        });
      }

      const totalDays = calculateInclusiveDays(fromDate, toDate);
      if (totalDays <= 0 || totalDays > 90) {
        return res.status(400).json({
          success: false,
          message: "ছুটির মোট দিন সংখ্যা ১ থেকে ৯০ দিনের মধ্যে হতে হবে।",
        });
      }

      const fromDay =
        String(body.fromDay || "").trim() || getBengaliWeekdayFromDateStr(fromDate);
      const toDay =
        String(body.toDay || "").trim() || getBengaliWeekdayFromDateStr(toDate);
      const year = Number(fromDate.slice(0, 4));

      // Compute read-only summary strictly on backend (ignore any client-sent summary values)
      const leaveSummary = await getTeacherYearlyCasualLeaveSummary({
        leaveApplicationsCollection,
        teacherEmail: teacher.email,
        year,
        currentApprovedDays: null,
      });

      const now = new Date();
      const doc = {
        application_no: null,
        yearlySerial: null,
        year,
        leaveType,
        applicationDate,
        subject,
        department,
        reason,
        fromDate,
        fromDay,
        toDate,
        toDay,
        totalDays,
        approvedDays: null,
        teacherEmail: teacher.email,
        teacherMongoId: teacher.mongoId,
        teacherName: teacher.name,
        teacherId: teacher.teacherId,
        teacherDesignation: teacher.designation,
        status: "pending",
        adminRemarks: "",
        approvedBy: null,
        approvedAt: null,
        leaveSummary,
        isUsedInAttendance: false,
        usedInAttendanceAt: null,
        attendanceResolutionId: null,
        syncedLeaveId: null,
        createdAt: now,
        updatedAt: now,
      };

      const insertRes = await leaveApplicationsCollection.insertOne(doc);
      doc._id = insertRes.insertedId;

      return res.status(201).json({
        success: true,
        message: "আপনার ছুটির আবেদন সফলভাবে জমা হয়েছে এবং অনুমোদনের জন্য অপেক্ষমাণ আছে।",
        data: formatDoc(doc),
      });
    } catch (error) {
      console.error("POST /api/leave-applications error:", error);
      return res.status(500).json({
        success: false,
        message: "ছুটির আবেদন জমা দিতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * ============================================================================
   * 3. TEACHER: List Logged-in Teacher's Leave Applications (with live summary)
   * Endpoint: GET /api/leave-applications/my
   * ============================================================================
   */
  router.get("/api/leave-applications/my", async (req, res) => {
    try {
      const teacher = await resolveTeacherProfile(req);
      if (!teacher) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const yearParam = req.query.year
        ? parseInt(toEnglishDigits(String(req.query.year)), 10)
        : null;

      const filter = { teacherEmail: teacher.email };
      if (yearParam && Number.isFinite(yearParam)) {
        filter.year = yearParam;
      }

      const docs = leaveApplicationsCollection
        ? await leaveApplicationsCollection
            .find(filter)
            .sort({ createdAt: -1 })
            .limit(100)
            .toArray()
        : [];

      const currentYear =
        yearParam || Number(getDhakaTime().dateStr.slice(0, 4));
      const liveSummary = await getTeacherYearlyCasualLeaveSummary({
        leaveApplicationsCollection,
        teacherEmail: teacher.email,
        year: currentYear,
        currentApprovedDays: null,
      });

      // Attach accurate live summary for pending applications (approved apps preserve their approved snapshot)
      const applications = await Promise.all(
        docs.map(async (doc) => {
          const item = formatDoc(doc);
          if (doc.status !== "approved") {
            item.leaveSummary = await getTeacherYearlyCasualLeaveSummary({
              leaveApplicationsCollection,
              teacherEmail: teacher.email,
              year: doc.year || currentYear,
              currentApprovedDays: null,
              excludeApplicationId: doc._id,
            });
          }
          return item;
        }),
      );

      return res.status(200).json({
        success: true,
        teacher,
        year: currentYear,
        summary: liveSummary,
        count: applications.length,
        data: applications,
      });
    } catch (error) {
      console.error("GET /api/leave-applications/my error:", error);
      return res.status(500).json({
        success: false,
        message: "আপনার ছুটির আবেদন তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * ============================================================================
   * 4. TEACHER: Strict Attendance Modal Application No. Verification
   * Endpoint: GET /api/leave-applications/verify-for-attendance?applicationNo=052601
   * ============================================================================
   */
  router.get(
    "/api/leave-applications/verify-for-attendance",
    async (req, res) => {
      try {
        const teacher = await resolveTeacherProfile(req);
        if (!teacher) {
          return res.status(401).json({
            success: false,
            message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
          });
        }

        const applicationNo = String(req.query.applicationNo || "").trim();
        const check = await validateLeaveApplicationForAttendance({
          leaveApplicationsCollection,
          teacherEmail: teacher.email,
          applicationNo,
        });

        if (!check.valid) {
          return res.status(check.statusCode || 400).json({
            success: false,
            message: check.message,
            expectedApplicationNo: check.expectedApplicationNo || null,
          });
        }

        return res.status(200).json({
          success: true,
          message: `আবেদন নং ${check.application.application_no} যাচাই সম্পন্ন হয়েছে।`,
          data: check.application,
        });
      } catch (error) {
        console.error(
          "GET /api/leave-applications/verify-for-attendance error:",
          error,
        );
        return res.status(500).json({
          success: false,
          message: "আবেদন নম্বর যাচাই করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  /**
   * ============================================================================
   * 5. ADMIN: List All Leave Applications (with status/teacher/year/search filters)
   * Endpoint: GET /api/admin/leave-applications
   * ============================================================================
   */
  router.get(
    "/api/admin/leave-applications",
    requireAdminLeaveAccess,
    async (req, res) => {
      try {
        const statusFilter = String(req.query.status || "all")
          .trim()
          .toLowerCase();
        const teacherEmailFilter = String(req.query.teacherEmail || "")
          .trim()
          .toLowerCase();
        const leaveTypeFilter = String(req.query.leaveType || "all")
          .trim()
          .toLowerCase();
        const yearParam = String(req.query.year || "").trim();
        const search = String(req.query.search || "").trim();

        const filter = {};
        if (["pending", "approved", "rejected"].includes(statusFilter)) {
          filter.status = statusFilter;
        }
        if (teacherEmailFilter && teacherEmailFilter !== "all") {
          filter.teacherEmail = teacherEmailFilter;
        }
        if (["advance", "past"].includes(leaveTypeFilter)) {
          filter.leaveType = leaveTypeFilter;
        }
        if (yearParam && yearParam !== "all") {
          const parsedYr = parseInt(toEnglishDigits(yearParam), 10);
          if (Number.isFinite(parsedYr)) {
            filter.year = parsedYr;
          }
        }
        if (search) {
          const rx = new RegExp(escapeRegex(search), "i");
          filter.$or = [
            { teacherName: { $regex: rx } },
            { teacherId: { $regex: rx } },
            { teacherEmail: { $regex: rx } },
            { application_no: { $regex: rx } },
            { department: { $regex: rx } },
            { reason: { $regex: rx } },
          ];
        }

        const [docs, totalCount, pendingCount, approvedCount, rejectedCount] =
          await Promise.all([
            leaveApplicationsCollection
              .find(filter)
              .sort({ createdAt: -1 })
              .limit(300)
              .toArray(),
            leaveApplicationsCollection.countDocuments({}),
            leaveApplicationsCollection.countDocuments({ status: "pending" }),
            leaveApplicationsCollection.countDocuments({ status: "approved" }),
            leaveApplicationsCollection.countDocuments({ status: "rejected" }),
          ]);

        // Refresh live summary for pending rows so Admin always sees up-to-date usedDays before approving
        const enriched = await Promise.all(
          docs.map(async (doc) => {
            const formatted = formatDoc(doc);
            if (doc.status !== "approved") {
              formatted.leaveSummary = await getTeacherYearlyCasualLeaveSummary({
                leaveApplicationsCollection,
                teacherEmail: doc.teacherEmail,
                year: doc.year,
                currentApprovedDays: null,
                excludeApplicationId: doc._id,
              });
            }
            return formatted;
          }),
        );

        return res.status(200).json({
          success: true,
          metrics: {
            total: totalCount,
            pending: pendingCount,
            approved: approvedCount,
            rejected: rejectedCount,
          },
          yearlyCasualLeaveDays: DEFAULT_YEARLY_CASUAL_LEAVE_DAYS,
          count: enriched.length,
          data: enriched,
        });
      } catch (error) {
        console.error("GET /api/admin/leave-applications error:", error);
        return res.status(500).json({
          success: false,
          message: "ছুটির আবেদনসমূহ লোড করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  /**
   * ============================================================================
   * 6. ADMIN: Edit Any Field of a Leave Application
   * Endpoint: PUT /api/admin/leave-applications/:id
   * ============================================================================
   */
  router.put(
    "/api/admin/leave-applications/:id",
    requireAdminLeaveAccess,
    async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            message: "সঠিক আবেদন আইডি প্রদান করুন।",
          });
        }

        const existing = await leaveApplicationsCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!existing) {
          return res.status(404).json({
            success: false,
            message: "ছুটির আবেদন পাওয়া যায়নি।",
          });
        }

        const body = req.body || {};
        const leaveType =
          body.leaveType !== undefined
            ? normalizeLeaveType(body.leaveType)
            : existing.leaveType;
        const applicationDate = isValidDateStr(String(body.applicationDate || "").trim())
          ? String(body.applicationDate).trim()
          : existing.applicationDate;
        const fromDate = isValidDateStr(String(body.fromDate || "").trim())
          ? String(body.fromDate).trim()
          : existing.fromDate;
        const toDate = isValidDateStr(String(body.toDate || "").trim())
          ? String(body.toDate).trim()
          : existing.toDate;

        if (toDate < fromDate) {
          return res.status(400).json({
            success: false,
            message: "শেষের তারিখ শুরুর তারিখের আগে হতে পারবে না।",
          });
        }

        const computedDays = calculateInclusiveDays(fromDate, toDate);
        const totalDays =
          body.totalDays !== undefined &&
          Number.isFinite(Number(body.totalDays)) &&
          Number(body.totalDays) > 0
            ? Math.floor(Number(body.totalDays))
            : computedDays || existing.totalDays;

        const subject =
          body.subject !== undefined
            ? String(body.subject).trim() || DEFAULT_SUBJECTS[leaveType]
            : existing.subject;
        const department =
          body.department !== undefined
            ? String(body.department).trim()
            : existing.department;
        const reason =
          body.reason !== undefined
            ? String(body.reason).trim()
            : existing.reason;
        const teacherName =
          body.teacherName !== undefined
            ? String(body.teacherName).trim()
            : existing.teacherName;
        const teacherId =
          body.teacherId !== undefined
            ? String(body.teacherId).trim()
            : existing.teacherId;
        const adminRemarks =
          body.adminRemarks !== undefined
            ? String(body.adminRemarks).trim()
            : existing.adminRemarks || "";

        const fromDay =
          body.fromDay !== undefined && String(body.fromDay).trim()
            ? String(body.fromDay).trim()
            : getBengaliWeekdayFromDateStr(fromDate);
        const toDay =
          body.toDay !== undefined && String(body.toDay).trim()
            ? String(body.toDay).trim()
            : getBengaliWeekdayFromDateStr(toDate);
        const year = Number(fromDate.slice(0, 4)) || existing.year;

        let approvedDays = existing.approvedDays;
        if (body.approvedDays !== undefined && body.approvedDays !== "") {
          const parsedApproved = parseInt(String(body.approvedDays), 10);
          if (Number.isFinite(parsedApproved) && parsedApproved >= 0) {
            approvedDays = parsedApproved;
          }
        } else if (existing.status === "approved" && approvedDays === null) {
          approvedDays = totalDays;
        }

        const updatedSummary = await getTeacherYearlyCasualLeaveSummary({
          leaveApplicationsCollection,
          teacherEmail: existing.teacherEmail,
          year,
          currentApprovedDays:
            existing.status === "approved" ? approvedDays : null,
          excludeApplicationId: existing._id,
          approvedBeforeDate:
            existing.status === "approved" ? existing.approvedAt : null,
        });

        const now = new Date();
        const updates = {
          leaveType,
          applicationDate,
          subject,
          department,
          reason,
          fromDate,
          fromDay,
          toDate,
          toDay,
          totalDays,
          approvedDays,
          teacherName,
          teacherId,
          adminRemarks,
          year,
          leaveSummary: updatedSummary,
          updatedAt: now,
        };

        // If already approved, re-sync updated dates/days into teacherattendance & teacher_leaves
        if (existing.status === "approved") {
          const syncRes = await syncApprovedLeaveToAttendance({
            applicationDoc: { ...existing, ...updates },
            teacherLeavesCollection,
            teacherAttendanceCollection,
            offDaysCollection,
          });
          updates.syncedLeaveId = syncRes.syncedLeaveId;
          updates.isUsedInAttendance = true;
          updates.usedInAttendanceAt = existing.usedInAttendanceAt || now;
        }

        await leaveApplicationsCollection.updateOne(
          { _id: existing._id },
          { $set: updates },
        );

        return res.status(200).json({
          success: true,
          message: "ছুটির আবেদন সফলভাবে হালনাগাদ করা হয়েছে।",
          data: formatDoc({ ...existing, ...updates }),
        });
      } catch (error) {
        console.error("PUT /api/admin/leave-applications/:id error:", error);
        return res.status(500).json({
          success: false,
          message: "ছুটির আবেদন হালনাগাদ করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  /**
   * ============================================================================
   * 7. ADMIN: Approve Application -> Generate Unique `application_no` + Auto-Sync Attendance
   * Endpoint: PATCH /api/admin/leave-applications/:id/approve
   * ============================================================================
   */
  router.patch(
    "/api/admin/leave-applications/:id/approve",
    requireAdminLeaveAccess,
    async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            message: "সঠিক আবেদন আইডি প্রদান করুন।",
          });
        }

        const existing = await leaveApplicationsCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!existing) {
          return res.status(404).json({
            success: false,
            message: "ছুটির আবেদন পাওয়া যায়নি।",
          });
        }

        const body = req.body || {};
        const now = new Date();
        const year =
          Number(String(existing.fromDate || "").slice(0, 4)) ||
          existing.year ||
          Number(getDhakaTime().dateStr.slice(0, 4));

        const requestedApprovedDays =
          body.approvedDays !== undefined && body.approvedDays !== ""
            ? parseInt(String(body.approvedDays), 10)
            : existing.approvedDays ?? existing.totalDays;

        const finalApprovedDays =
          Number.isFinite(requestedApprovedDays) && requestedApprovedDays > 0
            ? requestedApprovedDays
            : Math.max(1, Number(existing.totalDays) || 1);

        const adminRemarks =
          body.adminRemarks !== undefined
            ? String(body.adminRemarks).trim()
            : existing.adminRemarks || "";

        // Generate unique numeric `application_no` atomically ONLY if not already assigned
        let application_no = existing.application_no;
        let yearlySerial = existing.yearlySerial;
        if (!application_no) {
          const generated = await generateNextLeaveApplicationNo({
            countersCollection,
            leaveApplicationsCollection,
            teacherEmail: existing.teacherEmail,
            teacherId: existing.teacherId,
            year,
          });
          application_no = generated.application_no;
          yearlySerial = generated.yearlySerial;
        }

        // Compute final 6-column summary strictly from previously approved applications in this year
        const leaveSummary = await getTeacherYearlyCasualLeaveSummary({
          leaveApplicationsCollection,
          teacherEmail: existing.teacherEmail,
          year,
          currentApprovedDays: finalApprovedDays,
          excludeApplicationId: existing._id,
        });

        const approvedPayload = {
          application_no,
          yearlySerial,
          year,
          status: "approved",
          approvedDays: finalApprovedDays,
          adminRemarks,
          approvedBy: req.authUser?.email || "admin",
          approvedAt: existing.approvedAt || now,
          leaveSummary,
          isUsedInAttendance: true,
          usedInAttendanceAt: now,
          updatedAt: now,
        };

        // Immediately sync BOTH `advance` and `past` approved dates into `teacherattendance` & `teacher_leaves`
        const syncResult = await syncApprovedLeaveToAttendance({
          applicationDoc: { ...existing, ...approvedPayload },
          teacherLeavesCollection,
          teacherAttendanceCollection,
          offDaysCollection,
        });

        approvedPayload.syncedLeaveId = syncResult.syncedLeaveId;

        await leaveApplicationsCollection.updateOne(
          { _id: existing._id },
          { $set: approvedPayload },
        );

        return res.status(200).json({
          success: true,
          message: `ছুটির আবেদন অনুমোদিত হয়েছে (আবেদন নং: ${application_no}) এবং হাজিরায় স্বয়ংক্রিয়ভাবে যুক্ত করা হয়েছে।`,
          syncedDates: syncResult.dates,
          data: formatDoc({ ...existing, ...approvedPayload }),
        });
      } catch (error) {
        console.error(
          "PATCH /api/admin/leave-applications/:id/approve error:",
          error,
        );
        return res.status(500).json({
          success: false,
          message: "ছুটির আবেদন অনুমোদন করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  /**
   * ============================================================================
   * 8. ADMIN: Reject Application
   * Endpoint: PATCH /api/admin/leave-applications/:id/reject
   * ============================================================================
   */
  router.patch(
    "/api/admin/leave-applications/:id/reject",
    requireAdminLeaveAccess,
    async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            message: "সঠিক আবেদন আইডি প্রদান করুন।",
          });
        }

        const existing = await leaveApplicationsCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!existing) {
          return res.status(404).json({
            success: false,
            message: "ছুটির আবেদন পাওয়া যায়নি।",
          });
        }

        // If it was previously approved, clean up synced attendance LEAVE markers
        if (existing.status === "approved") {
          await unsyncApprovedLeaveFromAttendance({
            applicationId: existing._id.toString(),
            syncedLeaveId: existing.syncedLeaveId,
            teacherLeavesCollection,
            teacherAttendanceCollection,
          });
        }

        const adminRemarks = String(req.body?.adminRemarks || "").trim();
        const now = new Date();
        const updates = {
          status: "rejected",
          approvedDays: 0,
          adminRemarks,
          isUsedInAttendance: false,
          syncedLeaveId: null,
          updatedAt: now,
        };

        await leaveApplicationsCollection.updateOne(
          { _id: existing._id },
          { $set: updates },
        );

        return res.status(200).json({
          success: true,
          message: "ছুটির আবেদন প্রত্যাখ্যান করা হয়েছে।",
          data: formatDoc({ ...existing, ...updates }),
        });
      } catch (error) {
        console.error(
          "PATCH /api/admin/leave-applications/:id/reject error:",
          error,
        );
        return res.status(500).json({
          success: false,
          message: "ছুটির আবেদন প্রত্যাখ্যান করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  /**
   * ============================================================================
   * 9. ADMIN: Delete Application (and unsync any attendance LEAVE markers)
   * Endpoint: DELETE /api/admin/leave-applications/:id
   * ============================================================================
   */
  router.delete(
    "/api/admin/leave-applications/:id",
    requireAdminLeaveAccess,
    async (req, res) => {
      try {
        const id = req.params.id;
        if (!ObjectId.isValid(id)) {
          return res.status(400).json({
            success: false,
            message: "সঠিক আবেদন আইডি প্রদান করুন।",
          });
        }

        const existing = await leaveApplicationsCollection.findOne({
          _id: new ObjectId(id),
        });
        if (!existing) {
          return res.status(404).json({
            success: false,
            message: "ছুটির আবেদন পাওয়া যায়নি।",
          });
        }

        await unsyncApprovedLeaveFromAttendance({
          applicationId: existing._id.toString(),
          syncedLeaveId: existing.syncedLeaveId,
          teacherLeavesCollection,
          teacherAttendanceCollection,
        });

        await leaveApplicationsCollection.deleteOne({ _id: existing._id });

        return res.status(200).json({
          success: true,
          message: "ছুটির আবেদন মুছে ফেলা হয়েছে।",
          deletedId: id,
        });
      } catch (error) {
        console.error("DELETE /api/admin/leave-applications/:id error:", error);
        return res.status(500).json({
          success: false,
          message: "ছুটির আবেদন মুছতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  return router;
}

module.exports = createLeaveApplicationRoutes;
