const express = require("express");
const institutionConfig = require("../config/institutionConfig");

const EN_TO_BN = {
  0: "০",
  1: "১",
  2: "২",
  3: "৩",
  4: "৪",
  5: "৫",
  6: "৬",
  7: "৭",
  8: "৮",
  9: "৯",
};

const BENGALI_MONTHS = {
  "01": "জানুয়ারি",
  "02": "ফেব্রুয়ারি",
  "03": "মার্চ",
  "04": "এপ্রিল",
  "05": "মে",
  "06": "জুন",
  "07": "জুলাই",
  "08": "আগস্ট",
  "09": "সেপ্টেম্বর",
  "10": "অক্টোবর",
  "11": "নভেম্বর",
  "12": "ডিসেম্বর",
};

function toBengaliDigits(val) {
  if (val === null || val === undefined) return "";
  return String(val).replace(/[0-9]/g, (d) => EN_TO_BN[d] ?? d);
}

function adminDashboardRoutes(collections, authHelpers, database) {
  const router = express.Router();

  /**
   * GET /api/admin/dashboard-summary
   * Migrated from Next.js API route into Express with native MongoDB aggregations.
   */
  router.get("/api/admin/dashboard-summary", async (req, res) => {
    try {
      const db = database;
      const now = new Date();
      const todayStr = new Intl.DateTimeFormat("en-CA", {
        timeZone: institutionConfig.campus.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(now);

      const currentMonthKey = todayStr.slice(0, 7);
      const [yearPart, monthPart] = currentMonthKey.split("-");
      const currentMonthLabel = `${BENGALI_MONTHS[monthPart] || monthPart} ${toBengaliDigits(yearPart)}`;

      const strictClassOrder = institutionConfig.academics.strictClassOrder;

      const [
        activeApprovedCount,
        pendingStudentsCount,
        pendingAdmissionsCount,
        classDistributionAgg,
        teachersCount,
        staffCount,
        teacherAttToday,
        staffAttToday,
        recentAttendanceList,
        todayIncomesAgg,
        todayExpensesAgg,
        monthIncomesAgg,
        monthExpensesAgg,
        last6MonthsIncome,
        last6MonthsExpense,
        recentIncomes,
        recentExpenses,
        examsList,
        totalMarksCount,
        noticesList,
      ] = await Promise.all([
        // 1. Students
        db
          .collection("students")
          .countDocuments({ status: "Approved", activity: "active" }),
        db
          .collection("students")
          .countDocuments({ status: { $regex: /pending|unapproved/i } }),
        db
          .collection("admissions")
          .countDocuments({ status: { $regex: /pending/i } }),
        // Native MongoDB aggregation for class distribution
        db
          .collection("students")
          .aggregate([
            { $match: { status: "Approved", activity: "active" } },
            {
              $project: {
                resolvedClass: {
                  $trim: {
                    input: {
                      $cond: [
                        { $eq: ["$divisionPreHifz.active", true] },
                        { $ifNull: ["$divisionPreHifz.class", "কায়দা/আমপারা"] },
                        {
                          $cond: [
                            { $eq: ["$divisionHifz.active", true] },
                            { $ifNull: ["$divisionHifz.class", "হিফজ"] },
                            {
                              $cond: [
                                { $eq: ["$divisionAcademy.active", true] },
                                { $ifNull: ["$divisionAcademy.class", "একাডেমিক"] },
                                {
                                  $ifNull: [
                                    "$officeUse.recommendedClass",
                                    { $ifNull: ["$className", "অন্যান্য"] },
                                  ],
                                },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                  },
                },
              },
            },
            {
              $group: {
                _id: "$resolvedClass",
                count: { $sum: 1 },
              },
            },
          ])
          .toArray(),

        // 2. Teachers & Staff
        db.collection("teachers").countDocuments({}),
        db.collection("staff").countDocuments({}),
        db.collection("teacherattendance").find({ date: todayStr }).toArray(),
        db.collection("staffattendance").find({ date: todayStr }).toArray(),
        db
          .collection("teacherattendance")
          .find({})
          .sort({ date: -1, _id: -1 })
          .limit(15)
          .toArray(),

        // 3. Finance (Today)
        db
          .collection("finance_incomes")
          .aggregate([
            { $match: { date: todayStr } },
            { $group: { _id: null, total: { $sum: "$totalIncome" } } },
          ])
          .toArray(),
        db
          .collection("finance_expenses")
          .aggregate([
            { $match: { date: todayStr } },
            { $group: { _id: null, total: { $sum: "$totalExpense" } } },
          ])
          .toArray(),

        // Finance (Current Month)
        db
          .collection("finance_incomes")
          .aggregate([
            {
              $match: {
                $or: [
                  { month: currentMonthKey },
                  { date: { $regex: `^${currentMonthKey}` } },
                ],
              },
            },
            { $group: { _id: null, total: { $sum: "$totalIncome" } } },
          ])
          .toArray(),
        db
          .collection("finance_expenses")
          .aggregate([
            {
              $match: {
                $or: [
                  { month: currentMonthKey },
                  { date: { $regex: `^${currentMonthKey}` } },
                ],
              },
            },
            { $group: { _id: null, total: { $sum: "$totalExpense" } } },
          ])
          .toArray(),

        // Finance (Last 6 Months)
        db
          .collection("finance_incomes")
          .aggregate([
            { $group: { _id: "$month", total: { $sum: "$totalIncome" } } },
            { $sort: { _id: -1 } },
            { $limit: 6 },
          ])
          .toArray(),
        db
          .collection("finance_expenses")
          .aggregate([
            { $group: { _id: "$month", total: { $sum: "$totalExpense" } } },
            { $sort: { _id: -1 } },
            { $limit: 6 },
          ])
          .toArray(),

        // Recent Vouchers
        db
          .collection("finance_incomes")
          .find({})
          .sort({ date: -1, _id: -1 })
          .limit(5)
          .toArray(),
        db
          .collection("finance_expenses")
          .find({})
          .sort({ date: -1, _id: -1 })
          .limit(5)
          .toArray(),

        // 4. Academics & Notices
        db.collection("exams").find({}).limit(5).toArray(),
        db.collection("marks").countDocuments({}),
        db
          .collection("notices")
          .find({})
          .sort({ date: -1, _id: -1 })
          .limit(5)
          .toArray()
          .catch(() => []),
      ]);

      // Class distribution ordered canonically
      const classCountMap = {};
      classDistributionAgg.forEach((row) => {
        const key = String(row._id || "অন্যান্য").trim() || "অন্যান্য";
        classCountMap[key] = (classCountMap[key] || 0) + row.count;
      });

      const classDistribution = [];
      const processedClasses = new Set();

      strictClassOrder.forEach((cls) => {
        if (classCountMap[cls]) {
          classDistribution.push({
            className: cls,
            count: classCountMap[cls],
            percentage:
              activeApprovedCount > 0
                ? Math.round((classCountMap[cls] / activeApprovedCount) * 100)
                : 0,
          });
          processedClasses.add(cls);
        }
      });

      Object.keys(classCountMap).forEach((cls) => {
        if (!processedClasses.has(cls)) {
          classDistribution.push({
            className: cls,
            count: classCountMap[cls],
            percentage:
              activeApprovedCount > 0
                ? Math.round((classCountMap[cls] / activeApprovedCount) * 100)
                : 0,
          });
        }
      });

      // Attendance metrics
      const totalStaffFaculty = teachersCount + staffCount;
      const todayPresentCount = teacherAttToday.length + staffAttToday.length;
      let todayLateCount = 0;
      teacherAttToday.forEach((t) => {
        if (t.checkInStatus === "Late") todayLateCount++;
      });
      staffAttToday.forEach((s) => {
        if (s.checkInStatus === "Late") todayLateCount++;
      });

      const todayAbsentCount = Math.max(0, totalStaffFaculty - todayPresentCount);
      const attendancePercentage =
        totalStaffFaculty > 0
          ? Math.round((todayPresentCount / totalStaffFaculty) * 100)
          : 0;

      // Finance calculations
      const todayIncome = todayIncomesAgg[0]?.total || 0;
      const todayExpense = todayExpensesAgg[0]?.total || 0;
      const todayNet = todayIncome - todayExpense;

      const monthIncome = monthIncomesAgg[0]?.total || 0;
      const monthExpense = monthExpensesAgg[0]?.total || 0;
      const monthNet = monthIncome - monthExpense;

      const monthsSet = new Set();
      last6MonthsIncome.forEach((item) => item._id && monthsSet.add(item._id));
      last6MonthsExpense.forEach((item) => item._id && monthsSet.add(item._id));

      const sortedMonths = Array.from(monthsSet).sort().slice(-6);
      const monthlyComparison = sortedMonths.map((m) => {
        const incObj = last6MonthsIncome.find((i) => i._id === m);
        const expObj = last6MonthsExpense.find((e) => e._id === m);
        const inc = incObj?.total || 0;
        const exp = expObj?.total || 0;
        const [y, mm] = String(m).split("-");
        const label = `${BENGALI_MONTHS[mm] || mm} ${toBengaliDigits((y || "").slice(2))}`;

        return {
          monthKey: m,
          monthLabel: label,
          income: inc,
          expense: exp,
          net: inc - exp,
        };
      });

      // Merged recent transactions
      const mergedTransactions = [
        ...recentIncomes.map((inc) => ({
          id: inc.receiptNo || String(inc._id),
          type: "income",
          title: inc.payerName || inc.studentName || "সাধারণ আয়",
          category: inc.fundNameBn || inc.fundName || "জেনারেল ফান্ড",
          amount: inc.totalIncome || 0,
          date: inc.date || todayStr,
          createdAt: inc.createdAt || inc.date,
          description: inc.description || "",
        })),
        ...recentExpenses.map((exp) => ({
          id: exp.voucherNo || String(exp._id),
          type: "expense",
          title: exp.receiverName || "প্রতিষ্ঠান ব্যয়",
          category: exp.fundNameBn || exp.fundName || "জেনারেল ফান্ড",
          amount: exp.totalExpense || 0,
          date: exp.date || todayStr,
          createdAt: exp.createdAt || exp.date,
          description: exp.description || "",
        })),
      ]
        .sort(
          (a, b) =>
            new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date)
        )
        .slice(0, 7);

      res.status(200).json({
        success: true,
        data: {
          meta: {
            todayStr,
            currentMonthKey,
            currentMonthLabel,
            academicYear: institutionConfig.academics.currentSessionBn,
          },
          students: {
            totalActiveApproved: activeApprovedCount,
            pendingTotal: pendingStudentsCount + pendingAdmissionsCount,
            pendingStudents: pendingStudentsCount,
            pendingAdmissions: pendingAdmissionsCount,
            classDistribution,
          },
          staffFaculty: {
            totalTeachers: teachersCount,
            totalStaff: staffCount,
            total: totalStaffFaculty,
            attendance: {
              date: todayStr,
              present: todayPresentCount,
              late: todayLateCount,
              absent: todayAbsentCount,
              ratio: `${todayPresentCount}/${totalStaffFaculty}`,
              percentage: attendancePercentage,
            },
            todayRecords:
              teacherAttToday.length > 0
                ? teacherAttToday.slice(0, 15)
                : recentAttendanceList.slice(0, 15),
            isUsingRecentAttendanceFallback:
              teacherAttToday.length === 0 && recentAttendanceList.length > 0,
          },
          finance: {
            today: {
              income: todayIncome,
              expense: todayExpense,
              net: todayNet,
            },
            month: {
              monthLabel: currentMonthLabel,
              income: monthIncome,
              expense: monthExpense,
              net: monthNet,
            },
            monthlyComparison,
            recentTransactions: mergedTransactions,
            duesTotal: 0,
          },
          academics: {
            activeExam:
              examsList[0]?.name || institutionConfig.academics.defaultExamNameBn,
            examsCount: examsList.length,
            totalMarksPublished: totalMarksCount,
            upcomingRoutineStatus: "রুটিন ও আসন বিন্যাস সক্রিয়",
          },
          notices: noticesList,
        },
      });
    } catch (error) {
      console.error("Express Admin Dashboard Summary Error:", error);
      res.status(500).json({
        success: false,
        message: "ড্যাশবোর্ড সামারি প্রস্তুত করতে সার্ভারে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  return router;
}

module.exports = adminDashboardRoutes;
