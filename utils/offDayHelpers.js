const { isValidDateStr, getDaysInMonth } = require("./attendanceConfig");

/**
 * Fetches institutional off-day entry matching a single YYYY-MM-DD date.
 */
async function getOffDayForDate(offDaysCollection, dateStr) {
  if (!offDaysCollection || !isValidDateStr(dateStr)) return null;
  const doc = await offDaysCollection
    .findOne({ dates: dateStr })
    .catch(() => null);
  if (!doc) return null;
  return {
    id: doc._id ? doc._id.toString() : "",
    title: doc.title || "প্রতিষ্ঠানিক ছুটি",
    reason: doc.reason || "",
    type: doc.type || "holiday",
    startDate: doc.startDate,
    endDate: doc.endDate,
  };
}

/**
 * Fetches a Map<YYYY-MM-DD, OffDayInfo> for all institutional off-days overlapping [startDate, endDate].
 */
async function getOffDaysMapForRange(offDaysCollection, startDate, endDate) {
  const dateMap = new Map();
  if (!offDaysCollection || !isValidDateStr(startDate) || !isValidDateStr(endDate)) {
    return dateMap;
  }

  const docs = await offDaysCollection
    .find({
      startDate: { $lte: endDate },
      endDate: { $gte: startDate },
    })
    .sort({ startDate: 1 })
    .toArray()
    .catch(() => []);

  for (const doc of docs) {
    const info = {
      id: doc._id ? doc._id.toString() : "",
      title: doc.title || "প্রতিষ্ঠানিক ছুটি",
      reason: doc.reason || "",
      type: doc.type || "holiday",
      startDate: doc.startDate,
      endDate: doc.endDate,
    };
    const dates = Array.isArray(doc.dates) ? doc.dates : [];
    for (const d of dates) {
      if (d >= startDate && d <= endDate) {
        dateMap.set(d, info);
      }
    }
  }

  return dateMap;
}

/**
 * Fetches a Map<YYYY-MM-DD, OffDayInfo> for a given YYYY-MM month.
 */
async function getOffDaysMapForMonth(offDaysCollection, monthStr) {
  if (!monthStr || !/^\d{4}-\d{2}$/.test(monthStr)) return new Map();
  const [y, m] = monthStr.split("-").map(Number);
  const days = getDaysInMonth(y, m);
  const startDate = `${monthStr}-01`;
  const endDate = `${monthStr}-${String(days).padStart(2, "0")}`;
  return getOffDaysMapForRange(offDaysCollection, startDate, endDate);
}

/**
 * Fetches a Map<YYYY-MM-DD, OffDayInfo> for a given YYYY year.
 */
async function getOffDaysMapForYear(offDaysCollection, year) {
  const y = String(year || "").trim();
  if (!/^\d{4}$/.test(y)) return new Map();
  return getOffDaysMapForRange(offDaysCollection, `${y}-01-01`, `${y}-12-31`);
}

module.exports = {
  getOffDayForDate,
  getOffDaysMapForRange,
  getOffDaysMapForMonth,
  getOffDaysMapForYear,
};
