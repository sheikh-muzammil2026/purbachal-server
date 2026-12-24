const institutionConfig = require("../config/institutionConfig");

// Fixed Geofence Configuration for Madrasa premises (driven by institutionConfig)
const MADRASA_LOCATION = {
  LATITUDE: institutionConfig.campus.latitude,
  LONGITUDE: institutionConfig.campus.longitude,
  RADIUS_METERS: institutionConfig.campus.radiusMeters,
  MAX_ALLOWED_ACCURACY_METERS: institutionConfig.campus.maxAllowedAccuracyMeters,
  ACCURACY_TOLERANCE_METERS: institutionConfig.campus.accuracyToleranceMeters,
  NAME: institutionConfig.campus.nameBn,
  ADDRESS: institutionConfig.address.campusAddressBn,
};

// Attendance Schedule & Rules (Non-Residential Teachers)
// Office Hours: Sun-Thu 8:40 AM cutoff, Saturday 9:00 AM cutoff; Departure 12:30 PM
const ATTENDANCE_RULES = {
  OFFICE_START_HOUR: 8,
  OFFICE_START_MINUTE: 40,
  ON_TIME_CHECKIN_CUTOFF_HOUR: 8,
  ON_TIME_CHECKIN_CUTOFF_MINUTE: 40, // Sun-Thu: <= 8:40 AM is 'On Time', > 8:40 AM is 'Late'
  SATURDAY_CHECKIN_CUTOFF_HOUR: 9,
  SATURDAY_CHECKIN_CUTOFF_MINUTE: 0, // Saturday: <= 9:00 AM is 'On Time', > 9:00 AM is 'Late'
  OFFICE_END_HOUR: 12,
  OFFICE_END_MINUTE: 30, // >= 12:30 PM is 'On Time' departure, < 12:30 PM is 'Early'
};

// Staff Attendance Schedule & Rules (2 Terms Per Day)
// Term 1 (Morning Check-in): Last time is 5:30 AM
// Term 2 (Night Check-out): Window is 10:00 PM to 10:10 PM (22:00 to 22:10)
const STAFF_ATTENDANCE_RULES = {
  // টার্ম ১: সকালের হাজিরা / চেক-ইন (সর্বশেষ সময় ভোর ৫:৩০)
  TERM_1_TITLE: "১ম টার্ম (সকালের প্রবেশ হাজিরা)",
  TERM_1_CUTOFF_HOUR: 5,
  TERM_1_CUTOFF_MINUTE: 30, // <= 05:30 AM 'On Time', > 05:30 AM 'Late'
  TERM_1_CUTOFF_LABEL: "ভোর ০৫:৩০ টা",

  // টার্ম ২: রাতের হাজিরা / চেক-আউট (রাত ১০:০০ থেকে ১০:১০)
  TERM_2_TITLE: "২য় টার্ম (রাতের প্রস্থান হাজিরা)",
  TERM_2_START_HOUR: 22,
  TERM_2_START_MINUTE: 0,
  TERM_2_END_HOUR: 22,
  TERM_2_END_MINUTE: 10,
  TERM_2_WINDOW_LABEL: "রাত ১০:০০ টা - ১০:১০ টা",
};

/**
 * Calculates distance between two GPS coordinates using the Haversine formula
 */
function calculateDistanceMeters(lat1, lon1, lat2, lon2) {
  if (
    typeof lat1 !== "number" ||
    typeof lon1 !== "number" ||
    typeof lat2 !== "number" ||
    typeof lon2 !== "number" ||
    isNaN(lat1) ||
    isNaN(lon1) ||
    isNaN(lat2) ||
    isNaN(lon2)
  ) {
    return Infinity;
  }

  const R = 6371e3; // Earth's mean radius in meters
  const toRad = (deg) => (deg * Math.PI) / 180;

  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const deltaPhi = toRad(lat2 - lat1);
  const deltaLambda = toRad(lon2 - lon1);

  const a =
    Math.sin(deltaPhi / 2) * Math.sin(deltaPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(deltaLambda / 2) * Math.sin(deltaLambda / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
}

/**
 * Validates whether user coordinates are within the madrasa geofence radius
 */
function isWithinMadrasaGeofence(
  userLat,
  userLng,
  customRadius = MADRASA_LOCATION.RADIUS_METERS,
  accuracy = 0
) {
  const latNum = Number(userLat);
  const lngNum = Number(userLng);

  if (
    !Number.isFinite(latNum) ||
    !Number.isFinite(lngNum) ||
    latNum < -90 ||
    latNum > 90 ||
    lngNum < -180 ||
    lngNum > 180 ||
    (latNum === 0 && lngNum === 0)
  ) {
    return {
      isInside: false,
      isValidCoords: false,
      distance: Infinity,
      threshold: customRadius,
      accuracy: Number(accuracy) || 0,
      reason: "INVALID_COORDINATES",
    };
  }

  const accNum = Number.isFinite(Number(accuracy)) && Number(accuracy) > 0 ? Math.round(Number(accuracy)) : 0;
  const distance = calculateDistanceMeters(
    latNum,
    lngNum,
    MADRASA_LOCATION.LATITUDE,
    MADRASA_LOCATION.LONGITUDE
  );

  // Allow minor GPS jitter up to ACCURACY_TOLERANCE_METERS (50m) if accuracy is reported
  const tolerance = Math.min(accNum, MADRASA_LOCATION.ACCURACY_TOLERANCE_METERS || 50);
  const effectiveThreshold = customRadius + tolerance;

  return {
    isInside: distance <= effectiveThreshold,
    isValidCoords: true,
    distance: Math.round(distance),
    threshold: customRadius,
    effectiveThreshold: Math.round(effectiveThreshold),
    accuracy: accNum,
  };
}

/**
 * Validates a YYYY-MM-DD date string strictly
 */
function isValidDateStr(dateStr) {
  if (typeof dateStr !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [y, m, d] = dateStr.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const check = new Date(Date.UTC(y, m - 1, d));
  return (
    check.getUTCFullYear() === y &&
    check.getUTCMonth() === m - 1 &&
    check.getUTCDate() === d
  );
}

/**
 * Returns day of week (0=Sunday .. 5=Friday, 6=Saturday) from YYYY-MM-DD
 */
function getDayOfWeekFromDateStr(dateStr) {
  if (!isValidDateStr(dateStr)) return -1;
  const [y, m, d] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/**
 * Adds (or subtracts) days to a YYYY-MM-DD date string safely in UTC
 */
function addDaysToDateStr(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * Expands an inclusive [startDate, endDate] range into sorted YYYY-MM-DD strings
 */
function expandDateRange(startDate, endDate) {
  if (!isValidDateStr(startDate)) return [];
  const effectiveEnd = endDate && isValidDateStr(endDate) ? endDate : startDate;
  if (effectiveEnd < startDate) return [];

  const dates = [];
  let cursor = startDate;
  const MAX_DAYS = 366;
  while (cursor <= effectiveEnd && dates.length < MAX_DAYS) {
    dates.push(cursor);
    cursor = addDaysToDateStr(cursor, 1);
  }
  return dates;
}

/**
 * Number of days in a given year & 1-based month
 */
function getDaysInMonth(year, month1Based) {
  return new Date(Date.UTC(Number(year), Number(month1Based), 0)).getUTCDate();
}

/**
 * Extract time parts in Asia/Dhaka timezone (UTC+6)
 */
function getDhakaTime(date = new Date()) {
  const dateObj = date instanceof Date ? date : new Date(date);

  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: institutionConfig.campus.timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(dateObj);
  const map = {};
  for (const part of parts) {
    map[part.type] = part.value;
  }

  const year = map.year;
  const month = map.month;
  const day = map.day;
  const rawHour = parseInt(map.hour, 10);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = parseInt(map.minute, 10);
  const second = parseInt(map.second, 10);

  const dateStr = `${year}-${month}-${day}`;
  const minutesSinceMidnight = hour * 60 + minute;
  const dayOfWeek = getDayOfWeekFromDateStr(dateStr); // 0=Sun..5=Fri, 6=Sat

  return {
    year: parseInt(year, 10),
    month: parseInt(month, 10),
    day: parseInt(day, 10),
    dateStr,
    dayOfWeek,
    isFriday: dayOfWeek === 5,
    isSaturday: dayOfWeek === 6,
    hour,
    minute,
    second,
    minutesSinceMidnight,
    formattedTime: `${hour.toString().padStart(2, "0")}:${minute
      .toString()
      .padStart(2, "0")}:${second.toString().padStart(2, "0")}`,
  };
}

/**
 * Returns whether category uses 3-shift schedule (residential / hifz)
 */
function isMultiShiftCategory(category) {
  return category === "residential" || category === "hifz";
}

/**
 * Returns whether a given YYYY-MM-DD date is a weekly non-working day for the category.
 * Non-residential ('regular') teachers have Friday off.
 * Residential & Hifz teachers work 2 terms on Friday (Morning & Evening).
 */
function isWeeklyOffDay(category, dateStr) {
  const dow = getDayOfWeekFromDateStr(dateStr);
  if (dow === 5 && !isMultiShiftCategory(category)) {
    return true;
  }
  return false;
}

/**
 * Returns disabled shift IDs for a given date/category.
 * On Fridays, both Residential and Hifz teachers skip Term 2 ('shift2').
 */
function getDisabledShiftsForDate(category, dateOrDateStr = new Date()) {
  if (!isMultiShiftCategory(category)) return [];
  const dow =
    typeof dateOrDateStr === "string"
      ? getDayOfWeekFromDateStr(dateOrDateStr)
      : getDhakaTime(dateOrDateStr).dayOfWeek;
  if (dow === 5) {
    return ["shift2"];
  }
  return [];
}

/**
 * Returns active shift IDs for a given date/category.
 */
function getActiveShiftIdsForDate(category, dateOrDateStr = new Date()) {
  if (!isMultiShiftCategory(category)) return [];
  const disabled = getDisabledShiftsForDate(category, dateOrDateStr);
  return ["shift1", "shift2", "shift3"].filter((id) => !disabled.includes(id));
}

/**
 * Resolves effective check-in cutoff time for non-residential teachers.
 * Saturday: 09:00 AM; Sun-Thu: 08:40 AM
 */
function getNonResidentialCheckInCutoff(dateOrDateStr = new Date()) {
  const dow =
    typeof dateOrDateStr === "string"
      ? getDayOfWeekFromDateStr(dateOrDateStr)
      : getDhakaTime(dateOrDateStr).dayOfWeek;
  const isSaturday = dow === 6;
  const hour = isSaturday
    ? ATTENDANCE_RULES.SATURDAY_CHECKIN_CUTOFF_HOUR
    : ATTENDANCE_RULES.ON_TIME_CHECKIN_CUTOFF_HOUR;
  const minute = isSaturday
    ? ATTENDANCE_RULES.SATURDAY_CHECKIN_CUTOFF_MINUTE
    : ATTENDANCE_RULES.ON_TIME_CHECKIN_CUTOFF_MINUTE;
  const cutoffMinutes = hour * 60 + minute;
  return {
    hour,
    minute,
    cutoffMinutes,
    isSaturday,
    labelEn: isSaturday ? "09:00 AM" : "08:40 AM",
    labelBn: isSaturday ? "সকাল ০৯:০০ টা" : "সকাল ০৮:৪০ টা",
  };
}

/**
 * Evaluates arrival check-in status (Non-Residential Teacher)
 * Saturday: <= 09:00 AM is 'On Time', > 09:00 AM is 'Late'
 * Sun-Thu:  <= 08:40 AM is 'On Time', > 08:40 AM is 'Late'
 */
function evaluateCheckInStatus(date = new Date()) {
  const dhaka = getDhakaTime(date);
  const { cutoffMinutes } = getNonResidentialCheckInCutoff(dhaka.dateStr);
  return dhaka.minutesSinceMidnight <= cutoffMinutes ? "On Time" : "Late";
}

/**
 * Evaluates departure check-out status (Teacher)
 */
function evaluateCheckOutStatus(date = new Date()) {
  const { minutesSinceMidnight } = getDhakaTime(date);
  const cutoffMinutes =
    ATTENDANCE_RULES.OFFICE_END_HOUR * 60 +
    ATTENDANCE_RULES.OFFICE_END_MINUTE;

  return minutesSinceMidnight >= cutoffMinutes ? "On Time" : "Early";
}

/**
 * Evaluates Staff Term 1 Check-In (Morning):
 * Last time is 5:30 AM (05:30)
 */
function evaluateStaffCheckInStatus(date = new Date()) {
  const { minutesSinceMidnight } = getDhakaTime(date);
  const cutoffMinutes =
    STAFF_ATTENDANCE_RULES.TERM_1_CUTOFF_HOUR * 60 +
    STAFF_ATTENDANCE_RULES.TERM_1_CUTOFF_MINUTE; // 330 (05:30 AM)

  return minutesSinceMidnight <= cutoffMinutes ? "On Time" : "Late";
}

/**
 * Evaluates Staff Term 2 Check-Out (Night):
 * Official window is 10:00 PM to 10:10 PM (22:00 to 22:10)
 */
function evaluateStaffCheckOutStatus(date = new Date()) {
  const { minutesSinceMidnight } = getDhakaTime(date);
  const startWindowMinutes =
    STAFF_ATTENDANCE_RULES.TERM_2_START_HOUR * 60 +
    STAFF_ATTENDANCE_RULES.TERM_2_START_MINUTE; // 1320 (10:00 PM)
  const endWindowMinutes =
    STAFF_ATTENDANCE_RULES.TERM_2_END_HOUR * 60 +
    STAFF_ATTENDANCE_RULES.TERM_2_END_MINUTE; // 1330 (10:10 PM)

  if (minutesSinceMidnight < startWindowMinutes) {
    return "Early";
  }
  if (minutesSinceMidnight <= endWindowMinutes) {
    return "On Time";
  }
  return "Overtime";
}

/**
 * Returns current phase information for Staff 2-term attendance
 */
function getStaffShiftPhase(date = new Date()) {
  const { minutesSinceMidnight, formattedTime } = getDhakaTime(date);
  const t1Cutoff =
    STAFF_ATTENDANCE_RULES.TERM_1_CUTOFF_HOUR * 60 +
    STAFF_ATTENDANCE_RULES.TERM_1_CUTOFF_MINUTE;
  const t2Start =
    STAFF_ATTENDANCE_RULES.TERM_2_START_HOUR * 60 +
    STAFF_ATTENDANCE_RULES.TERM_2_START_MINUTE;
  const t2End =
    STAFF_ATTENDANCE_RULES.TERM_2_END_HOUR * 60 +
    STAFF_ATTENDANCE_RULES.TERM_2_END_MINUTE;

  return {
    currentTime: formattedTime,
    isTerm1OnTime: minutesSinceMidnight <= t1Cutoff,
    isTerm2Open: minutesSinceMidnight >= t2Start && minutesSinceMidnight <= t2End,
    isTerm2Early: minutesSinceMidnight < t2Start,
    isTerm2Overtime: minutesSinceMidnight > t2End,
    term1CutoffTime: "05:30 AM",
    term2Window: "10:00 PM - 10:10 PM",
  };
}

// Residential Teachers (আবাসিক শিক্ষক) Attendance Rules - 3 Shifts
const RESIDENTIAL_ATTENDANCE_RULES = {
  shift1: {
    id: "shift1",
    name: "১ম শিফট (সকাল)",
    nameEnglish: "Morning Shift",
    checkInStartHour: 4,
    checkInStartMinute: 0,
    checkInCutoffHour: 5,
    checkInCutoffMinute: 30, // Cutoff 5:30 AM (Late after 5:30 AM)
    checkInWindowLabel: "ভোর ০৪:০০ টা – ০৫:৩০ টা",
    checkOutStartHour: 7,
    checkOutStartMinute: 0,
    checkOutEndHour: 7,
    checkOutEndMinute: 10, // Early before 7:00 AM
    checkOutWindowLabel: "সকাল ০৭:০০ টা – ০৭:১০ টা",
  },
  shift2: {
    id: "shift2",
    name: "২য় শিফট (ক্লাস)",
    nameEnglish: "Class Shift",
    checkInStartHour: 7,
    checkInStartMinute: 15,
    checkInCutoffHour: 8,
    checkInCutoffMinute: 40, // Cutoff 8:45 AM (Late after 8:45 AM)
    checkInWindowLabel: "সকাল ০৮:৪০ এর পূর্বে",
    checkOutStartHour: 12,
    checkOutStartMinute: 0,
    checkOutEndHour: 12,
    checkOutEndMinute: 30, // Early before 12:00 PM
    checkOutWindowLabel: "দুপুর ১২:৩০ টা",
  },
  shift3: {
    id: "shift3",
    name: "৩য় শিফট (রাত/সন্ধ্যা)",
    nameEnglish: "Night Shift",
    checkInStartHour: 18,
    checkInStartMinute: 10,
    checkInCutoffHour: 18,
    checkInCutoffMinute: 20, // Cutoff 6:20 PM (Late after 6:20 PM)
    checkInWindowLabel: "সন্ধ্যা ০৬:১০ টা – ০৬:২০ টা",
    checkOutStartHour: 22,
    checkOutStartMinute: 0,
    checkOutEndHour: 22,
    checkOutEndMinute: 10, // Early before 10:00 PM
    checkOutWindowLabel: "রাত ১০:০০ টা – ১০:১০ টা",
  },
};

// Hifz Teachers (হিফজ শিক্ষক) Attendance Rules - 3 Shifts
const HIFZ_ATTENDANCE_RULES = {
  shift1: {
    id: "shift1",
    name: "১ম শিফট (সকাল)",
    nameEnglish: "Morning Shift",
    checkInStartHour: 4,
    checkInStartMinute: 0,
    checkInCutoffHour: 5,
    checkInCutoffMinute: 30, // Cutoff 5:30 AM (Late after 5:30 AM)
    checkInWindowLabel: "ভোর ০৪:০০ টা – ০৫:৩০ টা",
    checkOutStartHour: 9,
    checkOutStartMinute: 10,
    checkOutEndHour: 9,
    checkOutEndMinute: 30, // Early before 9:10 AM
    checkOutWindowLabel: "সকাল ০৯:১০ টা – ০৯:৩০ টা",
  },
  shift2: {
    id: "shift2",
    name: "২য় শিফট (দুপুর)",
    nameEnglish: "Noon Shift",
    checkInStartHour: 12,
    checkInStartMinute: 0,
    checkInCutoffHour: 14,
    checkInCutoffMinute: 20, // Cutoff 2:20 PM (Late after 2:20 PM)
    checkInWindowLabel: "দুপুর ১২:০০ টা – ০২:২০ টা",
    checkOutStartHour: 16,
    checkOutStartMinute: 10,
    checkOutEndHour: 16,
    checkOutEndMinute: 20, // Early before 4:10 PM
    checkOutWindowLabel: "বিকাল ০৪:১০ টা – ০৪:২০ টা",
  },
  shift3: {
    id: "shift3",
    name: "৩য় শিফট (রাত/সন্ধ্যা)",
    nameEnglish: "Night Shift",
    checkInStartHour: 18,
    checkInStartMinute: 10,
    checkInCutoffHour: 18,
    checkInCutoffMinute: 20, // Cutoff 6:20 PM (Late after 6:20 PM)
    checkInWindowLabel: "সন্ধ্যা ০৬:১০ টা – ০৬:২০ টা",
    checkOutStartHour: 22,
    checkOutStartMinute: 0,
    checkOutEndHour: 22,
    checkOutEndMinute: 10, // Early before 10:00 PM
    checkOutWindowLabel: "রাত ১০:০০ টা – ১০:১০ টা",
  },
};

/**
 * Categorizes a teacher designation into 'regular', 'residential', or 'hifz'
 * @param {string} designation
 * @returns {'regular'|'residential'|'hifz'}
 */
function getTeacherCategory(designation = "") {
  const norm = String(designation || "").trim();
  if (norm.includes("হিফজ") || norm.includes("হিফয") || norm.includes("হিফ্জ") || /hifz|hifdh/i.test(norm)) {
    return "hifz";
  }
  // Check 'অনাবাসিক' before 'আবাসিক' because 'অনাবাসিক' contains 'আবাসিক'
  if (norm.includes("অনাবাসিক") || /non-residential/i.test(norm)) {
    return "regular";
  }
  if (norm.includes("আবাসিক") || /residential/i.test(norm)) {
    return "residential";
  }
  return "regular";
}

/**
 * Returns shift rules dictionary for the category or null if regular
 * @param {'regular'|'residential'|'hifz'} category
 */
function getTeacherShiftRules(category) {
  if (category === "residential") return RESIDENTIAL_ATTENDANCE_RULES;
  if (category === "hifz") return HIFZ_ATTENDANCE_RULES;
  return null;
}

/**
 * Evaluates shift check-in status
 * @param {'regular'|'residential'|'hifz'} category
 * @param {string} shiftId ('shift1'|'shift2'|'shift3')
 * @param {Date|string|number} date
 */
function evaluateTeacherShiftCheckIn(category, shiftId = "shift1", date = new Date()) {
  const dhaka = getDhakaTime(date);
  const { minutesSinceMidnight, dateStr } = dhaka;

  if (category === "regular" || !category) {
    const cutoffInfo = getNonResidentialCheckInCutoff(dateStr);
    const isLate = minutesSinceMidnight > cutoffInfo.cutoffMinutes;
    return {
      status: isLate ? "Late" : "On Time",
      isLate,
      cutoffMinutes: cutoffInfo.cutoffMinutes,
      isSaturday: cutoffInfo.isSaturday,
      cutoffLabel: cutoffInfo.labelBn,
    };
  }

  const disabledShifts = getDisabledShiftsForDate(category, dateStr);
  if (disabledShifts.includes(shiftId)) {
    return {
      status: "OFF",
      isLate: false,
      isDisabled: true,
    };
  }

  const rulesMap = getTeacherShiftRules(category);
  const shiftRule = rulesMap ? rulesMap[shiftId] : null;

  if (!shiftRule) {
    return { status: "On Time", isLate: false };
  }

  const cutoff = shiftRule.checkInCutoffHour * 60 + shiftRule.checkInCutoffMinute;
  const isLate = minutesSinceMidnight > cutoff;

  return {
    status: isLate ? "Late" : "On Time",
    isLate,
    isDisabled: false,
    cutoffMinutes: cutoff,
    shift: shiftRule,
  };
}

/**
 * Evaluates shift check-out status
 * @param {'regular'|'residential'|'hifz'} category
 * @param {string} shiftId ('shift1'|'shift2'|'shift3')
 * @param {Date|string|number} date
 */
function evaluateTeacherShiftCheckOut(category, shiftId = "shift1", date = new Date()) {
  const dhaka = getDhakaTime(date);
  const { minutesSinceMidnight, dateStr } = dhaka;

  if (category === "regular" || !category) {
    const startOutMinutes =
      ATTENDANCE_RULES.OFFICE_END_HOUR * 60 + ATTENDANCE_RULES.OFFICE_END_MINUTE;
    const isEarly = minutesSinceMidnight < startOutMinutes;
    return {
      status: isEarly ? "Early" : "On Time",
      isEarly,
      startOutMinutes,
    };
  }

  const disabledShifts = getDisabledShiftsForDate(category, dateStr);
  if (disabledShifts.includes(shiftId)) {
    return {
      status: "OFF",
      isEarly: false,
      isDisabled: true,
    };
  }

  const rulesMap = getTeacherShiftRules(category);
  const shiftRule = rulesMap ? rulesMap[shiftId] : null;

  if (!shiftRule) {
    return { status: "On Time", isEarly: false };
  }

  const startOut = shiftRule.checkOutStartHour * 60 + shiftRule.checkOutStartMinute;
  const isEarly = minutesSinceMidnight < startOut;

  return {
    status: isEarly ? "Early" : "On Time",
    isEarly,
    isDisabled: false,
    startOutMinutes: startOut,
    shift: shiftRule,
  };
}

/**
 * Determines current active shift based on time of day (skipping shift2 on Fridays)
 * @param {'regular'|'residential'|'hifz'} category
 * @param {Date|string|number} date
 */
function getActiveTeacherShift(category, date = new Date()) {
  if (category === "regular" || !category) {
    return null;
  }
  const { minutesSinceMidnight, isFriday } = getDhakaTime(date);

  if (category === "residential") {
    // shift1 check-out is 07:10 (430m). Up to 450m (07:30 AM), consider shift1.
    if (minutesSinceMidnight < 450) return "shift1";
    // On Friday, shift2 is disabled — move directly to shift3 (Evening/Night)
    if (isFriday) return "shift3";
    // shift2 check-out is 12:00 (720m). Up to 900m (15:00 / 03:00 PM), consider shift2.
    if (minutesSinceMidnight < 900) return "shift2";
    // Remaining is shift3 (evening/night).
    return "shift3";
  }

  if (category === "hifz") {
    // shift1 check-out is 09:30 (570m). Up to 630m (10:30 AM), consider shift1.
    if (minutesSinceMidnight < 630) return "shift1";
    // On Friday, shift2 is disabled — move directly to shift3 (Evening/Night)
    if (isFriday) return "shift3";
    // shift2 check-out is 16:20 (980m). Up to 1020m (17:00 / 05:00 PM), consider shift2.
    if (minutesSinceMidnight < 1020) return "shift2";
    // Remaining is shift3.
    return "shift3";
  }

  return "shift1";
}

module.exports = {
  MADRASA_LOCATION,
  ATTENDANCE_RULES,
  STAFF_ATTENDANCE_RULES,
  RESIDENTIAL_ATTENDANCE_RULES,
  HIFZ_ATTENDANCE_RULES,
  calculateDistanceMeters,
  isWithinMadrasaGeofence,
  isValidDateStr,
  getDayOfWeekFromDateStr,
  addDaysToDateStr,
  expandDateRange,
  getDaysInMonth,
  getDhakaTime,
  isMultiShiftCategory,
  isWeeklyOffDay,
  getDisabledShiftsForDate,
  getActiveShiftIdsForDate,
  getNonResidentialCheckInCutoff,
  evaluateCheckInStatus,
  evaluateCheckOutStatus,
  evaluateStaffCheckInStatus,
  evaluateStaffCheckOutStatus,
  getStaffShiftPhase,
  getTeacherCategory,
  getTeacherShiftRules,
  evaluateTeacherShiftCheckIn,
  evaluateTeacherShiftCheckOut,
  getActiveTeacherShift,
};
