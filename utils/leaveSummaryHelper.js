const { ObjectId } = require("mongodb");
const institutionConfig = require("../config/institutionConfig");
const {
  isValidDateStr,
  getDhakaTime,
  getTeacherCategory,
} = require("./attendanceConfig");
const {
  hasCheckedInOnRecord,
  resolveAdvanceLeaveDates,
} = require("./teacherAttendanceService");

const DEFAULT_YEARLY_CASUAL_LEAVE_DAYS =
  Number(institutionConfig.academics?.yearlyCasualLeaveDays) || 5;

const BN_TO_EN = {
  "০": "0",
  "১": "1",
  "২": "2",
  "৩": "3",
  "৪": "4",
  "৫": "5",
  "৬": "6",
  "৭": "7",
  "৮": "8",
  "৯": "9",
};

const BN_WEEKDAYS = [
  "রবিবার",
  "সোমবার",
  "মঙ্গলবার",
  "বুধবার",
  "বৃহস্পতিবার",
  "শুক্রবার",
  "শনিবার",
];

function toEnglishDigits(val = "") {
  return String(val ?? "").replace(/[০-৯]/g, (d) => BN_TO_EN[d] ?? d);
}

/**
 * Computes inclusive calendar days between YYYY-MM-DD start and end dates.
 */
function calculateInclusiveDays(fromDate, toDate) {
  if (!isValidDateStr(fromDate) || !isValidDateStr(toDate)) return 0;
  if (toDate < fromDate) return 0;
  const [y1, m1, d1] = fromDate.split("-").map(Number);
  const [y2, m2, d2] = toDate.split("-").map(Number);
  const utc1 = Date.UTC(y1, m1 - 1, d1);
  const utc2 = Date.UTC(y2, m2 - 1, d2);
  return Math.floor((utc2 - utc1) / (24 * 60 * 60 * 1000)) + 1;
}

/**
 * Resolves Bengali weekday name ("শনিবার" .. "শুক্রবার") for a YYYY-MM-DD date string.
 */
function getBengaliWeekdayFromDateStr(dateStr) {
  if (!isValidDateStr(dateStr)) return "";
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return BN_WEEKDAYS[dt.getUTCDay()] || "";
}

/**
 * Extracts the last 2 numeric digits from a Teacher ID (zero-padded).
 * Examples: "AIM-T-005" -> "05", "T-12" -> "12", "5" -> "05", "AIM-09" -> "09".
 */
function extractTeacherIdSuffix(teacherId = "") {
  const cleanEn = toEnglishDigits(String(teacherId || "").trim());
  const digitsOnly = cleanEn.replace(/\D/g, "");
  if (digitsOnly.length >= 2) {
    return digitsOnly.slice(-2);
  }
  if (digitsOnly.length === 1) {
    return `0${digitsOnly}`;
  }
  return "00";
}

/**
 * Pure calculation helper for the 6-column yearly casual leave summary table:
 * - yearlyLimit (নৈমিত্তিক মোট ছুটি) = default 5 from institutionConfig
 * - usedDays (ভোগকৃত) = sum of approvedDays/totalDays from previously APPROVED applications in the same year
 * - approvedDays (অনুমোদিত) = current application's approved days (null while pending if not set)
 * - totalUsedWithCurrent (মোট) = ভোগকৃত + অনুমোদিত
 * - remainingDays (অবশিষ্ট) = max(0, yearlyLimit - মোট)
 * - exceededDays (অতিরিক্ত) = max(0, মোট - yearlyLimit)
 */
function buildCasualLeaveSummary({
  usedDays = 0,
  approvedDays = null,
  yearlyLimit = DEFAULT_YEARLY_CASUAL_LEAVE_DAYS,
} = {}) {
  const limit = Math.max(
    0,
    Number(yearlyLimit) || DEFAULT_YEARLY_CASUAL_LEAVE_DAYS,
  );
  const used = Math.max(0, Number(usedDays) || 0);
  const hasApproved =
    approvedDays !== null && approvedDays !== undefined && approvedDays !== "";
  const approvedNum = hasApproved ? Math.max(0, Number(approvedDays) || 0) : 0;

  const totalUsedWithCurrent = used + approvedNum;
  const remainingDays = Math.max(0, limit - totalUsedWithCurrent);
  const exceededDays = Math.max(0, totalUsedWithCurrent - limit);

  return {
    yearlyLimit: limit,
    usedDays: used,
    approvedDays: hasApproved ? approvedNum : null,
    totalUsedWithCurrent,
    remainingDays,
    exceededDays,
  };
}

/**
 * Queries MongoDB `leave_applications` for a teacher's previously APPROVED leave
 * applications in a given calendar year (e.g., 2026) and computes the exact 6-column summary.
 */
async function getTeacherYearlyCasualLeaveSummary({
  leaveApplicationsCollection,
  teacherEmail,
  year,
  currentApprovedDays = null,
  excludeApplicationId = null,
  approvedBeforeDate = null,
  yearlyLimit = DEFAULT_YEARLY_CASUAL_LEAVE_DAYS,
}) {
  const cleanEmail = String(teacherEmail || "").trim().toLowerCase();
  const numericYear =
    parseInt(toEnglishDigits(String(year || "")).slice(0, 4), 10) ||
    Number(getDhakaTime().dateStr.slice(0, 4));

  if (!leaveApplicationsCollection || !cleanEmail) {
    return buildCasualLeaveSummary({
      usedDays: 0,
      approvedDays: currentApprovedDays,
      yearlyLimit,
    });
  }

  const query = {
    teacherEmail: cleanEmail,
    status: "approved",
    $or: [
      { year: numericYear },
      { year: String(numericYear) },
      { fromDate: { $regex: `^${numericYear}-` } },
    ],
  };

  if (excludeApplicationId && ObjectId.isValid(String(excludeApplicationId))) {
    query._id = { $ne: new ObjectId(String(excludeApplicationId)) };
  }

  if (approvedBeforeDate instanceof Date && !Number.isNaN(approvedBeforeDate.getTime())) {
    query.approvedAt = { $lt: approvedBeforeDate };
  }

  const approvedDocs = await leaveApplicationsCollection
    .find(query, {
      projection: {
        approvedDays: 1,
        totalDays: 1,
      },
    })
    .toArray();

  const usedDays = approvedDocs.reduce((sum, doc) => {
    const days =
      doc.approvedDays !== undefined && doc.approvedDays !== null
        ? Number(doc.approvedDays)
        : Number(doc.totalDays || 0);
    return sum + (Number.isFinite(days) && days > 0 ? days : 0);
  }, 0);

  return buildCasualLeaveSummary({
    usedDays,
    approvedDays: currentApprovedDays,
    yearlyLimit,
  });
}

/**
 * Atomically generates a unique numeric `application_no` on Admin approval:
 * Format: [Last 2 digits of Teacher ID][Last 2 digits of year][2-digit per-teacher yearly serial starting at 01]
 * Example: Teacher ID ending in "05", year 2026, 1st approved app -> "052601", 2nd -> "052602".
 */
async function generateNextLeaveApplicationNo({
  countersCollection,
  leaveApplicationsCollection,
  teacherEmail,
  teacherId,
  year,
}) {
  const cleanEmail = String(teacherEmail || "").trim().toLowerCase();
  const numericYear =
    parseInt(toEnglishDigits(String(year || "")).slice(0, 4), 10) ||
    Number(getDhakaTime().dateStr.slice(0, 4));
  const yy = String(numericYear).slice(-2);
  const teacherSuffix = extractTeacherIdSuffix(teacherId);
  const counterId = `leave_app_${cleanEmail}_${numericYear}`;

  for (let attempt = 0; attempt < 30; attempt++) {
    const updated = await countersCollection.findOneAndUpdate(
      { _id: counterId },
      {
        $inc: { seq: 1 },
        $set: { updatedAt: new Date() },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true, returnDocument: "after" },
    );

    const counterDoc = updated?.value ?? updated;
    const seqNum = Number(counterDoc?.seq) || 1;
    const serialStr = String(seqNum).padStart(2, "0");
    const candidate = `${teacherSuffix}${yy}${serialStr}`;

    const existing = await leaveApplicationsCollection.findOne(
      { application_no: candidate },
      { projection: { _id: 1 } },
    );

    if (!existing) {
      return {
        application_no: candidate,
        yearlySerial: seqNum,
        year: numericYear,
      };
    }
  }

  throw new Error(
    "অনন্য ছুটির আবেদন নম্বর (Application No.) তৈরি করতে ব্যর্থ হয়েছে।",
  );
}

/**
 * Strictly validates an `application_no` entered inside the Teacher Attendance Absence Modal:
 * 1. Digits only (blocks any non-numeric text)
 * 2. Must belong to this teacher and have status === "approved"
 * 3. Must NOT already be used in attendance (`isUsedInAttendance !== true`)
 * 4. Must match the NEXT unused approved serial for this teacher (no skipping or reusing old numbers)
 */
async function validateLeaveApplicationForAttendance({
  leaveApplicationsCollection,
  teacherEmail,
  applicationNo,
}) {
  const cleanEmail = String(teacherEmail || "").trim().toLowerCase();
  const rawInput = toEnglishDigits(String(applicationNo || "").trim());

  if (!rawInput) {
    return {
      valid: false,
      statusCode: 400,
      message: "ছুটির আবেদন নম্বর (Application No.) প্রদান করা বাধ্যতামূলক।",
    };
  }

  if (!/^\d+$/.test(rawInput)) {
    return {
      valid: false,
      statusCode: 400,
      message: "আবেদন নম্বরে শুধুমাত্র সংখ্যা (0-9) প্রদান করুন।",
    };
  }

  if (!leaveApplicationsCollection) {
    return {
      valid: false,
      statusCode: 503,
      message: "ছুটির আবেদন ডাটাবেজ পাওয়া যায়নি।",
    };
  }

  const matchedApp = await leaveApplicationsCollection.findOne({
    teacherEmail: cleanEmail,
    application_no: rawInput,
  });

  if (!matchedApp) {
    return {
      valid: false,
      statusCode: 404,
      message: `আবেদন নং ${rawInput} আপনার নামে অনুমোদিত তালিকায় পাওয়া যায়নি। অনুগ্রহ করে সঠিক অনুমোদিত আবেদন নম্বর দিন।`,
    };
  }

  if (matchedApp.status !== "approved") {
    return {
      valid: false,
      statusCode: 400,
      message: `আবেদন নং ${rawInput} এখনো অনুমোদিত (Approved) নয়।`,
    };
  }

  if (matchedApp.isUsedInAttendance === true) {
    return {
      valid: false,
      statusCode: 400,
      message: `আবেদন নং ${rawInput} ইতিমধ্যে পূর্ববর্তী হাজিরায় ব্যবহৃত হয়েছে। অনুগ্রহ করে পরবর্তী অব্যবহৃত অনুমোদিত আবেদন নম্বর প্রদান করুন।`,
    };
  }

  // Enforce strict sequential order: must be the earliest unused approved application for this teacher
  const unusedApproved = await leaveApplicationsCollection
    .find({
      teacherEmail: cleanEmail,
      status: "approved",
      isUsedInAttendance: { $ne: true },
    })
    .sort({ year: 1, yearlySerial: 1, approvedAt: 1, application_no: 1 })
    .limit(5)
    .toArray();

  const nextExpected = unusedApproved[0];
  if (nextExpected && nextExpected.application_no !== rawInput) {
    return {
      valid: false,
      statusCode: 400,
      message: `ধারাবাহিকতা অনুযায়ী আপনার পরবর্তী অব্যবহৃত অনুমোদিত আবেদন নম্বর হলো ${nextExpected.application_no}। অনুগ্রহ করে প্রথমে সেটি ব্যবহার করুন।`,
      expectedApplicationNo: nextExpected.application_no,
    };
  }

  return {
    valid: true,
    application: {
      ...matchedApp,
      _id: matchedApp._id.toString(),
      id: matchedApp._id.toString(),
    },
  };
}

/**
 * Syncs an Admin-approved leave application (`advance` OR `past`) directly into
 * `teacher_leaves` and `teacherattendance` so those dates are immediately marked
 * as `LEAVE` (preventing attendance lockouts and salary deductions).
 */
async function syncApprovedLeaveToAttendance({
  applicationDoc,
  teacherLeavesCollection,
  teacherAttendanceCollection,
  offDaysCollection,
}) {
  if (!applicationDoc || !teacherLeavesCollection || !teacherAttendanceCollection) {
    return { syncedLeaveId: null, dates: [] };
  }

  const now = new Date();
  const appIdStr = String(applicationDoc._id);
  const applicationNo = String(applicationDoc.application_no || "").trim();
  const category = getTeacherCategory(applicationDoc.teacherDesignation || "");
  const approvedDays = Math.max(
    1,
    Number(applicationDoc.approvedDays || applicationDoc.totalDays || 1),
  );

  // Clean up any previously synced auto-generated LEAVE records for this application (e.g. on edit)
  await unsyncApprovedLeaveFromAttendance({
    applicationId: appIdStr,
    syncedLeaveId: applicationDoc.syncedLeaveId,
    teacherLeavesCollection,
    teacherAttendanceCollection,
  });

  // Resolve working dates in [fromDate, toDate] skipping institutional & weekly off-days
  let workingDates = await resolveAdvanceLeaveDates({
    startDate: applicationDoc.fromDate,
    endDate: applicationDoc.toDate || null,
    approvedDays,
    category,
    offDaysCollection,
  });

  // Fallback: if all dates in [fromDate, toDate] fell on off-days, still record startDate cleanly
  if (workingDates.length === 0 && isValidDateStr(applicationDoc.fromDate)) {
    workingDates = [applicationDoc.fromDate];
  }

  // Cap to Admin's approvedDays count if fewer than total working dates in range
  const finalDates =
    workingDates.length > approvedDays
      ? workingDates.slice(0, approvedDays)
      : workingDates;

  const leaveDoc = {
    leaveApplicationId: appIdStr,
    teacherEmail: applicationDoc.teacherEmail,
    teacherName: applicationDoc.teacherName,
    teacherId: applicationDoc.teacherId,
    teacherDesignation: applicationDoc.teacherDesignation || "শিক্ষক",
    category,
    leaveType: applicationDoc.leaveType === "past" ? "past" : "advance",
    applicationNo,
    approvedDays: finalDates.length,
    requestedApprovedDays: approvedDays,
    unapprovedDays: 0,
    startDate: finalDates[0] || applicationDoc.fromDate,
    endDate: finalDates[finalDates.length - 1] || applicationDoc.toDate,
    dates: finalDates,
    unapprovedDates: [],
    resolvedDates: finalDates,
    remarks: applicationDoc.reason || applicationDoc.adminRemarks || "",
    status: "approved",
    createdAt: now,
    updatedAt: now,
  };

  const insertRes = await teacherLeavesCollection.insertOne(leaveDoc);
  const syncedLeaveId = insertRes.insertedId.toString();

  // Upsert LEAVE markers in teacherattendance without overwriting any existing check-in
  for (const dt of finalDates) {
    const existingRec = await teacherAttendanceCollection.findOne({
      teacherEmail: applicationDoc.teacherEmail,
      date: dt,
    });
    if (existingRec && hasCheckedInOnRecord(existingRec)) {
      continue;
    }

    await teacherAttendanceCollection.updateOne(
      { teacherEmail: applicationDoc.teacherEmail, date: dt },
      {
        $set: {
          teacherEmail: applicationDoc.teacherEmail,
          teacherName: applicationDoc.teacherName,
          teacherId: applicationDoc.teacherId,
          teacherDesignation: applicationDoc.teacherDesignation || "শিক্ষক",
          category,
          date: dt,
          status: "LEAVE",
          isLeave: true,
          leaveType: applicationDoc.leaveType === "past" ? "past" : "advance",
          leaveApplicationNo: applicationNo,
          leaveApplicationId: appIdStr,
          leaveId: syncedLeaveId,
          leaveRemarks: applicationDoc.reason || applicationDoc.adminRemarks || null,
          isAbsentResolved: true,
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

  return { syncedLeaveId, dates: finalDates };
}

/**
 * Removes previously synced auto-generated `teacher_leaves` and `teacherattendance`
 * LEAVE markers (preserving any record where the teacher actually checked in).
 */
async function unsyncApprovedLeaveFromAttendance({
  applicationId,
  syncedLeaveId,
  teacherLeavesCollection,
  teacherAttendanceCollection,
}) {
  const appIdStr = applicationId ? String(applicationId) : "";
  const leaveIdStr = syncedLeaveId ? String(syncedLeaveId) : "";

  if (teacherLeavesCollection) {
    const orClauses = [];
    if (appIdStr) orClauses.push({ leaveApplicationId: appIdStr });
    if (leaveIdStr && ObjectId.isValid(leaveIdStr)) {
      orClauses.push({ _id: new ObjectId(leaveIdStr) });
    }
    if (orClauses.length > 0) {
      await teacherLeavesCollection.deleteMany({ $or: orClauses });
    }
  }

  if (teacherAttendanceCollection) {
    const orClauses = [];
    if (appIdStr) orClauses.push({ leaveApplicationId: appIdStr });
    if (leaveIdStr) orClauses.push({ leaveId: leaveIdStr });
    if (orClauses.length > 0) {
      await teacherAttendanceCollection.deleteMany({
        $or: orClauses,
        checkInTime: null,
        isLeave: true,
      });
    }
  }
}

module.exports = {
  DEFAULT_YEARLY_CASUAL_LEAVE_DAYS,
  toEnglishDigits,
  calculateInclusiveDays,
  getBengaliWeekdayFromDateStr,
  extractTeacherIdSuffix,
  buildCasualLeaveSummary,
  getTeacherYearlyCasualLeaveSummary,
  generateNextLeaveApplicationNo,
  validateLeaveApplicationForAttendance,
  syncApprovedLeaveToAttendance,
  unsyncApprovedLeaveFromAttendance,
};
