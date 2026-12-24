const {
  getDaysInMonth,
  isWeeklyOffDay,
  isValidDateStr,
} = require("./attendanceConfig");
const institutionConfig = require("../config/institutionConfig");

const BN_TO_EN_MAP = {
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

function bnToEnDigits(val = "") {
  return String(val ?? "").replace(/[০-৯]/g, (d) => BN_TO_EN_MAP[d] ?? d);
}

function parseNumericAmount(val) {
  if (typeof val === "number") {
    return Number.isFinite(val) && val > 0 ? val : 0;
  }
  const cleaned = bnToEnDigits(String(val ?? ""))
    .replace(/,/g, "")
    .replace(/[^\d.]/g, "");
  const num = parseFloat(cleaned);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/**
 * Extracts structured salary components & base monthly salary from a Teacher or Staff document.
 */
function resolveBaseSalary(doc = {}) {
  const sd = doc?.salaryDetails || {};
  const basicSalary = parseNumericAmount(
    sd.basicSalary ?? doc?.basicSalary ?? 0,
  );
  const houseRent = parseNumericAmount(sd.houseRent ?? doc?.houseRent ?? 0);
  const medicalAllowance = parseNumericAmount(
    sd.medicalAllowance ?? doc?.medicalAllowance ?? 0,
  );
  const otherAllowance = parseNumericAmount(
    sd.otherAllowance ?? doc?.otherAllowance ?? 0,
  );

  const componentSum =
    basicSalary + houseRent + medicalAllowance + otherAllowance;
  const explicitTotal = parseNumericAmount(
    sd.totalSalary ?? doc?.totalSalary ?? doc?.monthlySalary ?? doc?.salary ?? 0,
  );

  const baseSalary = explicitTotal > 0 ? explicitTotal : componentSum;

  return {
    basicSalary: basicSalary > 0 ? basicSalary : baseSalary,
    houseRent,
    medicalAllowance,
    otherAllowance,
    totalSalary: baseSalary,
    baseSalary,
  };
}

/**
 * Centralized Attendance-Based Salary Deduction Engine (Shared by Teachers & Staff).
 * Business rules:
 *  - Every unapproved absent day = 1 deduction day.
 *  - Every 3 late days = 1 absent day (`Math.floor(lateDays / 3)`).
 *  - Total effective absent days = `absentDays + Math.floor(lateDays / 3)`.
 *  - Daily rate = `baseSalary / daysInMonth` (proportional monthly rate).
 */
function computeAttendanceSalaryBreakdown({
  baseSalary = 0,
  daysInMonth = 30,
  totalWorkingDays = 0,
  presentDays = 0,
  approvedLeaveDays = 0,
  absentDays = 0,
  lateDays = 0,
  onTimeDays = 0,
}) {
  const safeBase = Math.max(0, parseNumericAmount(baseSalary));
  const safeDaysInMonth = Math.max(1, Number(daysInMonth) || 30);
  const safeWorking = Math.max(0, Number(totalWorkingDays) || 0);
  const safePresent = Math.max(0, Number(presentDays) || 0);
  const safeLeave = Math.max(0, Number(approvedLeaveDays) || 0);
  const safeAbsent = Math.max(0, Number(absentDays) || 0);
  const safeLate = Math.max(0, Number(lateDays) || 0);
  const safeOnTime = Math.max(0, Number(onTimeDays) || 0);

  const lateConvertedAbsents = Math.floor(safeLate / 3);
  const effectiveAbsentDays = safeAbsent + lateConvertedAbsents;
  const dailyRate = safeBase > 0 ? safeBase / safeDaysInMonth : 0;
  const rawDeduction = Math.round(dailyRate * effectiveAbsentDays);
  const totalDeductionAmount =
    safeBase > 0 ? Math.min(safeBase, Math.max(0, rawDeduction)) : 0;
  const netPayableSalary = Math.max(
    0,
    Math.round(safeBase - totalDeductionAmount),
  );

  return {
    baseSalary: Math.round(safeBase),
    daysInMonth: safeDaysInMonth,
    totalWorkingDays: safeWorking,
    totalOfficeDays: safeWorking,
    presentDays: safePresent,
    onTimeDays: safeOnTime,
    approvedLeaveDays: safeLeave,
    absentDays: safeAbsent,
    unapprovedAbsentDays: safeAbsent,
    lateDays: safeLate,
    lateConvertedAbsents,
    lateDeductionDays: lateConvertedAbsents,
    effectiveAbsentDays,
    totalDeductionDays: effectiveAbsentDays,
    dailyRate: Math.round(dailyRate * 100) / 100,
    totalDeductionAmount,
    netPayableSalary,
    onTimeRate:
      safePresent > 0 ? Math.round((safeOnTime / safePresent) * 100) : 100,
  };
}

function formatDhakaTimeShort(iso) {
  if (!iso) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: institutionConfig.campus.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(iso));
  } catch {
    return "";
  }
}

/**
 * Evaluates a Staff member's attendance logs for a given month using the exact
 * same absence + 3-late-days-to-1-absent deduction engine used for Teachers.
 */
function evaluateStaffMonthAttendance({
  logs = [],
  yearNum,
  monthNum,
  todayStr,
  offDaysMap = new Map(),
  joiningDate = "",
  profileDoc = {},
}) {
  const safeMonth = Math.min(12, Math.max(1, Number(monthNum) || 1));
  const safeYear = Number(yearNum) || new Date().getFullYear();
  const monthStr = `${safeYear}-${String(safeMonth).padStart(2, "0")}`;
  const daysInMonth = getDaysInMonth(safeYear, safeMonth);
  const validJoiningDate = isValidDateStr(joiningDate) ? joiningDate : "";

  const logByDate = new Map();
  for (const l of Array.isArray(logs) ? logs : []) {
    if (l?.date) {
      logByDate.set(String(l.date).trim(), l);
    }
  }

  let totalWorkingDays = 0;
  let presentDays = 0;
  let onTimeDays = 0;
  let approvedLeaveDays = 0;
  let absentDays = 0;
  let lateDays = 0;
  let totalMinutesWorked = 0;
  const auditLog = [];

  for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
    const dateStr = `${monthStr}-${String(dayNum).padStart(2, "0")}`;
    if (todayStr && dateStr > todayStr) continue;
    if (validJoiningDate && dateStr < validJoiningDate) continue;

    const log = logByDate.get(dateStr) || null;
    const hasCheckedIn = Boolean(log?.checkInTime);
    const isLeave =
      !hasCheckedIn &&
      (String(log?.status || "").toLowerCase() === "leave" ||
        String(log?.checkInStatus || "").toLowerCase() === "leave" ||
        Boolean(log?.isApprovedLeave));

    const instOffDay = offDaysMap instanceof Map ? offDaysMap.get(dateStr) : null;
    const weeklyOff = isWeeklyOffDay("non-residential", dateStr);

    if ((instOffDay || weeklyOff) && !hasCheckedIn) {
      continue;
    }

    totalWorkingDays++;

    if (isLeave) {
      approvedLeaveDays++;
      auditLog.push({
        date: dateStr,
        status: "LEAVE",
        statusLabelBn: "অনুমোদিত ছুটি",
        reason: log?.leaveReason || "অনুমোদিত ছুটি",
        deductionDays: 0,
      });
      continue;
    }

    if (!hasCheckedIn) {
      absentDays++;
      auditLog.push({
        date: dateStr,
        status: "ABSENT",
        statusLabelBn: "অননুমোদিত অনুপস্থিতি",
        reason: "অনুমোদিত ছুটি ব্যতীত অনুপস্থিতি (১ দিন কর্তন)",
        deductionDays: 1,
      });
      continue;
    }

    presentDays++;
    if (typeof log?.durationMinutes === "number" && log.durationMinutes > 0) {
      totalMinutesWorked += log.durationMinutes;
    }

    const isLate = String(log?.checkInStatus || "").toLowerCase() === "late";
    if (isLate) {
      lateDays++;
      auditLog.push({
        date: dateStr,
        status: "LATE",
        statusLabelBn: "বিলম্বে উপস্থিতি",
        reason: log?.checkInTime
          ? `প্রবেশ: ${formatDhakaTimeShort(log.checkInTime)}`
          : "বিলম্বে প্রবেশ",
        deductionDays: 0,
        checkInTime: log?.checkInTime || null,
        checkOutTime: log?.checkOutTime || null,
      });
    } else {
      onTimeDays++;
    }
  }

  const salaryComponents = resolveBaseSalary(profileDoc);
  const breakdown = computeAttendanceSalaryBreakdown({
    baseSalary: salaryComponents.baseSalary,
    daysInMonth,
    totalWorkingDays,
    presentDays,
    approvedLeaveDays,
    absentDays,
    lateDays,
    onTimeDays,
  });

  return {
    month: String(safeMonth).padStart(2, "0"),
    year: String(safeYear),
    monthKey: monthStr,
    evaluatedUpTo:
      todayStr && monthStr === todayStr.slice(0, 7)
        ? todayStr
        : `${monthStr}-${String(daysInMonth).padStart(2, "0")}`,
    salaryComponents,
    ...breakdown,
    totalHoursWorked: Math.round((totalMinutesWorked / 60) * 10) / 10,
    auditLog,
  };
}

module.exports = {
  parseNumericAmount,
  resolveBaseSalary,
  computeAttendanceSalaryBreakdown,
  evaluateStaffMonthAttendance,
};
