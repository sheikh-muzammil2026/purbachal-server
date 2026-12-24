const {
  isValidDateStr,
  getDayOfWeekFromDateStr,
  addDaysToDateStr,
  getDaysInMonth,
  getDhakaTime,
  getTeacherCategory,
  isMultiShiftCategory,
  isWeeklyOffDay,
  getDisabledShiftsForDate,
  RESIDENTIAL_ATTENDANCE_RULES,
  HIFZ_ATTENDANCE_RULES,
} = require("./attendanceConfig");
const { getOffDaysMapForRange } = require("./offDayHelpers");
const institutionConfig = require("../config/institutionConfig");

function escapeRegex(str = "") {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasCheckedInOnRecord(doc) {
  if (!doc) return false;
  if (doc.checkInTime) return true;
  if (doc.shifts && typeof doc.shifts === "object") {
    return Object.values(doc.shifts).some((s) => Boolean(s && s.checkInTime));
  }
  return false;
}

function isLeaveRecord(doc) {
  if (!doc) return false;
  return doc.status === "LEAVE" || doc.isLeave === true;
}

function isResolvedAbsentRecord(doc) {
  if (!doc) return false;
  return (
    doc.isAbsentResolved === true ||
    doc.unapprovedAbsent === true ||
    (doc.status === "ABSENT" && Boolean(doc.absenceResolutionId))
  );
}

function isWorkingDayForTeacher(category, dateStr, offDayMap) {
  if (!isValidDateStr(dateStr)) return false;
  if (offDayMap && offDayMap.has(dateStr)) return false;
  if (isWeeklyOffDay(category, dateStr)) return false;
  return true;
}

/**
 * Resolves working dates starting from startDate for Advance Leave.
 * If endDate is provided, returns all dates in [startDate, endDate] skipping institutional off-days and weekly off-days.
 * If only approvedDays is provided, collects `approvedDays` working dates starting from startDate.
 */
async function resolveAdvanceLeaveDates({
  startDate,
  endDate,
  approvedDays,
  category,
  offDaysCollection,
}) {
  if (!isValidDateStr(startDate)) return [];

  const targetDays = Number(approvedDays) || 0;
  const maxSpan = endDate && isValidDateStr(endDate)
    ? endDate
    : addDaysToDateStr(startDate, Math.max(targetDays * 2 + 15, 60));

  const offDayMap = await getOffDaysMapForRange(
    offDaysCollection,
    startDate,
    maxSpan >= startDate ? maxSpan : startDate,
  );

  const selectedDates = [];
  let cursor = startDate;
  const MAX_ITERATIONS = 180;

  if (endDate && isValidDateStr(endDate) && endDate >= startDate) {
    let steps = 0;
    while (cursor <= endDate && steps < MAX_ITERATIONS) {
      if (isWorkingDayForTeacher(category, cursor, offDayMap)) {
        selectedDates.push(cursor);
      }
      cursor = addDaysToDateStr(cursor, 1);
      steps++;
    }
    return selectedDates;
  }

  let steps = 0;
  while (selectedDates.length < targetDays && steps < MAX_ITERATIONS) {
    if (isWorkingDayForTeacher(category, cursor, offDayMap)) {
      selectedDates.push(cursor);
    }
    cursor = addDaysToDateStr(cursor, 1);
    steps++;
  }

  return selectedDates;
}

/**
 * Checks whether a teacher has unresolved ABSENT previous working day(s) before todayStr.
 * Automatically skips configured institutional off-days and weekly non-working days (Friday for non-residential).
 */
async function findPreviousUnresolvedAbsences({
  teacherEmail,
  teacherCreatedAt,
  category,
  todayStr,
  teacherAttendanceCollection,
  teacherLeavesCollection,
  offDaysCollection,
}) {
  const emptyResult = {
    required: false,
    missingDates: [],
    missingCount: 0,
  };

  if (!teacherEmail || !isValidDateStr(todayStr) || !teacherAttendanceCollection) {
    return emptyResult;
  }

  // If teacher account was created today or later, do not block for prior days
  if (teacherCreatedAt) {
    try {
      const createdDateStr = getDhakaTime(new Date(teacherCreatedAt)).dateStr;
      if (createdDateStr >= todayStr) {
        return emptyResult;
      }
    } catch (_) {}
  }

  const lookbackStart = addDaysToDateStr(todayStr, -45);
  const offDayMap = await getOffDaysMapForRange(
    offDaysCollection,
    lookbackStart,
    todayStr,
  );

  // If today itself is an institutional off-day or weekly off-day for this teacher, don't block
  if (!isWorkingDayForTeacher(category, todayStr, offDayMap)) {
    return emptyResult;
  }

  // Find the immediately preceding working day before todayStr
  let prevWorkingDay = null;
  let cursor = addDaysToDateStr(todayStr, -1);
  for (let i = 0; i < 35; i++) {
    if (isWorkingDayForTeacher(category, cursor, offDayMap)) {
      prevWorkingDay = cursor;
      break;
    }
    cursor = addDaysToDateStr(cursor, -1);
  }

  if (!prevWorkingDay) {
    return emptyResult;
  }

  const cleanEmail = String(teacherEmail).trim().toLowerCase();
  const emailRegex = new RegExp(`^${escapeRegex(cleanEmail)}$`, "i");

  // Fetch attendance records in the lookback window + teacher's earliest record ever
  const [recentRecords, earliestArr, leaveDocs] = await Promise.all([
    teacherAttendanceCollection
      .find({
        teacherEmail: { $regex: emailRegex },
        date: { $gte: lookbackStart, $lte: prevWorkingDay },
      })
      .toArray()
      .catch(() => []),
    teacherAttendanceCollection
      .find({
        teacherEmail: { $regex: emailRegex },
        date: { $lt: todayStr },
      })
      .sort({ date: 1 })
      .limit(1)
      .toArray()
      .catch(() => []),
    teacherLeavesCollection
      ? teacherLeavesCollection
          .find({
            teacherEmail: { $regex: emailRegex },
            resolvedDates: { $gte: lookbackStart },
          })
          .toArray()
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  const recordByDate = new Map();
  for (const rec of recentRecords) {
    if (rec && rec.date) {
      recordByDate.set(rec.date, rec);
    }
  }

  const coveredLeaveDates = new Set();
  for (const lv of leaveDocs) {
    const allDates = [
      ...(Array.isArray(lv.dates) ? lv.dates : []),
      ...(Array.isArray(lv.unapprovedDates) ? lv.unapprovedDates : []),
      ...(Array.isArray(lv.resolvedDates) ? lv.resolvedDates : []),
    ];
    for (const d of allDates) {
      coveredLeaveDates.add(d);
    }
  }

  const isDateSatisfied = (dateStr) => {
    if (coveredLeaveDates.has(dateStr)) return true;
    const rec = recordByDate.get(dateStr);
    if (!rec) return false;
    return (
      hasCheckedInOnRecord(rec) ||
      isLeaveRecord(rec) ||
      isResolvedAbsentRecord(rec)
    );
  };

  // If the immediately preceding working day is satisfied, teacher is unlocked
  if (isDateSatisfied(prevWorkingDay)) {
    return emptyResult;
  }

  const earliestRecordDate = earliestArr[0]?.date || null;
  const hasPriorHistory = Boolean(earliestRecordDate || leaveDocs.length > 0);

  const missingDates = [prevWorkingDay];

  // If the teacher already has prior history in the system, scan consecutively backwards
  // until we hit their last satisfied working day (capped at 15 working days / earliest record).
  if (hasPriorHistory) {
    let scanCursor = addDaysToDateStr(prevWorkingDay, -1);
    const MAX_CONSECUTIVE_WORKING_DAYS = 15;
    let calendarSteps = 0;

    while (
      missingDates.length < MAX_CONSECUTIVE_WORKING_DAYS &&
      calendarSteps < 35 &&
      scanCursor >= lookbackStart
    ) {
      if (earliestRecordDate && scanCursor < earliestRecordDate) {
        break;
      }

      if (isWorkingDayForTeacher(category, scanCursor, offDayMap)) {
        if (isDateSatisfied(scanCursor)) {
          break;
        }
        missingDates.push(scanCursor);
      }

      scanCursor = addDaysToDateStr(scanCursor, -1);
      calendarSteps++;
    }
  }

  missingDates.sort();

  return {
    required: missingDates.length > 0,
    missingDates,
    missingCount: missingDates.length,
  };
}

/**
 * Formats an ISO timestamp into HH:MM (24h or 12h compact) in Asia/Dhaka for report cells
 */
function formatDhakaTimeCompact(isoString) {
  if (!isoString) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: institutionConfig.campus.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(isoString));
  } catch {
    return "";
  }
}

/**
 * Builds complete 1-31 monthly attendance sheets per teacher with summary totals,
 * off-days, Friday 2-term rule (Residential & Hifz), Saturday 9:00 AM rule, and leaves.
 */
function buildMonthlyTeacherSheets({
  monthStr,
  typeFilter = "all",
  unifiedCatalog = [],
  attendanceLogs = [],
  leaveRecords = [],
  offDaysMap = new Map(),
  todayStr,
}) {
  const [yearNum, monthNum] = monthStr.split("-").map(Number);
  const daysInMonth = getDaysInMonth(yearNum, monthNum);

  const logsByEmailDate = new Map();
  for (const log of attendanceLogs) {
    const emailLower = (log.teacherEmail || "").trim().toLowerCase();
    if (!emailLower || !log.date) continue;
    if (!logsByEmailDate.has(emailLower)) {
      logsByEmailDate.set(emailLower, new Map());
    }
    logsByEmailDate.get(emailLower).set(log.date, log);
  }

  const leaveMetaByEmailDate = new Map();
  for (const lv of leaveRecords) {
    const emailLower = (lv.teacherEmail || "").trim().toLowerCase();
    if (!emailLower) continue;
    if (!leaveMetaByEmailDate.has(emailLower)) {
      leaveMetaByEmailDate.set(emailLower, new Map());
    }
    const mapForTeacher = leaveMetaByEmailDate.get(emailLower);

    const approvedList = Array.isArray(lv.dates) ? lv.dates : [];
    for (const d of approvedList) {
      if (d.startsWith(monthStr)) {
        mapForTeacher.set(d, {
          status: "LEAVE",
          applicationNo: lv.applicationNo || "",
          leaveType: lv.leaveType || "advance",
          remarks: lv.remarks || "",
        });
      }
    }

    const unapprovedList = Array.isArray(lv.unapprovedDates)
      ? lv.unapprovedDates
      : [];
    for (const d of unapprovedList) {
      if (d.startsWith(monthStr) && !mapForTeacher.has(d)) {
        mapForTeacher.set(d, {
          status: "ABSENT",
          applicationNo: lv.applicationNo || "",
          leaveType: lv.leaveType || "absence_resolution",
          isUnapproved: true,
          remarks: lv.remarks || "",
        });
      }
    }
  }

  const allTeachers = [];
  const nonResidentialTeachers = [];
  const residentialTeachers = [];

  for (let i = 0; i < unifiedCatalog.length; i++) {
    const teacher = unifiedCatalog[i];
    const emailLower = (teacher.email || "").trim().toLowerCase();
    const category = teacher.category || getTeacherCategory(teacher.designation);
    const isMultiShift = isMultiShiftCategory(category);
    const teacherType = isMultiShift ? "residential" : "non-residential";
    const teacherTypeLabelBn =
      category === "hifz"
        ? "হিফজ (আবাসিক)"
        : category === "residential"
          ? "আবাসিক"
          : "অনাবাসিক";

    if (typeFilter === "residential" && !isMultiShift) continue;
    if (typeFilter === "non-residential" && isMultiShift) continue;

    const teacherDateLogs = logsByEmailDate.get(emailLower) || new Map();
    const teacherLeaveDates = leaveMetaByEmailDate.get(emailLower) || new Map();

    const days = [];
    let totalWorkingDays = 0;
    let presentDays = 0;
    let onTimeDays = 0;
    let lateDays = 0;
    let earlyExitDays = 0;
    let approvedLeaveDays = 0;
    let unapprovedAbsentDays = 0;
    let offDaysCount = 0;

    const lateComments = [];
    const earlyComments = [];

    for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
      const dateStr = `${monthStr}-${String(dayNum).padStart(2, "0")}`;
      const dayOfWeek = getDayOfWeekFromDateStr(dateStr);
      const isFriday = dayOfWeek === 5;
      const isSaturday = dayOfWeek === 6;
      const isFuture = dateStr > todayStr;

      const instOffDay = offDaysMap.get(dateStr) || null;
      const weeklyOff = isWeeklyOffDay(category, dateStr);
      const isOffDay = Boolean(instOffDay || weeklyOff);
      const offDayTitle = instOffDay
        ? instOffDay.title
        : weeklyOff
          ? "সাপ্তাহিক ছুটি (শুক্রবার)"
          : null;

      const disabledShifts = getDisabledShiftsForDate(category, dateStr);
      const log = teacherDateLogs.get(dateStr) || null;
      const leaveMeta = teacherLeaveDates.get(dateStr) || null;

      const checkedIn = hasCheckedInOnRecord(log);
      const isLeave =
        !checkedIn &&
        (isLeaveRecord(log) || (leaveMeta && leaveMeta.status === "LEAVE"));

      let dayStatus = "ABSENT";
      if (checkedIn) {
        if (isMultiShift && log.shifts) {
          const activeShiftVals = ["shift1", "shift2", "shift3"]
            .filter((sKey) => !disabledShifts.includes(sKey))
            .map((sKey) => log.shifts[sKey])
            .filter((s) => Boolean(s && s.checkInTime));
          if (activeShiftVals.length > 0) {
            dayStatus = activeShiftVals.some((s) => s.checkInStatus === "Late")
              ? "LATE"
              : "PRESENT";
          } else {
            dayStatus = log.checkInStatus === "Late" ? "LATE" : "PRESENT";
          }
        } else {
          dayStatus = log.checkInStatus === "Late" ? "LATE" : "PRESENT";
        }
      } else if (isOffDay) {
        dayStatus = "OFF_DAY";
      } else if (isLeave) {
        dayStatus = "LEAVE";
      } else if (isFuture) {
        dayStatus = "FUTURE";
      } else {
        dayStatus = "ABSENT";
      }

      const leaveApplicationNo =
        log?.leaveApplicationNo || leaveMeta?.applicationNo || "";

      // Collect comments & build shift records
      let shiftsDetail = null;
      let hasEarlyExitToday = false;

      if (isMultiShift) {
        const shiftRulesRef =
          category === "hifz" ? HIFZ_ATTENDANCE_RULES : RESIDENTIAL_ATTENDANCE_RULES;
        shiftsDetail = {};

        ["shift1", "shift2", "shift3"].forEach((sKey) => {
          const isDisabled = disabledShifts.includes(sKey);
          const sLog = log?.shifts?.[sKey] || null;
          const sName = shiftRulesRef[sKey]?.name || sKey;

          if (isDisabled) {
            shiftsDetail[sKey] = {
              shiftId: sKey,
              name: sName,
              disabled: true,
              status: "OFF",
              checkInTime: null,
              checkInFormatted: "",
              checkInStatus: null,
              checkInComment: null,
              checkOutTime: null,
              checkOutFormatted: "",
              checkOutStatus: null,
              checkOutComment: null,
            };
            return;
          }

          let sStatus = dayStatus;
          if (sLog && sLog.checkInTime) {
            sStatus = sLog.checkInStatus === "Late" ? "LATE" : "PRESENT";
          } else if (isOffDay) {
            sStatus = "OFF_DAY";
          } else if (isLeave) {
            sStatus = "LEAVE";
          } else if (isFuture) {
            sStatus = "FUTURE";
          } else {
            sStatus = "ABSENT";
          }

          if (sLog?.checkInComment) {
            lateComments.push({
              date: dateStr,
              shift: sName,
              comment: `${sName}: ${sLog.checkInComment}`,
            });
          }
          if (sLog?.checkOutComment) {
            earlyComments.push({
              date: dateStr,
              shift: sName,
              comment: `${sName}: ${sLog.checkOutComment}`,
            });
          }
          if (sLog?.checkOutStatus === "Early") {
            hasEarlyExitToday = true;
          }

          shiftsDetail[sKey] = {
            shiftId: sKey,
            name: sName,
            disabled: false,
            status: sStatus,
            checkInTime: sLog?.checkInTime || null,
            checkInFormatted: formatDhakaTimeCompact(sLog?.checkInTime),
            checkInStatus: sLog?.checkInStatus || null,
            checkInComment: sLog?.checkInComment || null,
            checkOutTime: sLog?.checkOutTime || null,
            checkOutFormatted: formatDhakaTimeCompact(sLog?.checkOutTime),
            checkOutStatus: sLog?.checkOutStatus || null,
            checkOutComment: sLog?.checkOutComment || null,
          };
        });
      } else {
        if (log?.checkInComment) {
          lateComments.push({ date: dateStr, comment: log.checkInComment });
        }
        if (log?.checkOutComment) {
          earlyComments.push({ date: dateStr, comment: log.checkOutComment });
        }
        if (log?.checkOutStatus === "Early") {
          hasEarlyExitToday = true;
        }
      }

      // Build concise remark string
      const remarkParts = [];
      if (dayStatus === "OFF_DAY" && offDayTitle) {
        remarkParts.push(offDayTitle);
      } else if (dayStatus === "LEAVE") {
        remarkParts.push(
          leaveApplicationNo ? `ছুটি (${leaveApplicationNo})` : "অনুমোদিত ছুটি",
        );
      } else if (dayStatus === "ABSENT" && leaveApplicationNo) {
        remarkParts.push(`অননুমোদিত (${leaveApplicationNo})`);
      }
      if (log?.leaveRemarks) {
        remarkParts.push(log.leaveRemarks);
      }

      days.push({
        day: dayNum,
        date: dateStr,
        dayOfWeek,
        isFriday,
        isSaturday,
        isFuture,
        isOffDay,
        offDayTitle,
        status: dayStatus,
        checkInTime: log?.checkInTime || null,
        checkInFormatted: formatDhakaTimeCompact(log?.checkInTime),
        checkInStatus: log?.checkInStatus || null,
        checkInComment: log?.checkInComment || null,
        checkOutTime: log?.checkOutTime || null,
        checkOutFormatted: formatDhakaTimeCompact(log?.checkOutTime),
        checkOutStatus: log?.checkOutStatus || null,
        checkOutComment: log?.checkOutComment || null,
        leaveApplicationNo,
        remarks: remarkParts.join(" | "),
        disabledShifts,
        shifts: shiftsDetail,
      });

      // Aggregate summary counts (skip future days from working/absent totals)
      if (!isFuture) {
        if (isOffDay && !checkedIn) {
          offDaysCount++;
        } else {
          totalWorkingDays++;
          if (dayStatus === "PRESENT") {
            presentDays++;
            onTimeDays++;
          } else if (dayStatus === "LATE") {
            presentDays++;
            lateDays++;
          } else if (dayStatus === "LEAVE") {
            approvedLeaveDays++;
          } else if (dayStatus === "ABSENT") {
            unapprovedAbsentDays++;
          }
          if (hasEarlyExitToday) {
            earlyExitDays++;
          }
        }
      } else if (isOffDay) {
        offDaysCount++;
      }
    }

    const attendanceRate =
      totalWorkingDays > 0
        ? Math.round((presentDays / totalWorkingDays) * 100)
        : 0;

    const sheetObj = {
      mongoId: teacher._id ? teacher._id.toString() : `teacher-${i + 1}`,
      teacherId: teacher.teacherId || `${institutionConfig.name.short}-T-${String(i + 1).padStart(3, "0")}`,
      rawTeacherId: teacher.rawTeacherId || "",
      teacherName: teacher.fullName || teacher.name || "নাম পাওয়া যায়নি",
      teacherEmail: teacher.email || "",
      designation: teacher.designation || "শিক্ষক",
      podobi: teacher.designation || "শিক্ষক",
      category,
      teacherType,
      teacherTypeLabelBn,
      phone: teacher.phone || teacher.mobile || "",
      month: monthStr,
      year: yearNum,
      monthNumber: monthNum,
      daysInMonth,
      days,
      summary: {
        totalWorkingDays,
        presentDays,
        onTimeDays,
        lateDays,
        earlyExitDays,
        approvedLeaveDays,
        unapprovedAbsentDays,
        offDaysCount,
        attendanceRate,
      },
      // Flat backwards-compatible fields
      presentDays,
      onTimeDays,
      lateDays,
      earlyExitDays,
      approvedLeaveDays,
      absentDays: unapprovedAbsentDays,
      unapprovedAbsentDays,
      offDaysCount,
      totalWorkingDays,
      attendanceRate,
      lateComments,
      earlyComments,
    };

    allTeachers.push(sheetObj);
    if (isMultiShift) {
      residentialTeachers.push(sheetObj);
    } else {
      nonResidentialTeachers.push(sheetObj);
    }
  }

  return {
    month: monthStr,
    year: yearNum,
    monthNumber: monthNum,
    daysInMonth,
    totalTeachers: allTeachers.length,
    nonResidentialCount: nonResidentialTeachers.length,
    residentialCount: residentialTeachers.length,
    allTeachers,
    nonResidentialTeachers,
    residentialTeachers,
  };
}

module.exports = {
  hasCheckedInOnRecord,
  isLeaveRecord,
  isResolvedAbsentRecord,
  isWorkingDayForTeacher,
  resolveAdvanceLeaveDates,
  findPreviousUnresolvedAbsences,
  formatDhakaTimeCompact,
  buildMonthlyTeacherSheets,
};
