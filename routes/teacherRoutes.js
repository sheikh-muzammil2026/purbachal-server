const express = require("express");
const institutionConfig = require("../config/institutionConfig");
const { ObjectId } = require("mongodb");
const { requireAuth } = require("../middleware/authMiddleware");
const {
  isWithinMadrasaGeofence,
  isValidDateStr,
  getDayOfWeekFromDateStr,
  expandDateRange,
  getDhakaTime,
  isMultiShiftCategory,
  isWeeklyOffDay,
  getDisabledShiftsForDate,
  getActiveShiftIdsForDate,
  getNonResidentialCheckInCutoff,
  evaluateCheckInStatus,
  evaluateCheckOutStatus,
  MADRASA_LOCATION,
  ATTENDANCE_RULES,
  RESIDENTIAL_ATTENDANCE_RULES,
  HIFZ_ATTENDANCE_RULES,
  getTeacherCategory,
  getTeacherShiftRules,
  evaluateTeacherShiftCheckIn,
  evaluateTeacherShiftCheckOut,
  getActiveTeacherShift,
} = require("../utils/attendanceConfig");
const {
  getOffDayForDate,
  getOffDaysMapForMonth,
  getOffDaysMapForYear,
} = require("../utils/offDayHelpers");
const {
  hasCheckedInOnRecord,
  isLeaveRecord,
  resolveAdvanceLeaveDates,
  findPreviousUnresolvedAbsences,
  buildMonthlyTeacherSheets,
} = require("../utils/teacherAttendanceService");
const {
  toEnglishDigits,
  validateLeaveApplicationForAttendance,
} = require("../utils/leaveSummaryHelper");

function teacherRoutes(collections, authHelpers = {}) {
  const router = express.Router();
  const {
    teachersCollection,
    teacherAttendanceCollection,
    usersCollection,
    offDaysCollection,
    teacherLeavesCollection,
    leaveApplicationsCollection,
  } = collections;
  const getAuthUser = authHelpers?.getAuthUser;

  function normalizeDesignation(rawDesignation = "") {
    const d = String(rawDesignation || "").trim();
    const lower = d.toLowerCase();
    if (lower === "residential_teacher") return "আবাসিক শিক্ষক";
    if (lower === "hifz_teacher") return "হিফজ শিক্ষক";
    if (
      lower === "teacher" ||
      lower === "admin" ||
      lower === "superadmin" ||
      lower === "super_admin"
    ) {
      return "অনাবাসিক শিক্ষক";
    }
    return d || "শিক্ষক";
  }

  function formatFallbackTeacherId(index = 0, rawDoc = null) {
    const customId = String(rawDoc?.teacherId || rawDoc?.idNo || "").trim();
    if (customId && !/^[a-f\d]{24}$/i.test(customId)) {
      return customId;
    }
    return `${institutionConfig.name.short}-T-${String(index + 1).padStart(3, "0")}`;
  }

  /**
   * শিক্ষকের প্রোফাইল সেভ বা আপডেট করা (POST / Upsert)
   * Endpoint: POST /api/teacher/profile
   */
  router.post("/api/teacher/profile", async (req, res) => {
    try {
      const {
        email,
        teacherId,
        fullName,
        nameEnglish,
        designation,
        phone,
        dateOfBirth,
        bloodGroup,
        address,
        addressDetails,
        bankAccount,
        bio,
        profileImage,
        socialLinks,
        academic,
        experience,
        publications,
        isPublicView,
        hardSkills,
        softSkills,
        edTechSkills,
        certifications,
        awards,
        references,
      } = req.body;

      if (!email || !fullName) {
        return res.status(400).json({
          success: false,
          message: "প্রয়োজনীয় তথ্য (ইমেইল ও নাম) প্রদান করুন।",
        });
      }

      const cleanEmail = String(email).trim();
      const cleanTeacherId = teacherId !== undefined ? String(teacherId).trim() : undefined;

      if (cleanTeacherId) {
        const duplicate = await teachersCollection.findOne({
          teacherId: { $regex: new RegExp(`^${cleanTeacherId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
          email: { $not: new RegExp(`^${cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
        });
        if (duplicate) {
          return res.status(400).json({
            success: false,
            message: `এই শিক্ষক আইডি (${cleanTeacherId}) ইতিমধ্যে অন্য একজন শিক্ষকের প্রোফাইলে ব্যবহৃত হয়েছে। অনুগ্রহ করে স্বতন্ত্র আইডি প্রদান করুন।`,
          });
        }
      }

      const filter = { email: { $regex: new RegExp(`^${cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") } };
      const setFields = {
        email: cleanEmail,
        fullName,
        nameEnglish: nameEnglish || "",
        designation: normalizeDesignation(designation),
        phone: phone || "",
        address: address || "",
        addressDetails:
          addressDetails && typeof addressDetails === "object"
            ? addressDetails
            : {},
        bankAccount:
          bankAccount && typeof bankAccount === "object"
            ? bankAccount
            : bankAccount
            ? { accountNumber: String(bankAccount) }
            : {},
        bio: bio || "",
        profileImage: profileImage || "",
        socialLinks: socialLinks || {},
        academic: Array.isArray(academic) ? academic : [],
        experience: Array.isArray(experience) ? experience : [],
        publications: Array.isArray(publications) ? publications : [],
        hardSkills: hardSkills || "",
        softSkills: softSkills || "",
        edTechSkills: edTechSkills || "",
        certifications: Array.isArray(certifications) ? certifications : [],
        awards: Array.isArray(awards) ? awards : [],
        references: Array.isArray(references) ? references : [],
        isPublicView: isPublicView ?? true,
        updatedAt: new Date(),
      };

      if (cleanTeacherId !== undefined) {
        setFields.teacherId = cleanTeacherId;
      }
      if (dateOfBirth !== undefined) {
        setFields.dateOfBirth = dateOfBirth;
      }
      if (bloodGroup !== undefined) {
        setFields.bloodGroup = bloodGroup;
      }

      const updateDoc = {
        $set: setFields,
        $setOnInsert: {
          createdAt: new Date(),
        },
      };

      const result = await teachersCollection.updateOne(filter, updateDoc, {
        upsert: true,
      });

      if (cleanTeacherId && teacherAttendanceCollection) {
        await teacherAttendanceCollection
          .updateMany(
            { teacherEmail: { $regex: new RegExp(`^${cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") } },
            { $set: { teacherId: cleanTeacherId, teacherDesignation: setFields.designation } }
          )
          .catch(() => {});
      }

      res.status(200).json({
        success: true,
        message: "প্রোফাইল তথ্য সফলভাবে সেভ ও আপডেট করা হয়েছে।",
        data: result,
      });
    } catch (error) {
      console.error("Profile save error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে প্রোফাইল সেভ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * Strict self-only endpoint for a logged-in teacher to fetch their own ID card data.
   * Ignores all query/param overrides and strictly derives identity from req.authUser.
   * Endpoint: GET /api/teacher/my-id-card
   */
  const requireTeacherAuth = getAuthUser
    ? requireAuth(getAuthUser)
    : (req, res) =>
        res.status(401).json({
          success: false,
          message: "অননুমোদিত অনুরোধ। অনুগ্রহ করে লগইন করুন।",
        });

  router.get("/api/teacher/my-id-card", requireTeacherAuth, async (req, res) => {
    try {
      const authUser = req.authUser;
      const cleanEmail = String(authUser?.email || "").trim().toLowerCase();
      const authTeacherId = String(authUser?.teacherId || "").trim();

      if (!cleanEmail && !authTeacherId) {
        return res.status(401).json({
          success: false,
          message: "অননুমোদিত অনুরোধ। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const orFilters = [];
      if (cleanEmail) {
        const escapedEmail = cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        orFilters.push({ email: { $regex: new RegExp(`^${escapedEmail}$`, "i") } });
      }
      if (authTeacherId) {
        orFilters.push({ teacherId: authTeacherId });
      }

      const teacher = await teachersCollection.findOne({ $or: orFilters });

      if (!teacher) {
        return res.status(404).json({
          success: false,
          notLinked: true,
          message:
            "আপনার শিক্ষক প্রোফাইলটি এখনও সিস্টেমে যুক্ত করা হয়নি। আইডি কার্ড পেতে অনুগ্রহ করে প্রশাসনিক দফতরে যোগাযোগ করুন।",
        });
      }

      const resolvedPhoto =
        teacher.profileImage ||
        teacher.photo ||
        teacher.image ||
        authUser?.image ||
        "";

      const resolvedTeacherId =
        String(teacher.teacherId || teacher.idNo || authTeacherId || "").trim() ||
        "";

      return res.status(200).json({
        success: true,
        data: {
          _id: teacher._id,
          fullName: teacher.fullName || teacher.name || authUser?.name || "",
          name: teacher.name || teacher.fullName || authUser?.name || "",
          designation: normalizeDesignation(
            teacher.designation || authUser?.designation || "শিক্ষক",
          ),
          teacherId: resolvedTeacherId,
          idNo: resolvedTeacherId,
          phone: teacher.phone || teacher.mobile || "",
          dateOfBirth: teacher.dateOfBirth || teacher.dob || "",
          bloodGroup: teacher.bloodGroup || teacher.blood || "",
          profileImage: resolvedPhoto,
          image: resolvedPhoto,
          userImage: authUser?.image || "",
          joiningDate: teacher.joiningDate || "",
          status: teacher.status || "active",
        },
      });
    } catch (error) {
      console.error("Fetch teacher my-id-card error:", error);
      return res.status(500).json({
        success: false,
        message: "আইডি কার্ডের তথ্য লোড করতে সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * শিক্ষকের প্রোফাইল তথ্য আনা (GET)
   * Endpoint: GET /api/teacher/profile/:email
   */
  router.get("/api/teacher/profile/:email", async (req, res) => {
    try {
      const { email } = req.params;
      if (!email) {
        return res
          .status(400)
          .json({ success: false, message: "ইমেইল প্রয়োজন।" });
      }

      const teacher = await teachersCollection.findOne({ email });
      if (!teacher) {
        return res.status(404).json({
          success: false,
          message: "শিক্ষকের প্রোফাইল পাওয়া যায়নি।",
        });
      }

      res.status(200).json({
        success: true,
        data: teacher,
      });
    } catch (error) {
      console.error("Fetch profile error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * পাবলিক ফ্যাকাল্টি ও শিক্ষকদের তালিকা (GET)
   * Endpoints: GET /api/faculty, GET /api/teachers
   */
  const getPublicFacultyHandler = async (req, res) => {
    try {
      let teacherUsers = [];
      if (usersCollection) {
        teacherUsers = await usersCollection
          .find({
            $or: [
              { role: { $regex: /^(teacher|residential_teacher|hifz_teacher|admin|superadmin|super_admin)$/i } },
              { permissions: "teacher" },
            ],
          })
          .sort({ order: 1, priority: 1, createdAt: 1 })
          .toArray()
          .catch(() => []);
      }

      const teachersProfiles = await teachersCollection
        .find({})
        .sort({ order: 1, priority: 1, createdAt: 1 })
        .toArray()
        .catch(() => []);

      const profileMap = new Map();
      teachersProfiles.forEach((t) => {
        if (t.email) {
          profileMap.set(t.email.trim().toLowerCase(), t);
        }
      });

      const faculty = [];
      const addedEmails = new Set();

      teacherUsers.forEach((user, index) => {
        const emailKey = (user.email || "").trim().toLowerCase();
        if (emailKey) addedEmails.add(emailKey);

        const profile = emailKey ? profileMap.get(emailKey) : null;

        let education = "";
        if (typeof profile?.education === "string" && profile.education.trim()) {
          education = profile.education.trim();
        } else if (Array.isArray(profile?.academic) && profile.academic.length > 0) {
          education = profile.academic
            .map((a) => a.degree || a.title || a.name || "")
            .filter(Boolean)
            .join(", ");
        }

        const name = profile?.fullName?.trim() || profile?.name?.trim() || user.name?.trim() || "সম্মানিত শিক্ষক";
        const designation = profile?.designation?.trim() || user.designation?.trim() || "শিক্ষক";
        const department = profile?.department?.trim() || profile?.subject?.trim() || "";
        const image = profile?.profileImage || profile?.image || user.image || "";

        faculty.push({
          id: user._id?.toString() || profile?._id?.toString() || `faculty-${index + 1}`,
          _id: profile?._id?.toString() || user._id?.toString(),
          name,
          fullName: name,
          designation,
          department,
          subject: department,
          education: education || "উচ্চতর ইসলামী ও সাধারণ শিক্ষা",
          image,
          profileImage: image,
          email: user.email || profile?.email || "",
          phone: profile?.phone || profile?.mobile || user.phone || "",
          socialLinks: profile?.socialLinks || {},
          bio: profile?.bio || "",
          academic: Array.isArray(profile?.academic) ? profile.academic : [],
          experience: Array.isArray(profile?.experience) ? profile.experience : [],
          order: typeof profile?.order === "number" ? profile.order : typeof user?.order === "number" ? user.order : index + 1,
          priority: typeof profile?.priority === "number" ? profile.priority : typeof user?.priority === "number" ? user.priority : 99,
        });
      });

      teachersProfiles.forEach((profile, index) => {
        const emailKey = (profile.email || "").trim().toLowerCase();
        if (!emailKey || !addedEmails.has(emailKey)) {
          if (profile.fullName || profile.name) {
            let education = "";
            if (typeof profile.education === "string" && profile.education.trim()) {
              education = profile.education.trim();
            } else if (Array.isArray(profile.academic) && profile.academic.length > 0) {
              education = profile.academic
                .map((a) => a.degree || a.title || a.name || "")
                .filter(Boolean)
                .join(", ");
            }

            const name = profile.fullName?.trim() || profile.name?.trim() || "সম্মানিত শিক্ষক";
            const designation = profile.designation?.trim() || "শিক্ষক";
            const department = profile.department?.trim() || profile.subject?.trim() || "";
            const image = profile.profileImage || profile.image || "";

            faculty.push({
              id: profile._id?.toString() || `faculty-ext-${index + 1}`,
              _id: profile._id?.toString(),
              name,
              fullName: name,
              designation,
              department,
              subject: department,
              education: education || "উচ্চতর ইসলামী ও সাধারণ শিক্ষা",
              image,
              profileImage: image,
              email: profile.email || "",
              phone: profile.phone || profile.mobile || "",
              socialLinks: profile.socialLinks || {},
              bio: profile.bio || "",
              academic: Array.isArray(profile.academic) ? profile.academic : [],
              experience: Array.isArray(profile.experience) ? profile.experience : [],
              order: typeof profile.order === "number" ? profile.order : index + 1,
              priority: typeof profile.priority === "number" ? profile.priority : 99,
            });
          }
        }
      });

      // Sort by order ascending, then priority ascending
      faculty.sort((a, b) => {
        const orderA = typeof a.order === "number" ? a.order : 999;
        const orderB = typeof b.order === "number" ? b.order : 999;
        if (orderA !== orderB) return orderA - orderB;
        const priorityA = typeof a.priority === "number" ? a.priority : 99;
        const priorityB = typeof b.priority === "number" ? b.priority : 99;
        return priorityA - priorityB;
      });

      let filteredFaculty = faculty;

      if (req.query.department && req.query.department !== "all") {
        const deptFilter = req.query.department.trim().toLowerCase();
        filteredFaculty = filteredFaculty.filter(
          (t) =>
            (t.department && t.department.toLowerCase() === deptFilter) ||
            (t.subject && t.subject.toLowerCase() === deptFilter)
        );
      }

      if (req.query.search && req.query.search.trim()) {
        const searchFilter = req.query.search.trim().toLowerCase();
        filteredFaculty = filteredFaculty.filter(
          (t) =>
            t.name?.toLowerCase().includes(searchFilter) ||
            t.fullName?.toLowerCase().includes(searchFilter) ||
            t.designation?.toLowerCase().includes(searchFilter) ||
            t.department?.toLowerCase().includes(searchFilter) ||
            t.subject?.toLowerCase().includes(searchFilter) ||
            t.education?.toLowerCase().includes(searchFilter) ||
            t.phone?.includes(searchFilter)
        );
      }

      res.status(200).json({
        success: true,
        count: filteredFaculty.length,
        data: filteredFaculty,
      });
    } catch (error) {
      console.error("Fetch faculty error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষকমণ্ডলীর তথ্য লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  };

  router.get("/api/faculty", getPublicFacultyHandler);
  router.get("/api/teachers", getPublicFacultyHandler);

  // Helper: Merge teachersCollection and usersCollection (role: teacher) so no category is omitted
  async function getUnifiedTeachersCatalog() {
    const teachersProfileList = teachersCollection
      ? await teachersCollection.find({}).sort({ order: 1, priority: 1, createdAt: 1 }).toArray().catch(() => [])
      : [];

    let teacherUsers = [];
    if (usersCollection) {
      teacherUsers = await usersCollection
        .find({
          $or: [
            { role: { $regex: /(teacher|residential|hifz|admin)/i } },
            { permissions: "teacher" },
          ],
        })
        .sort({ order: 1, priority: 1, createdAt: 1 })
        .toArray()
        .catch(() => []);
    }

    const profileByEmail = new Map();
    teachersProfileList.forEach((t) => {
      if (t.email) {
        profileByEmail.set(t.email.trim().toLowerCase(), t);
      }
    });

    const unifiedCatalog = [];
    const seenEmails = new Set();

    teachersProfileList.forEach((t, idx) => {
      const emailLower = (t.email || "").trim().toLowerCase();
      if (emailLower) seenEmails.add(emailLower);
      const normDesignation = normalizeDesignation(t.designation);
      unifiedCatalog.push({
        ...t,
        _id: t._id,
        email: t.email || "",
        fullName: t.fullName || t.name || "নাম পাওয়া যায়নি",
        designation: normDesignation,
        category: getTeacherCategory(normDesignation),
        teacherId: formatFallbackTeacherId(idx, t),
        rawTeacherId: t.teacherId || t.idNo || "",
      });
    });

    teacherUsers.forEach((u) => {
      const emailLower = (u.email || "").trim().toLowerCase();
      if (emailLower && !seenEmails.has(emailLower)) {
        seenEmails.add(emailLower);
        const idx = unifiedCatalog.length;
        const normDesignation = normalizeDesignation(u.designation || u.role);
        unifiedCatalog.push({
          _id: u._id,
          email: u.email || "",
          fullName: u.name || u.fullName || emailLower.split("@")[0] || "নাম পাওয়া যায়নি",
          designation: normDesignation,
          category: getTeacherCategory(normDesignation),
          phone: u.phone || "",
          profileImage: u.image || "",
          teacherId: formatFallbackTeacherId(idx, u),
          rawTeacherId: u.teacherId || u.idNo || "",
        });
      }
    });

    return unifiedCatalog;
  }

  // Teacher Authentication Helper (Fetch directly from teachersCollection or usersCollection)
  async function getAuthTeacher(req, body = {}) {
    const email =
      req.headers["x-user-email"] ||
      body.teacherEmail ||
      body.email ||
      req.query.email ||
      req.query.teacherEmail;

    if (!email) return null;
    const cleanEmail = String(email).trim().toLowerCase();

    let teacher = null;
    if (teachersCollection) {
      teacher = await teachersCollection.findOne({
        email: { $regex: new RegExp(`^${cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      });
    }

    if (!teacher && usersCollection) {
      const userDoc = await usersCollection.findOne({
        email: { $regex: new RegExp(`^${cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") },
      });
      if (userDoc) {
        teacher = {
          _id: userDoc._id,
          email: userDoc.email,
          fullName: userDoc.name,
          designation: userDoc.designation || "শিক্ষক",
          profileImage: userDoc.image || "",
          teacherId: userDoc.teacherId || "",
        };
      }
    }

    if (!teacher) return null;

    const customId = String(teacher.teacherId || teacher.idNo || "").trim();
    const resolvedTeacherId =
      customId && !/^[a-f\d]{24}$/i.test(customId)
        ? customId
        : `${institutionConfig.name.short}-T-${String(teacher._id || "001").slice(-4).toUpperCase()}`;

    const normDesignation = normalizeDesignation(teacher.designation);

    return {
      id: resolvedTeacherId,
      teacherId: resolvedTeacherId,
      rawTeacherId: customId,
      mongoId: teacher._id?.toString() || "teacher-id",
      email: cleanEmail,
      name: teacher.fullName || teacher.name || cleanEmail.split("@")[0],
      role: "teacher",
      designation: normDesignation,
      profileImage: teacher.profileImage || teacher.image || "",
      teacherDoc: teacher,
    };
  }

  /**
   * ============================================================================
   * বাৎসরিক বন্ধের দিন / ছুটির ক্যালেন্ডার (Yearly Off-Day Configuration)
   * Endpoints:
   *   GET    /api/admin/attendance/off-days (and GET /api/attendance/off-days)
   *   POST   /api/admin/attendance/off-days
   *   PUT    /api/admin/attendance/off-days/:id
   *   PATCH  /api/admin/attendance/off-days/:id
   *   DELETE /api/admin/attendance/off-days/:id
   *   DELETE /api/admin/attendance/off-days
   * ============================================================================
   */
  const getOffDaysHandler = async (req, res) => {
    try {
      const dhakaNow = getDhakaTime();
      const yearParam = req.query.year ? String(req.query.year).trim() : "";
      const monthParam = req.query.month ? String(req.query.month).trim() : "";

      const filter = {};
      if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
        const [y, m] = monthParam.split("-").map(Number);
        const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const start = `${monthParam}-01`;
        const end = `${monthParam}-${String(lastDay).padStart(2, "0")}`;
        filter.startDate = { $lte: end };
        filter.endDate = { $gte: start };
      } else if (yearParam && /^\d{4}$/.test(yearParam)) {
        filter.startDate = { $lte: `${yearParam}-12-31` };
        filter.endDate = { $gte: `${yearParam}-01-01` };
      } else if (req.query.all !== "true") {
        const defaultYear = String(dhakaNow.year);
        filter.startDate = { $lte: `${defaultYear}-12-31` };
        filter.endDate = { $gte: `${defaultYear}-01-01` };
      }

      const docs = offDaysCollection
        ? await offDaysCollection.find(filter).sort({ startDate: 1, createdAt: 1 }).toArray()
        : [];

      const offDays = docs.map((d) => ({
        _id: d._id.toString(),
        id: d._id.toString(),
        title: d.title || "প্রতিষ্ঠানিক ছুটি",
        reason: d.reason || "",
        type: d.type || "holiday",
        startDate: d.startDate,
        endDate: d.endDate,
        dates: Array.isArray(d.dates) ? d.dates : [],
        totalDays: Array.isArray(d.dates) ? d.dates.length : 1,
        year: d.year || Number((d.startDate || "").slice(0, 4)) || dhakaNow.year,
        createdBy: d.createdBy || "admin",
        createdAt: d.createdAt,
        updatedAt: d.updatedAt,
      }));

      const dateMap = {};
      for (const item of offDays) {
        for (const dt of item.dates) {
          dateMap[dt] = {
            id: item.id,
            title: item.title,
            reason: item.reason,
            type: item.type,
            startDate: item.startDate,
            endDate: item.endDate,
          };
        }
      }

      res.status(200).json({
        success: true,
        year: yearParam || String(dhakaNow.year),
        count: offDays.length,
        totalOffDates: Object.keys(dateMap).length,
        offDays,
        dateMap,
      });
    } catch (error) {
      console.error("GET /api/admin/attendance/off-days error:", error);
      res.status(500).json({
        success: false,
        message: "বন্ধের দিনের তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  };

  router.get("/api/admin/attendance/off-days", getOffDaysHandler);
  router.get("/api/attendance/off-days", getOffDaysHandler);

  router.post("/api/admin/attendance/off-days", async (req, res) => {
    try {
      const body = req.body || {};
      const title = String(body.title || body.reason || "").trim();
      const reason = String(body.reason || body.description || "").trim();
      const type = String(body.type || "holiday").trim();
      const rawStart = String(body.startDate || body.date || "").trim();
      const rawEnd = String(body.endDate || rawStart).trim();

      if (!title) {
        return res.status(400).json({
          success: false,
          message: "বন্ধের দিন / ছুটির শিরোনাম (Title) প্রদান করা আবশ্যক।",
        });
      }

      if (!isValidDateStr(rawStart) || !isValidDateStr(rawEnd)) {
        return res.status(400).json({
          success: false,
          message: "সঠিক তারিখ (YYYY-MM-DD) প্রদান করুন।",
        });
      }

      if (rawEnd < rawStart) {
        return res.status(400).json({
          success: false,
          message: "শেষ তারিখ শুরুর তারিখের আগে হতে পারবে না।",
        });
      }

      const dates = expandDateRange(rawStart, rawEnd);
      if (dates.length === 0) {
        return res.status(400).json({
          success: false,
          message: "কার্যকর তারিখের সীমা নির্ধারণ করা যায়নি।",
        });
      }

      const now = new Date();
      const doc = {
        title,
        reason,
        type,
        startDate: rawStart,
        endDate: rawEnd,
        dates,
        year: Number(rawStart.slice(0, 4)),
        createdBy: body.createdBy || req.headers["x-user-email"] || "admin",
        createdAt: now,
        updatedAt: now,
      };

      const result = await offDaysCollection.insertOne(doc);
      doc._id = result.insertedId.toString();
      doc.id = doc._id;
      doc.totalDays = dates.length;

      res.status(201).json({
        success: true,
        message: "বন্ধের দিন সফলভাবে সংরক্ষণ করা হয়েছে।",
        offDay: doc,
      });
    } catch (error) {
      console.error("POST /api/admin/attendance/off-days error:", error);
      res.status(500).json({
        success: false,
        message: "বন্ধের দিন সংরক্ষণ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  const updateOffDayHandler = async (req, res) => {
    try {
      const id = req.params.id || req.body?.id || req.body?._id;
      if (!id || !ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "সঠিক অফ-ডে আইডি প্রদান করুন।",
        });
      }

      const existing = await offDaysCollection.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "বন্ধের দিনের রেকর্ড পাওয়া যায়নি।",
        });
      }

      const body = req.body || {};
      const title =
        body.title !== undefined ? String(body.title).trim() : existing.title;
      const reason =
        body.reason !== undefined ? String(body.reason).trim() : existing.reason;
      const type =
        body.type !== undefined ? String(body.type).trim() : existing.type;
      const startDate =
        body.startDate || body.date
          ? String(body.startDate || body.date).trim()
          : existing.startDate;
      const endDate = body.endDate
        ? String(body.endDate).trim()
        : body.date && !body.startDate
          ? String(body.date).trim()
          : existing.endDate;

      if (!title) {
        return res.status(400).json({
          success: false,
          message: "বন্ধের দিনের শিরোনাম খালি রাখা যাবে না।",
        });
      }

      if (!isValidDateStr(startDate) || !isValidDateStr(endDate) || endDate < startDate) {
        return res.status(400).json({
          success: false,
          message: "সঠিক শুরুর ও শেষের তারিখ প্রদান করুন।",
        });
      }

      const dates = expandDateRange(startDate, endDate);
      const updatedFields = {
        title,
        reason,
        type,
        startDate,
        endDate,
        dates,
        year: Number(startDate.slice(0, 4)),
        updatedAt: new Date(),
      };

      await offDaysCollection.updateOne(
        { _id: new ObjectId(id) },
        { $set: updatedFields },
      );

      res.status(200).json({
        success: true,
        message: "বন্ধের দিনের তথ্য সফলভাবে আপডেট করা হয়েছে।",
        offDay: {
          _id: id,
          id,
          ...updatedFields,
          totalDays: dates.length,
        },
      });
    } catch (error) {
      console.error("UPDATE /api/admin/attendance/off-days error:", error);
      res.status(500).json({
        success: false,
        message: "বন্ধের দিনের তথ্য আপডেট করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  };

  router.put("/api/admin/attendance/off-days/:id", updateOffDayHandler);
  router.patch("/api/admin/attendance/off-days/:id", updateOffDayHandler);

  const deleteOffDayHandler = async (req, res) => {
    try {
      const id = req.params.id || req.query.id || req.body?.id;
      if (!id || !ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "সঠিক অফ-ডে আইডি প্রদান করুন।",
        });
      }

      const result = await offDaysCollection.deleteOne({ _id: new ObjectId(id) });
      if (result.deletedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "বন্ধের দিনের রেকর্ড পাওয়া যায়নি।",
        });
      }

      res.status(200).json({
        success: true,
        message: "বন্ধের দিন সফলভাবে মুছে ফেলা হয়েছে।",
        deletedId: id,
      });
    } catch (error) {
      console.error("DELETE /api/admin/attendance/off-days error:", error);
      res.status(500).json({
        success: false,
        message: "বন্ধের দিন মুছতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  };

  router.delete("/api/admin/attendance/off-days/:id", deleteOffDayHandler);
  router.delete("/api/admin/attendance/off-days", deleteOffDayHandler);

  /**
   * ============================================================================
   * অগ্রিম ছুটি (Advance Leave) ও পূর্ববর্তী অনুপস্থিতি সমাধান (Absence Resolution)
   * Endpoints:
   *   POST   /api/attendance/leave/advance
   *   GET    /api/attendance/leave
   *   DELETE /api/attendance/leave/:id
   *   POST   /api/attendance/resolve-absence
   * ============================================================================
   */
  router.post("/api/attendance/leave/advance", async (req, res) => {
    try {
      const body = req.body || {};
      const user = await getAuthTeacher(req, body);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const applicationNo = String(body.applicationNo || "").trim();
      const approvedDays = parseInt(body.approvedDays, 10);
      const startDate = String(body.startDate || body.date || "").trim();
      const endDate = body.endDate ? String(body.endDate).trim() : "";
      const remarks = String(body.remarks || body.reason || "").trim();

      if (!applicationNo) {
        return res.status(400).json({
          success: false,
          message: "ছুটির আবেদন নম্বর (Application No.) প্রদান করা বাধ্যতামূলক।",
        });
      }

      if (!Number.isFinite(approvedDays) || approvedDays <= 0 || approvedDays > 90) {
        return res.status(400).json({
          success: false,
          message: "অনুমোদিত ছুটির দিন সংখ্যা সঠিক (১ থেকে ৯০) হতে হবে।",
        });
      }

      if (!isValidDateStr(startDate)) {
        return res.status(400).json({
          success: false,
          message: "সঠিক শুরুর তারিখ (YYYY-MM-DD) নির্বাচন করুন।",
        });
      }

      if (endDate && (!isValidDateStr(endDate) || endDate < startDate)) {
        return res.status(400).json({
          success: false,
          message: "শেষের তারিখ সঠিক নয় বা শুরুর তারিখের আগে।",
        });
      }

      const category = getTeacherCategory(user.designation);
      const leaveDates = await resolveAdvanceLeaveDates({
        startDate,
        endDate: endDate || null,
        approvedDays,
        category,
        offDaysCollection,
      });

      if (leaveDates.length === 0) {
        return res.status(400).json({
          success: false,
          message:
            "নির্বাচিত তারিখসমূহ ইতিমধ্যে বন্ধের দিন / সাপ্তাহিক ছুটি হিসেবে নির্ধারিত। অনুগ্রহ করে কার্যকর তারিখ নির্বাচন করুন।",
        });
      }

      // If both endDate and approvedDays are given, keep up to approvedDays working dates
      const finalDates =
        endDate && leaveDates.length > approvedDays
          ? leaveDates.slice(0, approvedDays)
          : leaveDates;

      const now = new Date();
      const leaveDoc = {
        teacherEmail: user.email,
        teacherName: user.name,
        teacherId: user.id,
        teacherDesignation: user.designation,
        category,
        leaveType: "advance",
        applicationNo,
        approvedDays: finalDates.length,
        requestedApprovedDays: approvedDays,
        unapprovedDays: 0,
        startDate: finalDates[0],
        endDate: finalDates[finalDates.length - 1],
        dates: finalDates,
        unapprovedDates: [],
        resolvedDates: finalDates,
        remarks,
        createdAt: now,
        updatedAt: now,
      };

      const insertResult = await teacherLeavesCollection.insertOne(leaveDoc);
      const leaveIdStr = insertResult.insertedId.toString();
      leaveDoc._id = leaveIdStr;
      leaveDoc.id = leaveIdStr;

      // Mark each target date as LEAVE in teacherAttendanceCollection (without overwriting existing check-ins)
      for (const dt of finalDates) {
        const existingRec = await teacherAttendanceCollection.findOne({
          teacherEmail: user.email,
          date: dt,
        });
        if (existingRec && hasCheckedInOnRecord(existingRec)) {
          continue;
        }
        await teacherAttendanceCollection.updateOne(
          { teacherEmail: user.email, date: dt },
          {
            $set: {
              teacherEmail: user.email,
              teacherName: user.name,
              teacherId: user.id,
              teacherDesignation: user.designation,
              category,
              date: dt,
              status: "LEAVE",
              isLeave: true,
              leaveType: "advance",
              leaveApplicationNo: applicationNo,
              leaveId: leaveIdStr,
              leaveRemarks: remarks || null,
              isAbsentResolved: false,
              unapprovedAbsent: false,
              updatedAt: now,
            },
            $setOnInsert: {
              checkInTime: null,
              checkInStatus: null,
              checkOutTime: null,
              checkOutStatus: null,
              createdAt: now,
            },
          },
          { upsert: true },
        );
      }

      res.status(201).json({
        success: true,
        message: `অগ্রিম ছুটি (আবেদন নং: ${applicationNo}) সফলভাবে সংরক্ষিত হয়েছে (${finalDates.length} দিন)।`,
        leave: leaveDoc,
      });
    } catch (error) {
      console.error("POST /api/attendance/leave/advance error:", error);
      res.status(500).json({
        success: false,
        message: "অগ্রিম ছুটি সংরক্ষণ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  router.get("/api/attendance/leave", async (req, res) => {
    try {
      const isAll = req.query.all === "true";
      const monthParam = req.query.month ? String(req.query.month).trim() : "";

      const filter = {};
      if (!isAll) {
        const user = await getAuthTeacher(req);
        if (!user) {
          return res.status(401).json({
            success: false,
            message: "অনুমতি নেই।",
          });
        }
        filter.teacherEmail = user.email;
      }

      if (monthParam && /^\d{4}-\d{2}$/.test(monthParam)) {
        filter.resolvedDates = { $regex: `^${monthParam}` };
      }

      const leaves = teacherLeavesCollection
        ? await teacherLeavesCollection
            .find(filter)
            .sort({ createdAt: -1 })
            .limit(100)
            .toArray()
        : [];

      res.status(200).json({
        success: true,
        count: leaves.length,
        leaves: leaves.map((l) => ({ ...l, _id: l._id.toString(), id: l._id.toString() })),
      });
    } catch (error) {
      console.error("GET /api/attendance/leave error:", error);
      res.status(500).json({
        success: false,
        message: "ছুটির তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  router.delete("/api/attendance/leave/:id", async (req, res) => {
    try {
      const id = req.params.id;
      if (!id || !ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "সঠিক ছুটির আইডি প্রদান করুন।",
        });
      }

      const existing = await teacherLeavesCollection.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        return res.status(404).json({
          success: false,
          message: "ছুটির রেকর্ড পাওয়া যায়নি।",
        });
      }

      await teacherLeavesCollection.deleteOne({ _id: new ObjectId(id) });

      // Remove auto-generated LEAVE marker docs that have no check-in
      await teacherAttendanceCollection.deleteMany({
        leaveId: id,
        checkInTime: null,
        isLeave: true,
      });

      res.status(200).json({
        success: true,
        message: "ছুটির রেকর্ড মুছে ফেলা হয়েছে।",
        deletedId: id,
      });
    } catch (error) {
      console.error("DELETE /api/attendance/leave error:", error);
      res.status(500).json({
        success: false,
        message: "ছুটির রেকর্ড মুছতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * পূর্ববর্তী কার্যদিবসের অনুপস্থিতি সমাধান (Previous-Day Absence Resolution)
   * Endpoint: POST /api/attendance/resolve-absence
   */
  router.post("/api/attendance/resolve-absence", async (req, res) => {
    try {
      const body = req.body || {};
      const user = await getAuthTeacher(req, body);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const applicationNo = toEnglishDigits(
        String(body.applicationNo || "").trim(),
      );

      // Strict DB verification against the teacher's next unused approved application_no
      const appCheck = await validateLeaveApplicationForAttendance({
        leaveApplicationsCollection,
        teacherEmail: user.email,
        applicationNo,
      });

      if (!appCheck.valid) {
        return res.status(appCheck.statusCode || 400).json({
          success: false,
          message: appCheck.message,
          expectedApplicationNo: appCheck.expectedApplicationNo || null,
        });
      }

      const verifiedApp = appCheck.application;
      const remarks = String(
        verifiedApp.reason || verifiedApp.adminRemarks || "",
      ).trim();

      const category = getTeacherCategory(user.designation);
      const { dateStr: todayStr } = getDhakaTime();

      const absenceStatus = await findPreviousUnresolvedAbsences({
        teacherEmail: user.email,
        teacherCreatedAt: user.teacherDoc?.createdAt,
        category,
        todayStr,
        teacherAttendanceCollection,
        teacherLeavesCollection,
        offDaysCollection,
      });

      if (!absenceStatus.required || absenceStatus.missingDates.length === 0) {
        return res.status(200).json({
          success: true,
          unlocked: true,
          message: "কোনো অমীমাংসিত অনুপস্থিতি নেই। আজকের হাজিরা উন্মুক্ত আছে।",
          resolvedDates: [],
          leaveDates: [],
          absentDates: [],
        });
      }

      const missingDates = absenceStatus.missingDates;
      // Derive approved & unapproved day counts strictly from the verified DB application
      const dbApprovedRaw = Math.max(
        0,
        Number(verifiedApp.approvedDays ?? verifiedApp.totalDays ?? 0),
      );
      const approvedDays = Math.min(dbApprovedRaw, missingDates.length);
      const unapprovedDays = Math.max(0, missingDates.length - approvedDays);

      const leaveDates = missingDates.slice(0, approvedDays);
      const absentDates = missingDates.slice(approvedDays);

      const now = new Date();
      const resolutionDoc = {
        leaveApplicationId: verifiedApp._id,
        teacherEmail: user.email,
        teacherName: user.name,
        teacherId: user.id,
        teacherDesignation: user.designation,
        category,
        leaveType: "absence_resolution",
        applicationNo: verifiedApp.application_no,
        approvedDays,
        unapprovedDays,
        startDate: missingDates[0],
        endDate: missingDates[missingDates.length - 1],
        dates: leaveDates,
        unapprovedDates: absentDates,
        resolvedDates: missingDates,
        remarks,
        createdAt: now,
        updatedAt: now,
      };

      const insertRes = await teacherLeavesCollection.insertOne(resolutionDoc);
      const resolutionIdStr = insertRes.insertedId.toString();

      // Mark the approved leave application as consumed in attendance
      if (leaveApplicationsCollection && ObjectId.isValid(verifiedApp._id)) {
        await leaveApplicationsCollection.updateOne(
          { _id: new ObjectId(verifiedApp._id) },
          {
            $set: {
              isUsedInAttendance: true,
              usedInAttendanceAt: now,
              attendanceResolutionId: resolutionIdStr,
              updatedAt: now,
            },
          },
        );
      }

      // Mark approved days as LEAVE
      for (const dt of leaveDates) {
        await teacherAttendanceCollection.updateOne(
          { teacherEmail: user.email, date: dt },
          {
            $set: {
              teacherEmail: user.email,
              teacherName: user.name,
              teacherId: user.id,
              teacherDesignation: user.designation,
              category,
              date: dt,
              status: "LEAVE",
              isLeave: true,
              leaveType: "absence_resolution",
              leaveApplicationNo: applicationNo,
              leaveId: resolutionIdStr,
              absenceResolutionId: resolutionIdStr,
              isAbsentResolved: true,
              unapprovedAbsent: false,
              leaveRemarks: remarks || null,
              updatedAt: now,
            },
            $setOnInsert: {
              checkInTime: null,
              checkInStatus: null,
              checkOutTime: null,
              checkOutStatus: null,
              createdAt: now,
            },
          },
          { upsert: true },
        );
      }

      // Mark unapproved days as resolved ABSENT
      for (const dt of absentDates) {
        await teacherAttendanceCollection.updateOne(
          { teacherEmail: user.email, date: dt },
          {
            $set: {
              teacherEmail: user.email,
              teacherName: user.name,
              teacherId: user.id,
              teacherDesignation: user.designation,
              category,
              date: dt,
              status: "ABSENT",
              isLeave: false,
              leaveType: "absence_resolution",
              leaveApplicationNo: applicationNo,
              absenceResolutionId: resolutionIdStr,
              isAbsentResolved: true,
              unapprovedAbsent: true,
              leaveRemarks: remarks || null,
              updatedAt: now,
            },
            $setOnInsert: {
              checkInTime: null,
              checkInStatus: null,
              checkOutTime: null,
              checkOutStatus: null,
              createdAt: now,
            },
          },
          { upsert: true },
        );
      }

      res.status(200).json({
        success: true,
        unlocked: true,
        message:
          "পূর্ববর্তী অনুপস্থিতির তথ্য সফলভাবে জমা দেওয়া হয়েছে। এখন আজকের হাজিরা প্রদান করতে পারবেন।",
        resolutionId: resolutionIdStr,
        applicationNo,
        resolvedDates: missingDates,
        leaveDates,
        absentDates,
      });
    } catch (error) {
      console.error("POST /api/attendance/resolve-absence error:", error);
      res.status(500).json({
        success: false,
        message: "অনুপস্থিতির তথ্য সংরক্ষণে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * শিক্ষকের উপস্থিতি হাজিরা (Check-In)
   * Endpoint: POST /api/attendance/check-in
   */
  router.post("/api/attendance/check-in", async (req, res) => {
    try {
      const body = req.body || {};
      const { lat, lng, mockInPremises } = body;

      const user = await getAuthTeacher(req, body);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const category = getTeacherCategory(user.designation);
      const isMultiShift = isMultiShiftCategory(category);
      const now = new Date();
      const dhakaNow = getDhakaTime(now);
      const { dateStr, isFriday, isSaturday } = dhakaNow;

      const shiftId = body.shiftId || (isMultiShift ? getActiveTeacherShift(category, now) : null);
      const shiftRules = getTeacherShiftRules(category);
      const currentShiftRule = (shiftRules && shiftId) ? shiftRules[shiftId] : null;

      // Friday 2-Term Rule for Residential & Hifz Teachers: block Term 2 (shift2)
      const disabledShifts = getDisabledShiftsForDate(category, dateStr);
      if (isMultiShift && shiftId && disabledShifts.includes(shiftId)) {
        return res.status(400).json({
          success: false,
          disabledShift: true,
          shiftId,
          message:
            "শুক্রবারে আবাসিক ও হিফজ শিক্ষকদের ২য় শিফট (দুপুর/ক্লাস) বন্ধ থাকে। শুধুমাত্র ১ম (সকাল) ও ৩য় (সন্ধ্যা/রাত) শিফটে হাজিরা দেওয়া যাবে।",
        });
      }

      // Server-Enforced Previous-Day Absence Check (Blocks check-in until resolved)
      const absenceCheck = await findPreviousUnresolvedAbsences({
        teacherEmail: user.email,
        teacherCreatedAt: user.teacherDoc?.createdAt,
        category,
        todayStr: dateStr,
        teacherAttendanceCollection,
        teacherLeavesCollection,
        offDaysCollection,
      });

      if (absenceCheck.required && absenceCheck.missingDates.length > 0) {
        return res.status(403).json({
          success: false,
          requiresAbsenceResolution: true,
          missingDates: absenceCheck.missingDates,
          missingCount: absenceCheck.missingCount,
          message:
            "পূর্ববর্তী কার্যদিবসে অনুপস্থিতির কারণ / ছুটির আবেদন নম্বর জমা না দেওয়া পর্যন্ত আজকের হাজিরা দেওয়া যাবে না।",
        });
      }

      if (lat === undefined || lng === undefined) {
        return res.status(400).json({
          success: false,
          message: "ডিভাইসের অবস্থান (Latitude ও Longitude) প্রয়োজন।",
        });
      }

      const effectiveLat = Number(lat);
      const effectiveLng = Number(lng);

      if (!mockInPremises) {
        const geofenceResult = isWithinMadrasaGeofence(effectiveLat, effectiveLng);
        if (!geofenceResult.isInside) {
          return res.status(403).json({
            success: false,
            message: "You must be inside the madrasa premises to submit attendance.",
            distance: geofenceResult.distance,
            threshold: geofenceResult.threshold,
          });
        }
      }

      let checkInStatus = "On Time";
      if (isMultiShift && shiftId) {
        const evalResult = evaluateTeacherShiftCheckIn(category, shiftId, now);
        checkInStatus = evalResult.status;
      } else {
        checkInStatus = evaluateCheckInStatus(now);
      }

      const checkInComment = (body.checkInComment || body.comment || "").trim();

      // Enforce late check-in reason comment
      if (checkInStatus === "Late" && !checkInComment) {
        return res.status(400).json({
          success: false,
          requiresComment: true,
          status: "Late",
          isSaturday,
          message: isSaturday && !isMultiShift
            ? "শনিবার সকাল ৯:০০ টার পর উপস্থিতির কারণে দেরির কারণ উল্লেখ করা বাধ্যতামূলক।"
            : "দেরিতে উপস্থিতির কারণ উল্লেখ করা বাধ্যতামূলক।",
        });
      }

      const existing = await teacherAttendanceCollection.findOne({
        teacherEmail: user.email,
        date: dateStr,
      });

      if (!isMultiShift) {
        // Case A: Non-Residential Teacher (Single-shift)
        if (existing && existing.checkInTime) {
          return res.status(400).json({
            success: false,
            message: "আপনি আজকের হাজিরা (Check-In) ইতিমধ্যে সম্পন্ন করেছেন।",
            attendance: existing,
          });
        }

        const attendanceDoc = {
          teacherEmail: user.email,
          teacherName: user.name || user.email.split("@")[0],
          teacherId: user.id,
          teacherDesignation: user.designation,
          category,
          date: dateStr,
          status: checkInStatus === "Late" ? "LATE" : "PRESENT",
          isLeave: false,
          checkInTime: now.toISOString(),
          checkInStatus: checkInStatus, // 'On Time' | 'Late'
          checkInComment: checkInComment || null,
          checkInLocation: {
            lat: effectiveLat,
            lng: effectiveLng,
          },
          checkOutTime: null,
          checkOutStatus: null,
          checkOutLocation: null,
          createdAt: now,
          updatedAt: now,
        };

        if (existing) {
          await teacherAttendanceCollection.updateOne(
            { _id: existing._id },
            {
              $set: {
                teacherDesignation: user.designation,
                category,
                status: attendanceDoc.status,
                isLeave: false,
                checkInTime: attendanceDoc.checkInTime,
                checkInStatus: attendanceDoc.checkInStatus,
                checkInComment: attendanceDoc.checkInComment,
                checkInLocation: attendanceDoc.checkInLocation,
                updatedAt: now,
              },
            }
          );
          attendanceDoc._id = existing._id;
        } else {
          const result = await teacherAttendanceCollection.insertOne(attendanceDoc);
          attendanceDoc._id = result.insertedId;
        }

        return res.status(200).json({
          success: true,
          message:
            checkInStatus === "On Time"
              ? "সফলভাবে সময়মতো প্রবেশ হাজিরা নিশ্চিত হয়েছে! (On Time)"
              : "দেরিতে প্রবেশ হাজিরা নিশ্চিত হয়েছে! (Late)",
          checkInStatus,
          isSaturday,
          attendance: attendanceDoc,
        });
      } else {
        // Case B & Case C: Multi-shift (Residential / Hifz)
        if (existing?.shifts?.[shiftId]?.checkInTime) {
          return res.status(400).json({
            success: false,
            message: `আপনি ইতিমধ্যে ${currentShiftRule?.name || shiftId}-এর প্রবেশ হাজিরা সম্পন্ন করেছেন।`,
            attendance: existing,
          });
        }

        const shiftRecord = {
          shiftId,
          name: currentShiftRule?.name || shiftId,
          checkInTime: now.toISOString(),
          checkInStatus,
          checkInComment: checkInComment || null,
          checkInLocation: {
            lat: effectiveLat,
            lng: effectiveLng,
          },
          checkOutTime: null,
          checkOutStatus: null,
          checkOutComment: null,
          checkOutLocation: null,
        };

        let updatedDoc = null;

        if (existing) {
          const updateFields = {
            [`shifts.${shiftId}`]: shiftRecord,
            teacherDesignation: user.designation,
            category,
            isLeave: false,
            status:
              existing.checkInStatus === "Late" || checkInStatus === "Late"
                ? "LATE"
                : "PRESENT",
            updatedAt: now,
          };
          if (!existing.checkInTime) {
            updateFields.checkInTime = now.toISOString();
            updateFields.checkInStatus = checkInStatus;
            updateFields.checkInComment = checkInComment || null;
            updateFields.checkInLocation = { lat: effectiveLat, lng: effectiveLng };
          }
          await teacherAttendanceCollection.updateOne(
            { _id: existing._id },
            { $set: updateFields }
          );
          updatedDoc = await teacherAttendanceCollection.findOne({ _id: existing._id });
        } else {
          const docToInsert = {
            teacherEmail: user.email,
            teacherName: user.name || user.email.split("@")[0],
            teacherId: user.id,
            teacherDesignation: user.designation,
            category,
            date: dateStr,
            status: checkInStatus === "Late" ? "LATE" : "PRESENT",
            isLeave: false,
            checkInTime: now.toISOString(),
            checkInStatus: checkInStatus,
            checkInComment: checkInComment || null,
            checkInLocation: { lat: effectiveLat, lng: effectiveLng },
            checkOutTime: null,
            checkOutStatus: null,
            checkOutLocation: null,
            shifts: {
              [shiftId]: shiftRecord,
            },
            createdAt: now,
            updatedAt: now,
          };
          const result = await teacherAttendanceCollection.insertOne(docToInsert);
          docToInsert._id = result.insertedId;
          updatedDoc = docToInsert;
        }

        return res.status(200).json({
          success: true,
          message:
            checkInStatus === "On Time"
              ? `${currentShiftRule?.name || shiftId}: সময়মতো প্রবেশ হাজিরা নিশ্চিত হয়েছে! (On Time)`
              : `${currentShiftRule?.name || shiftId}: দেরিতে প্রবেশ হাজিরা নিশ্চিত হয়েছে! (Late)`,
          checkInStatus,
          shiftId,
          isFriday,
          attendance: updatedDoc,
        });
      }
    } catch (error) {
      console.error("Teacher Check-in error:", error);
      res.status(500).json({
        success: false,
        message: "হাজিরা সাবমিট করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * শিক্ষকের প্রস্থান হাজিরা (Check-Out)
   * Endpoint: POST /api/attendance/check-out
   */
  router.post("/api/attendance/check-out", async (req, res) => {
    try {
      const body = req.body || {};
      const { lat, lng, mockInPremises } = body;

      const user = await getAuthTeacher(req, body);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const category = getTeacherCategory(user.designation);
      const isMultiShift = isMultiShiftCategory(category);
      const now = new Date();
      const { dateStr } = getDhakaTime(now);
      const shiftId = body.shiftId || (isMultiShift ? getActiveTeacherShift(category, now) : null);
      const shiftRules = getTeacherShiftRules(category);
      const currentShiftRule = (shiftRules && shiftId) ? shiftRules[shiftId] : null;

      // Friday 2-Term Rule: block Term 2 check-out on Friday
      const disabledShifts = getDisabledShiftsForDate(category, dateStr);
      if (isMultiShift && shiftId && disabledShifts.includes(shiftId)) {
        return res.status(400).json({
          success: false,
          disabledShift: true,
          shiftId,
          message:
            "শুক্রবারে আবাসিক ও হিফজ শিক্ষকদের ২য় শিফট বন্ধ থাকে।",
        });
      }

      if (lat === undefined || lng === undefined) {
        return res.status(400).json({
          success: false,
          message: "ডিভাইসের অবস্থান (Latitude ও Longitude) প্রয়োজন।",
        });
      }

      const effectiveLat = Number(lat);
      const effectiveLng = Number(lng);

      if (!mockInPremises) {
        const geofenceResult = isWithinMadrasaGeofence(effectiveLat, effectiveLng);
        if (!geofenceResult.isInside) {
          return res.status(403).json({
            success: false,
            message: "You must be inside the madrasa premises to submit attendance.",
            distance: geofenceResult.distance,
            threshold: geofenceResult.threshold,
          });
        }
      }

      let checkOutStatus = "On Time";
      if (isMultiShift && shiftId) {
        const evalResult = evaluateTeacherShiftCheckOut(category, shiftId, now);
        checkOutStatus = evalResult.status;
      } else {
        checkOutStatus = evaluateCheckOutStatus(now);
      }

      const checkOutComment = (body.checkOutComment || body.comment || "").trim();

      // Enforce early check-out reason comment
      if (checkOutStatus === "Early" && !checkOutComment) {
        return res.status(400).json({
          success: false,
          requiresComment: true,
          status: "Early",
          message: "নির্ধারিত সময়ের পূর্বে প্রস্থানের কারণ উল্লেখ করা বাধ্যতামূলক।",
        });
      }

      const existing = await teacherAttendanceCollection.findOne({
        teacherEmail: user.email,
        date: dateStr,
      });

      if (!isMultiShift) {
        // Case A: Regular Teacher (Single-shift)
        if (!existing || !existing.checkInTime) {
          return res.status(400).json({
            success: false,
            message:
              "আজকের কোনো প্রবেশ হাজিরা (Check-In) পাওয়া যায়নি। আগে Check-In সম্পন্ন করুন।",
          });
        }

        if (existing.checkOutTime) {
          return res.status(400).json({
            success: false,
            message: "আপনি আজকের প্রস্থান হাজিরা (Check-Out) ইতিমধ্যে সম্পন্ন করেছেন।",
            attendance: existing,
          });
        }

        const checkOutLocation = {
          lat: effectiveLat,
          lng: effectiveLng,
        };

        await teacherAttendanceCollection.updateOne(
          { _id: existing._id },
          {
            $set: {
              checkOutTime: now.toISOString(),
              checkOutStatus: checkOutStatus, // 'On Time' | 'Early'
              checkOutComment: checkOutComment || null,
              checkOutLocation: checkOutLocation,
              updatedAt: now,
            },
          }
        );

        const updatedDoc = {
          ...existing,
          checkOutTime: now.toISOString(),
          checkOutStatus,
          checkOutComment: checkOutComment || null,
          checkOutLocation,
          updatedAt: now,
        };

        return res.status(200).json({
          success: true,
          message:
            checkOutStatus === "On Time"
              ? "সফলভাবে প্রস্থান হাজিরা নিশ্চিত হয়েছে! (Completed / On Time Departure)"
              : "সময় শেষ হওয়ার পূর্বে প্রস্থান সম্পন্ন হয়েছে! (Early Departure)",
          checkOutStatus,
          attendance: updatedDoc,
        });
      } else {
        // Case B & Case C: Multi-shift
        if (!existing || !existing.shifts?.[shiftId]?.checkInTime) {
          return res.status(400).json({
            success: false,
            message: `${currentShiftRule?.name || shiftId}-এর কোনো প্রবেশ হাজিরা পাওয়া যায়নি। আগে Check-In সম্পন্ন করুন।`,
          });
        }

        if (existing.shifts?.[shiftId]?.checkOutTime) {
          return res.status(400).json({
            success: false,
            message: `আপনি ইতিমধ্যে ${currentShiftRule?.name || shiftId}-এর প্রস্থান হাজিরা সম্পন্ন করেছেন।`,
            attendance: existing,
          });
        }

        const checkOutLocation = {
          lat: effectiveLat,
          lng: effectiveLng,
        };

        const updateFields = {
          [`shifts.${shiftId}.checkOutTime`]: now.toISOString(),
          [`shifts.${shiftId}.checkOutStatus`]: checkOutStatus,
          [`shifts.${shiftId}.checkOutComment`]: checkOutComment || null,
          [`shifts.${shiftId}.checkOutLocation`]: checkOutLocation,
          checkOutTime: now.toISOString(),
          checkOutStatus: checkOutStatus,
          checkOutComment: checkOutComment || null,
          checkOutLocation,
          updatedAt: now,
        };

        await teacherAttendanceCollection.updateOne(
          { _id: existing._id },
          { $set: updateFields }
        );

        const updatedDoc = await teacherAttendanceCollection.findOne({ _id: existing._id });

        return res.status(200).json({
          success: true,
          message:
            checkOutStatus === "On Time"
              ? `${currentShiftRule?.name || shiftId}: সময়মতো প্রস্থান হাজিরা নিশ্চিত হয়েছে!`
              : `${currentShiftRule?.name || shiftId}: সময়ের পূর্বে প্রস্থান নিশ্চিত হয়েছে! (Early Departure)`,
          checkOutStatus,
          shiftId,
          attendance: updatedDoc,
        });
      }
    } catch (error) {
      console.error("Teacher Check-out error:", error);
      res.status(500).json({
        success: false,
        message: "প্রস্থান হাজিরা সাবমিট করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * আজকের হাজিরা স্টেটাস
   * Endpoint: GET /api/attendance/today
   */
  router.get("/api/attendance/today", async (req, res) => {
    try {
      const user = await getAuthTeacher(req);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই। অনুগ্রহ করে লগইন করুন।",
        });
      }

      const now = new Date();
      const dhakaNow = getDhakaTime(now);
      const { dateStr, dayOfWeek, isFriday, isSaturday } = dhakaNow;

      const category = getTeacherCategory(user.designation);
      const shiftRules = getTeacherShiftRules(category);
      const activeShiftId = getActiveTeacherShift(category, now);
      const disabledShifts = getDisabledShiftsForDate(category, dateStr);
      const activeShiftIds = getActiveShiftIdsForDate(category, dateStr);
      const effectiveCheckInCutoff = getNonResidentialCheckInCutoff(dateStr);

      const [attendanceRecord, instOffDay, absenceResolution, recentLeaves] =
        await Promise.all([
          teacherAttendanceCollection.findOne({
            teacherEmail: user.email,
            date: dateStr,
          }),
          getOffDayForDate(offDaysCollection, dateStr),
          findPreviousUnresolvedAbsences({
            teacherEmail: user.email,
            teacherCreatedAt: user.teacherDoc?.createdAt,
            category,
            todayStr: dateStr,
            teacherAttendanceCollection,
            teacherLeavesCollection,
            offDaysCollection,
          }),
          teacherLeavesCollection
            ? teacherLeavesCollection
                .find({ teacherEmail: user.email })
                .sort({ createdAt: -1 })
                .limit(10)
                .toArray()
                .catch(() => [])
            : Promise.resolve([]),
        ]);

      const weeklyOff = isWeeklyOffDay(category, dateStr);
      const isOffDay = Boolean(instOffDay || weeklyOff);
      const offDayInfo = instOffDay
        ? { ...instOffDay, isWeeklyOff: false }
        : weeklyOff
          ? {
              title: "সাপ্তাহিক ছুটি (শুক্রবার)",
              reason: "অনাবাসিক শিক্ষকদের জন্য শুক্রবার সাপ্তাহিক ছুটি",
              type: "weekly_off",
              isWeeklyOff: true,
            }
          : null;

      res.status(200).json({
        success: true,
        today: dateStr,
        dayOfWeek,
        isFriday,
        isSaturday,
        isOffDay,
        offDayInfo,
        disabledShifts,
        activeShiftIds,
        effectiveCheckInCutoff,
        absenceResolution,
        recentLeaves: recentLeaves.map((l) => ({
          ...l,
          _id: l._id.toString(),
          id: l._id.toString(),
        })),
        user: {
          id: user.id,
          teacherId: user.teacherId,
          rawTeacherId: user.rawTeacherId,
          mongoId: user.mongoId,
          name: user.name,
          email: user.email,
          role: user.role,
          designation: user.designation,
          profileImage: user.profileImage,
        },
        category, // 'regular' | 'residential' | 'hifz'
        shiftRules: shiftRules || null,
        activeShiftId: activeShiftId || null,
        attendance: attendanceRecord || null,
        madrasaLocation: MADRASA_LOCATION,
        rules: ATTENDANCE_RULES,
      });
    } catch (error) {
      console.error("Error fetching today teacher attendance:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * শিক্ষকের পূর্ববর্তী হাজিরা হিস্ট্রি
   * Endpoint: GET /api/attendance/history
   */
  router.get("/api/attendance/history", async (req, res) => {
    try {
      const user = await getAuthTeacher(req);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অনুমতি নেই।",
        });
      }

      const limit = parseInt(req.query.limit || "30", 10);
      const history = await teacherAttendanceCollection
        .find({ teacherEmail: user.email })
        .sort({ date: -1, createdAt: -1 })
        .limit(limit)
        .toArray();

      res.status(200).json({
        success: true,
        history,
      });
    } catch (error) {
      console.error("History fetch error:", error);
      res.status(500).json({
        success: false,
        message: "হিস্ট্রি লোড করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * এডমিন: শিক্ষক হাজিরা ব্যবস্থাপনা
   * Endpoint: GET /api/admin/teachers-attendance
   */
  router.get("/api/admin/teachers-attendance", async (req, res) => {
    try {
      const dateParam = req.query.date;
      const search = (req.query.search || "").trim().toLowerCase();
      const statusFilter = req.query.status || "all";

      const { dateStr: todayStr } = getDhakaTime();
      const targetDate = dateParam && isValidDateStr(dateParam) ? dateParam : todayStr;
      const dayOfWeek = getDayOfWeekFromDateStr(targetDate);
      const isFriday = dayOfWeek === 5;
      const isSaturday = dayOfWeek === 6;

      const [unifiedCatalog, attendanceLogs, instOffDay, dayLeaveDocs] = await Promise.all([
        getUnifiedTeachersCatalog(),
        teacherAttendanceCollection.find({ date: targetDate }).toArray(),
        getOffDayForDate(offDaysCollection, targetDate),
        teacherLeavesCollection
          ? teacherLeavesCollection
              .find({ dates: targetDate })
              .toArray()
              .catch(() => [])
          : Promise.resolve([]),
      ]);

      const attendanceByEmail = new Map();
      attendanceLogs.forEach((log) => {
        if (log.teacherEmail) {
          attendanceByEmail.set(log.teacherEmail.trim().toLowerCase(), log);
        }
      });

      const leaveByEmail = new Map();
      dayLeaveDocs.forEach((lv) => {
        if (lv.teacherEmail) {
          leaveByEmail.set(lv.teacherEmail.trim().toLowerCase(), lv);
        }
      });

      const unifiedList = [];
      const processedEmails = new Set();

      const buildDailyRow = (teacher, attendance, idx) => {
        const emailLower = (teacher.email || "").trim().toLowerCase();
        const normDesignation = normalizeDesignation(
          teacher.designation || attendance?.teacherDesignation || "শিক্ষক"
        );
        const category =
          attendance?.category || getTeacherCategory(normDesignation);
        const isMultiShift = isMultiShiftCategory(category);
        const disabledShifts = getDisabledShiftsForDate(category, targetDate);

        const shiftValues = attendance?.shifts
          ? Object.values(attendance.shifts).filter((s) => !!s?.checkInTime)
          : [];
        const hasCheckedIn = hasCheckedInOnRecord(attendance);
        const leaveDoc = emailLower ? leaveByEmail.get(emailLower) : null;
        const isOnLeave =
          !hasCheckedIn && (isLeaveRecord(attendance) || Boolean(leaveDoc));
        const weeklyOff = isWeeklyOffDay(category, targetDate);
        const isTeacherOffDay = Boolean(instOffDay || weeklyOff);
        const teacherOffDayTitle = instOffDay
          ? instOffDay.title
          : weeklyOff
            ? "সাপ্তাহিক ছুটি (শুক্রবার)"
            : null;

        let effectiveCheckInStatus = "Absent";
        let attendanceStatus = "ABSENT";

        if (hasCheckedIn) {
          if (shiftValues.length > 0) {
            effectiveCheckInStatus = shiftValues.some(
              (s) => s.checkInStatus === "Late"
            )
              ? "Late"
              : "On Time";
          } else {
            effectiveCheckInStatus = attendance?.checkInStatus || "On Time";
          }
          attendanceStatus = effectiveCheckInStatus === "Late" ? "LATE" : "PRESENT";
        } else if (isTeacherOffDay) {
          effectiveCheckInStatus = "Off Day";
          attendanceStatus = "OFF_DAY";
        } else if (isOnLeave) {
          effectiveCheckInStatus = "Leave";
          attendanceStatus = "LEAVE";
        } else {
          effectiveCheckInStatus = "Absent";
          attendanceStatus = "ABSENT";
        }

        let effectiveCheckOutStatus = attendance?.checkOutStatus || null;
        if (shiftValues.length > 0) {
          const checkedOutShifts = shiftValues.filter((s) => !!s?.checkOutTime);
          if (checkedOutShifts.length > 0) {
            effectiveCheckOutStatus = checkedOutShifts.some(
              (s) => s.checkOutStatus === "Early"
            )
              ? "Early"
              : "On Time";
          }
        }

        const leaveApplicationNo =
          attendance?.leaveApplicationNo || leaveDoc?.applicationNo || "";

        return {
          mongoId: teacher._id ? teacher._id.toString() : `teacher-${idx + 1}`,
          teacherId: teacher.teacherId || formatFallbackTeacherId(idx, teacher),
          rawTeacherId: teacher.rawTeacherId || "",
          teacherName:
            teacher.fullName || teacher.name || teacher.teacherName || "নাম পাওয়া যায়নি",
          teacherEmail: teacher.email || teacher.teacherEmail || "",
          designation: normDesignation,
          phone: teacher.phone || teacher.mobile || "",
          profileImage: teacher.profileImage || teacher.image || "",
          date: targetDate,
          hasCheckedIn,
          isLeave: isOnLeave,
          isOffDay: isTeacherOffDay,
          offDayTitle: teacherOffDayTitle,
          attendanceStatus, // 'PRESENT' | 'LATE' | 'LEAVE' | 'OFF_DAY' | 'ABSENT'
          leaveApplicationNo,
          leaveRemarks: attendance?.leaveRemarks || leaveDoc?.remarks || null,
          checkInTime: attendance?.checkInTime || shiftValues[0]?.checkInTime || null,
          checkInStatus: effectiveCheckInStatus,
          checkInLocation: attendance?.checkInLocation || shiftValues[0]?.checkInLocation || null,
          checkInComment: attendance?.checkInComment || null,
          hasCheckedOut: !!attendance?.checkOutTime || shiftValues.some((s) => !!s?.checkOutTime),
          checkOutTime: attendance?.checkOutTime || null,
          checkOutStatus: effectiveCheckOutStatus,
          checkOutLocation: attendance?.checkOutLocation || null,
          checkOutComment: attendance?.checkOutComment || null,
          attendanceId: attendance?._id?.toString() || null,
          category,
          teacherType: isMultiShift ? "residential" : "non-residential",
          disabledShifts,
          expectedShiftsCount: isMultiShift ? 3 - disabledShifts.length : 1,
          shifts: attendance?.shifts || null,
        };
      };

      for (let i = 0; i < unifiedCatalog.length; i++) {
        const teacher = unifiedCatalog[i];
        const emailLower = (teacher.email || "").trim().toLowerCase();
        if (emailLower) processedEmails.add(emailLower);
        const attendance = emailLower ? attendanceByEmail.get(emailLower) : null;
        unifiedList.push(buildDailyRow(teacher, attendance, i));
      }

      for (const attendance of attendanceLogs) {
        const emailLower = (attendance.teacherEmail || "").trim().toLowerCase();
        if (!processedEmails.has(emailLower)) {
          processedEmails.add(emailLower);
          const idx = unifiedList.length;
          unifiedList.push(
            buildDailyRow(
              {
                _id: attendance._id,
                teacherId: formatFallbackTeacherId(idx, attendance),
                rawTeacherId:
                  attendance.teacherId && !/^[a-f\d]{24}$/i.test(attendance.teacherId)
                    ? attendance.teacherId
                    : "",
                fullName: attendance.teacherName || attendance.teacherEmail,
                email: attendance.teacherEmail,
                designation: attendance.teacherDesignation || "শিক্ষক",
              },
              attendance,
              idx
            )
          );
        }
      }

      const totalTeachersCount = unifiedList.length;
      const presentCount = unifiedList.filter((item) => item.hasCheckedIn).length;
      const leaveCount = unifiedList.filter((item) => item.attendanceStatus === "LEAVE").length;
      const offDayCount = unifiedList.filter((item) => item.attendanceStatus === "OFF_DAY").length;
      const absentCount = unifiedList.filter((item) => item.attendanceStatus === "ABSENT").length;
      const onTimeCount = unifiedList.filter(
        (item) => item.attendanceStatus === "PRESENT"
      ).length;
      const lateCount = unifiedList.filter(
        (item) => item.attendanceStatus === "LATE"
      ).length;

      let filteredList = unifiedList;
      if (search) {
        filteredList = filteredList.filter(
          (item) =>
            (item.teacherId || "").toLowerCase().includes(search) ||
            (item.teacherName || "").toLowerCase().includes(search) ||
            (item.teacherEmail || "").toLowerCase().includes(search) ||
            (item.designation || "").toLowerCase().includes(search)
        );
      }

      if (statusFilter === "present") {
        filteredList = filteredList.filter((item) => item.hasCheckedIn);
      } else if (statusFilter === "absent") {
        filteredList = filteredList.filter((item) => item.attendanceStatus === "ABSENT");
      } else if (statusFilter === "onTime") {
        filteredList = filteredList.filter((item) => item.attendanceStatus === "PRESENT");
      } else if (statusFilter === "late") {
        filteredList = filteredList.filter((item) => item.attendanceStatus === "LATE");
      } else if (statusFilter === "leave") {
        filteredList = filteredList.filter((item) => item.attendanceStatus === "LEAVE");
      } else if (statusFilter === "offDay") {
        filteredList = filteredList.filter((item) => item.attendanceStatus === "OFF_DAY");
      }

      res.status(200).json({
        success: true,
        date: targetDate,
        dayOfWeek,
        isFriday,
        isSaturday,
        isToday: targetDate === todayStr,
        isOffDay: Boolean(instOffDay),
        offDayInfo: instOffDay || null,
        metrics: {
          totalTeachers: totalTeachersCount,
          presentToday: presentCount,
          absentToday: absentCount,
          onTimeToday: onTimeCount,
          lateToday: lateCount,
          leaveToday: leaveCount,
          offDayToday: offDayCount,
        },
        attendanceList: filteredList,
      });
    } catch (error) {
      console.error("Admin teachers attendance error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষক হাজিরা তথ্য লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * এডমিন: শিক্ষক মাসিক হাজিরা রিপোর্ট ও একক মাসিক শিট (Days 1-31)
   * Endpoints:
   *   GET /api/admin/teachers-attendance/monthly
   *   GET /api/admin/teachers-attendance/monthly-sheet
   */
  const monthlyTeachersAttendanceHandler = async (req, res) => {
    try {
      const { dateStr: todayStr } = getDhakaTime();
      const currentMonth = todayStr.slice(0, 7);
      const rawMonth = String(req.query.month || currentMonth).trim();
      const month = /^\d{4}-\d{2}$/.test(rawMonth) ? rawMonth : currentMonth;
      const typeFilter = String(req.query.type || "all").trim().toLowerCase();

      const [unifiedCatalog, attendanceLogs, leaveRecords, offDaysMap] = await Promise.all([
        getUnifiedTeachersCatalog(),
        teacherAttendanceCollection
          .find({ date: { $regex: `^${month}` } })
          .sort({ date: 1 })
          .toArray(),
        teacherLeavesCollection
          ? teacherLeavesCollection
              .find({
                $or: [
                  { dates: { $regex: `^${month}` } },
                  { unapprovedDates: { $regex: `^${month}` } },
                  { resolvedDates: { $regex: `^${month}` } },
                ],
              })
              .toArray()
              .catch(() => [])
          : Promise.resolve([]),
        getOffDaysMapForMonth(offDaysCollection, month),
      ]);

      // Append any teacher present in logs for this month who wasn't in unifiedCatalog
      const catalogEmails = new Set(
        unifiedCatalog.map((t) => (t.email || "").trim().toLowerCase()).filter(Boolean)
      );
      const logsByEmailSample = new Map();
      attendanceLogs.forEach((log) => {
        if (!log.teacherEmail) return;
        logsByEmailSample.set(log.teacherEmail.trim().toLowerCase(), log);
      });

      for (const [emailLower, sample] of logsByEmailSample.entries()) {
        if (!catalogEmails.has(emailLower)) {
          catalogEmails.add(emailLower);
          const idx = unifiedCatalog.length;
          const normDesignation = normalizeDesignation(
            sample.teacherDesignation || "শিক্ষক"
          );
          unifiedCatalog.push({
            _id: sample._id,
            email: sample.teacherEmail,
            fullName: sample.teacherName || sample.teacherEmail,
            designation: normDesignation,
            category: sample.category || getTeacherCategory(normDesignation),
            phone: "",
            teacherId: formatFallbackTeacherId(idx, sample),
            rawTeacherId:
              sample.teacherId && !/^[a-f\d]{24}$/i.test(sample.teacherId)
                ? sample.teacherId
                : "",
          });
        }
      }

      const report = buildMonthlyTeacherSheets({
        monthStr: month,
        typeFilter,
        unifiedCatalog,
        attendanceLogs,
        leaveRecords,
        offDaysMap,
        todayStr,
      });

      const distinctDates = Array.from(new Set(attendanceLogs.map((l) => l.date))).sort();
      const offDaysList = Array.from(offDaysMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([date, info]) => ({ date, ...info }));

      const representativeWorkingDays =
        report.nonResidentialTeachers[0]?.summary?.totalWorkingDays ??
        report.residentialTeachers[0]?.summary?.totalWorkingDays ??
        distinctDates.length;

      res.status(200).json({
        success: true,
        month: report.month,
        year: report.year,
        monthNumber: report.monthNumber,
        daysInMonth: report.daysInMonth,
        totalTeachers: report.totalTeachers,
        nonResidentialCount: report.nonResidentialCount,
        residentialCount: report.residentialCount,
        totalWorkingDays: representativeWorkingDays,
        distinctDates,
        offDays: offDaysList,
        nonResidentialTeachers: report.nonResidentialTeachers,
        residentialTeachers: report.residentialTeachers,
        allTeachers: report.allTeachers,
        // Backwards-compatible summary fields
        summary: report.allTeachers,
        teachersSummary: report.allTeachers,
      });
    } catch (error) {
      console.error("Monthly attendance report error:", error);
      res.status(500).json({
        success: false,
        message: "মাসিক শিক্ষক হাজিরা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  };

  router.get("/api/admin/teachers-attendance/monthly", monthlyTeachersAttendanceHandler);
  router.get("/api/admin/teachers-attendance/monthly-sheet", monthlyTeachersAttendanceHandler);

  /**
   * এডমিন: সকল শিক্ষক তালিকা (ID Card & Management)
   * Endpoint: GET /api/admin/teachers
   */
  router.get("/api/admin/teachers", async (req, res) => {
    try {
      const search = (req.query.search || "").trim().toLowerCase();

      const unifiedCatalog = await getUnifiedTeachersCatalog();

      const rawTeachers = search
        ? unifiedCatalog.filter((t) => {
            const nameMatch = (t.fullName || t.name || "").toLowerCase().includes(search);
            const desigMatch = (t.designation || "").toLowerCase().includes(search);
            const emailMatch = (t.email || "").toLowerCase().includes(search);
            const phoneMatch = (t.phone || t.mobile || "").toLowerCase().includes(search);
            const idMatch = (t.teacherId || t.idNo || "").toLowerCase().includes(search);
            return nameMatch || desigMatch || emailMatch || phoneMatch || idMatch;
          })
        : unifiedCatalog;

      const teachers = rawTeachers.map((t, index) => {
        const idStr = t._id ? t._id.toString() : `t-${index + 1}`;
        const fallbackIdNo = formatFallbackTeacherId(index, t);

        return {
          _id: idStr,
          id: idStr,
          fullName: t.fullName || t.name || "নামহীন শিক্ষক",
          designation: normalizeDesignation(t.designation),
          dateOfBirth: t.dateOfBirth || t.dob || "",
          phone: t.phone || t.mobile || "",
          bloodGroup: t.bloodGroup || t.blood || "",
          teacherId: t.teacherId || t.idNo || fallbackIdNo,
          rawTeacherId: t.teacherId || t.idNo || "",
          email: t.email || "",
          profileImage: t.profileImage || t.image || t.photo || "",
          address: t.address || "",
          addressDetails: t.addressDetails || {},
          bankAccount: t.bankAccount || {},
          nameEnglish: t.nameEnglish || "",
          bio: t.bio || "",
          academic: t.academic || [],
          experience: t.experience || [],
          createdAt: t.createdAt,
        };
      });

      res.status(200).json({
        success: true,
        data: teachers,
        total: teachers.length,
      });
    } catch (error) {
      console.error("GET /api/admin/teachers error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষকদের তালিকা লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * এডমিন: শিক্ষক তথ্য আপডেট (ID Card & Management)
   * Endpoint: PATCH /api/admin/teachers
   */
  router.patch("/api/admin/teachers", async (req, res) => {
    try {
      const body = req.body || {};
      const { id, _id, ...updateFields } = body;
      const targetId = id || _id;

      if (!targetId) {
        return res.status(400).json({
          success: false,
          message: "শিক্ষকের আইডি দেওয়া হয়নি।",
        });
      }

      let filter = {};
      if (ObjectId.isValid(targetId)) {
        try {
          filter = { $or: [{ _id: new ObjectId(targetId) }, { _id: targetId }] };
        } catch {
          filter = { _id: targetId };
        }
      } else {
        filter = { _id: targetId };
      }

      delete updateFields._id;
      delete updateFields.id;
      updateFields.updatedAt = new Date().toISOString();

      let result = await teachersCollection.updateOne(filter, {
        $set: updateFields,
      });

      if (result.matchedCount === 0) {
        let userDoc = null;
        if (usersCollection && ObjectId.isValid(targetId)) {
          userDoc = await usersCollection
            .findOne({ _id: new ObjectId(targetId) })
            .catch(() => null);
        }
        if (userDoc && userDoc.email) {
          const escapedEmail = String(userDoc.email).trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const emailFilter = {
            email: { $regex: new RegExp("^" + escapedEmail + "$", "i") },
          };
          result = await teachersCollection.updateOne(
            emailFilter,
            {
              $set: {
                email: userDoc.email,
                fullName: updateFields.fullName || userDoc.name || "",
                ...updateFields,
              },
              $setOnInsert: {
                createdAt: new Date(),
              },
            },
            { upsert: true }
          );
        }
      }

      res.status(200).json({
        success: true,
        message: "শিক্ষকের তথ্য সফলভাবে সংরক্ষণ করা হয়েছে।",
        modifiedCount: result.modifiedCount || result.upsertedCount || 1,
      });
    } catch (error) {
      console.error("PATCH /api/admin/teachers error:", error);
      res.status(500).json({
        success: false,
        message: "তথ্য সংরক্ষণ করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  return router;
}

module.exports = teacherRoutes;
