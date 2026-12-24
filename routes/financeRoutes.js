const express = require("express");
const { ObjectId } = require("mongodb");
const {
  requireAdmin,
  requireRolesOrPermissions,
} = require("../middleware/authMiddleware");
const institutionConfig = require("../config/institutionConfig");
const {
  getDaysInMonth,
  getDhakaTime,
  getTeacherCategory,
  isWeeklyOffDay,
  getActiveShiftIdsForDate,
  RESIDENTIAL_ATTENDANCE_RULES,
  HIFZ_ATTENDANCE_RULES,
} = require("../utils/attendanceConfig");
const { getOffDaysMapForMonth } = require("../utils/offDayHelpers");
const {
  hasCheckedInOnRecord,
  isLeaveRecord,
  formatDhakaTimeCompact,
} = require("../utils/teacherAttendanceService");
const {
  resolveBaseSalary,
  computeAttendanceSalaryBreakdown,
  evaluateStaffMonthAttendance,
} = require("../utils/salaryDeductionHelper");

function financeRoutes(collections, authHelpers = {}, database = null) {
  const router = express.Router();
  const { getAuthUser, isAdminUser } = authHelpers;
  const resolveAuthUser = getAuthUser || (async () => null);
  const adminOnly = requireAdmin(resolveAuthUser);
  const pendingVouchersGuard = requireRolesOrPermissions(resolveAuthUser, {
    roles: [],
    permissions: ["finance_pending_vouchers"],
  });
  const salaryDeductionGuard = requireRolesOrPermissions(resolveAuthUser, {
    roles: [],
    permissions: ["finance_salary_deduction"],
  });
  const hasPendingVouchersAccess = (user) => {
    if (!user) return false;
    if (isAdminUser && isAdminUser(user)) return true;
    const perms = Array.isArray(user.permissions)
      ? user.permissions.map((p) => String(p).toLowerCase())
      : [];
    return perms.includes("finance_pending_vouchers");
  };

  const {
    countersCollection,
    fundsCollection,
    financeIncomesCollection,
    financeExpensesCollection,
    financeAdvancesCollection,
    financeCategoriesCollection,
    financeDueVouchersCollection: injectedDueVouchersCollection,
    studentsCollection,
    teachersCollection,
    staffCollection: injectedStaffCollection,
    staffAttendanceCollection: injectedStaffAttendanceCollection,
    usersCollection,
    teacherAttendanceCollection,
    teacherLeavesCollection,
    offDaysCollection,
  } = collections;

  const staffCollection =
    injectedStaffCollection ||
    (database ? database.collection("staff") : null);
  const staffAttendanceCollection =
    injectedStaffAttendanceCollection ||
    (database ? database.collection("staffattendance") : null);

  const financeDueVouchersCollection =
    injectedDueVouchersCollection ||
    (database ? database.collection("finance_due_vouchers") : null);

  // প্রাথমিক ফান্ড ও প্রারম্ভিক ব্যালেন্স কনফিগারেশন (institutionConfig.finance থেকে লোড)
  const orgNameEn = institutionConfig.name.en;
  const FINANCE_OPENING_DATE = institutionConfig.finance.openingDate;
  const FINANCE_OPENING_MONTH = institutionConfig.finance.openingMonth;
  const DEFAULT_ACCOUNT_NUMBER = institutionConfig.finance.defaultAccountNumber;
  const INITIAL_FUNDS = (institutionConfig.finance.funds || []).map((f) => ({
    fundKey: f.fundKey,
    name: f.nameSuffix ? `${orgNameEn}${f.nameSuffix}` : orgNameEn,
    nameBn: f.nameBn,
    accountNumber: f.accountNumber,
    openingBalance: f.openingBalance,
    openingDate: FINANCE_OPENING_DATE,
    openingMonth: FINANCE_OPENING_MONTH,
    isActive: f.isActive !== false,
    isDefault: Boolean(f.isDefault),
    headKeywords: Array.isArray(f.headKeywords) ? f.headKeywords : [],
  }));

  // ২ দশমিক স্থান পর্যন্ত নির্ভুলভাবে রাউন্ডিং হেল্পার (IEEE-754 ফ্লোটিং পয়েন্ট ত্রুটি রোধে)
  const round2 = (val) =>
    Math.round(((Number(val) || 0) + Number.EPSILON) * 100) / 100;

  // Soft Terminology Enforcement: never expose/store "জরিমানা", always normalize to "বিলম্ব ফি"
  const sanitizeFeeHead = (head = "") => {
    const clean = String(head || "").trim();
    if (!clean) return clean;
    return clean.replace(/জরিমানা/g, "বিলম্ব ফি");
  };

  // Convert Bengali digits (০-৯) to English digits (0-9)
  const bnToEnDigits = (val = "") =>
    String(val).replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));

  // Convert English digits (0-9) to Bengali digits (০-৯)
  const enToBnDigits = (val = "") =>
    String(val).replace(/[0-9]/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)] ?? d);

  const BN_MONTH_NAMES = {
    "01": "জানুয়ারি",
    "02": "ফেব্রুয়ারি",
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

  const formatMonthBn = (ym = "") => {
    const match = String(ym).match(/^(\d{4})-(\d{2})$/);
    if (!match) return String(ym || "");
    const [, yr, mo] = match;
    return `${BN_MONTH_NAMES[mo] || mo} ${enToBnDigits(yr)}`;
  };

  // Current Dhaka date string (YYYY-MM-DD)
  const getTodayDhakaDateStr = () => {
    const now = new Date();
    const dhakaMs = now.getTime() + 6 * 60 * 60 * 1000;
    return new Date(dhakaMs).toISOString().slice(0, 10);
  };

  /**
   * Automated Late Fee (বিলম্ব ফি) Calculation Rule:
   * - 0 months due: 0 BDT
   * - 1 month due: day <= 15 => 0 BDT; day >= 16 => 150 BDT
   * - 2+ months due: 200 BDT
   */
  const calculateLateFee = (dueMonthsCount, referenceDateStr) => {
    const months = Math.max(0, parseInt(dueMonthsCount, 10) || 0);
    if (months <= 0) return 0;
    if (months >= 2) return 200;

    const cleanDate =
      typeof referenceDateStr === "string" && /^\d{4}-\d{2}-\d{2}/.test(referenceDateStr)
        ? referenceDateStr
        : getTodayDhakaDateStr();
    const dayOfMonth = parseInt(cleanDate.slice(8, 10), 10) || 1;
    return dayOfMonth <= 15 ? 0 : 150;
  };

  /**
   * Default Institutional Fee Chart (Mirrors siteConfig.js prospectus.feeStructure).
   * Used ONLY as fallback when no custom override exists in `finance_categories`.
   */
  const DEFAULT_FEE_CHART = {
    boardingMonthly: 4000, // আবাসিক খাবার বাবদ
    sessionFee: 5600, // সেশন (নতুন) ডিফল্ট
    softwareFee: 30, // সফটওয়্যার চার্জ (মাসিক)
    examFee: 500, // পরীক্ষার ফি ডিফল্ট (Category Management থেকে কাস্টমাইজযোগ্য)
  };

  const getDefaultMonthlyTuitionByClass = (className = "") => {
    const c = String(className || "").trim().toLowerCase();
    if (!c) return 1200;
    if (/প্লে|play|নার্সারি|নার্সারী|nursery|কেজি|kg/.test(c)) return 800;
    if (/প্রথম|১ম|ওয়ান|ওয়ান|one|দ্বিতীয়|দ্বিতীয়|দ্বীতিয়|২য়|২য়|টু|two/.test(c)) return 1100;
    if (/তৃতীয়|তৃতীয়|৩য়|৩য়|থ্রি|three|চতুর্থ|৪র্থ|ফোর|four/.test(c)) return 1200;
    if (/পঞ্চম|৫ম|ফাইভ|five/.test(c)) return 1300;
    if (/ষষ্ঠ|৬ষ্ঠ|সিক্স|six|সপ্তম|৭ম|সেভেন|seven/.test(c)) return 1400;
    if (/অষ্টম|৮ম|এইট|eight|নবম|৯ম|নাইন|nine|দশম|১০ম|ten|বিশেষ|প্রি-হিফজ|কায়দা|কায়দা|আমপারা|নাজেরা|নাযেরা|হিফজ|সবক|শুনানি/.test(c)) {
      return 1500;
    }
    return 1200;
  };

  const extractStudentProfile = (student) => {
    let className = "N/A";
    let division = "";
    let residentialType = "অনাবাসিক";

    if (student.divisionAcademy?.active) {
      className = student.divisionAcademy.class || "N/A";
      division = student.divisionAcademy.academyType
        ? `একাডেমিক (${student.divisionAcademy.academyType})`
        : "একাডেমিক";
      residentialType = student.divisionAcademy.type || "অনাবাসিক";
    } else if (student.divisionPreHifz?.active) {
      className = student.divisionPreHifz.class || "প্রি-হিফজ";
      division = "প্রি-হিফজ";
      residentialType = student.divisionPreHifz.type || "অনাবাসিক";
    } else if (student.divisionHifz?.active) {
      className = student.divisionHifz.class || "হিফজ";
      division = "হিফজ";
      residentialType = student.divisionHifz.type || "আবাসিক";
    } else {
      className = student.officeUse?.recommendedClass || student.previousClass || "N/A";
      division = "সাধারণ";
    }

    const resTypeLower = String(residentialType || "").toLowerCase();
    const isResidential =
      (resTypeLower.includes("আবাসিক") || resTypeLower.includes("residential")) &&
      !resTypeLower.includes("অনাবাসিক") &&
      !resTypeLower.includes("non-residential") &&
      !resTypeLower.includes("ডে-কেয়ার") &&
      !resTypeLower.includes("ডে-কেয়ার");

    return {
      _id: student._id,
      studentId: String(student.studentId || ""),
      name: student.studentNameBangla || student.studentNameEnglish || "N/A",
      nameEn: student.studentNameEnglish || "",
      className,
      roll: student.roll || "",
      division,
      residentialType: isResidential ? "আবাসিক" : residentialType || "অনাবাসিক",
      isResidential,
      sessionYear: student.sessionYear || "",
      fatherName: student.fatherNameBangla || student.fatherNameEnglish || "",
      fatherMobile: student.fatherMobile || student.guardianMobile || "",
      createdAt: student.createdAt || null,
    };
  };

  /**
   * Strict Two-Source Fee Resolution (NEVER reads student.officeUse.monthlyFee / feeCategory):
   * 1. Primary: `finance_categories` overrides (Category Management)
   * 2. Fallback: Class-wise & Residential chart matching `siteConfig.js`
   */
  const resolveFeeRatesForStudent = (profile, dbCategories = []) => {
    const categories = Array.isArray(dbCategories) ? dbCategories : [];
    const normalizedClass = String(profile.className || "").trim().toLowerCase();

    const findCategoryFee = (matchFn) => {
      const found = categories.find(
        (c) => c && Number(c.presetFee) > 0 && matchFn(String(c.name || "").toLowerCase()),
      );
      return found ? round2(found.presetFee) : null;
    };

    // 1. Monthly Tuition: Class-specific category -> Generic category -> siteConfig class chart
    const classSpecificTuition = normalizedClass
      ? findCategoryFee(
          (n) =>
            (n.includes("টিউশন") || n.includes("বেতন")) &&
            n.includes(normalizedClass),
        )
      : null;
    const genericTuition = findCategoryFee(
      (n) =>
        (n === "মাসিক টিউশন" || n === "মাসিক বেতন" || n.includes("মাসিক টিউশন")) &&
        !n.includes("("),
    );
    const monthlyTuition =
      classSpecificTuition ??
      genericTuition ??
      getDefaultMonthlyTuitionByClass(profile.className);

    // 2. Residential / Boarding Fee: only if student is আবাসিক
    const boardingOverride = findCategoryFee(
      (n) => n.includes("বোর্ডিং") || n.includes("আবাসিক"),
    );
    const monthlyBoarding = profile.isResidential
      ? (boardingOverride ?? DEFAULT_FEE_CHART.boardingMonthly)
      : 0;

    // 3. Session Fee (once per active session year)
    const sessionOverride = findCategoryFee(
      (n) => n.includes("সেশন ভর্তি ফি") || n.includes("সেশন ফি") || n === "সেশন",
    );
    const sessionFee = sessionOverride ?? DEFAULT_FEE_CHART.sessionFee;

    // 4. Selectable On-Demand Fees (Exam Fee & Software Fee)
    const examFeeOverride = findCategoryFee(
      (n) => n.includes("পরীক্ষা ফি") || n.includes("পরীক্ষার ফি"),
    );
    const softwareFeeOverride = findCategoryFee(
      (n) => n.includes("সফটওয়্যার") || n.includes("সফটওয়্যার"),
    );

    return {
      monthlyTuition: round2(monthlyTuition),
      monthlyBoarding: round2(monthlyBoarding),
      expectedMonthlyTotal: round2(monthlyTuition + monthlyBoarding),
      sessionFee: round2(sessionFee),
      examFee: round2(examFeeOverride ?? DEFAULT_FEE_CHART.examFee),
      softwareFee: round2(softwareFeeOverride ?? DEFAULT_FEE_CHART.softwareFee),
      source: {
        tuition:
          classSpecificTuition !== null || genericTuition !== null
            ? "category-management"
            : "siteConfig-default",
        boarding:
          profile.isResidential && boardingOverride !== null
            ? "category-management"
            : "siteConfig-default",
        session:
          sessionOverride !== null ? "category-management" : "siteConfig-default",
      },
    };
  };

  const generateBillingMonths = (sessionYearRaw, createdAt, referenceDateStr) => {
    const cleanRef =
      typeof referenceDateStr === "string" && /^\d{4}-\d{2}-\d{2}/.test(referenceDateStr)
        ? referenceDateStr
        : getTodayDhakaDateStr();
    const refYear = parseInt(cleanRef.slice(0, 4), 10);
    const refMonth = parseInt(cleanRef.slice(5, 7), 10);

    const parsedSessionYear = parseInt(
      bnToEnDigits(sessionYearRaw || "").match(/\d{4}/)?.[0] || "",
      10,
    );
    const activeYear = parsedSessionYear || refYear;

    let startMonth = 1;
    if (createdAt) {
      const createdDate = new Date(createdAt);
      if (!Number.isNaN(createdDate.getTime()) && createdDate.getFullYear() === activeYear) {
        startMonth = Math.max(1, Math.min(12, createdDate.getMonth() + 1));
      }
    }

    let endMonth = 12;
    if (activeYear === refYear) {
      endMonth = refMonth;
    } else if (activeYear > refYear) {
      endMonth = 0; // Future session hasn't started billing yet
    }

    const months = [];
    for (let m = startMonth; m <= endMonth; m++) {
      months.push(`${activeYear}-${String(m).padStart(2, "0")}`);
    }
    return { activeYear: String(activeYear), months };
  };

  const buildStudentLedger = (
    student,
    incomes = [],
    dbCategories = [],
    referenceDateStr,
    dueVouchers = [],
  ) => {
    const cleanDate =
      typeof referenceDateStr === "string" && /^\d{4}-\d{2}-\d{2}/.test(referenceDateStr)
        ? referenceDateStr
        : getTodayDhakaDateStr();
    const profile = extractStudentProfile(student);
    const rates = resolveFeeRatesForStudent(profile, dbCategories);
    const { activeYear, months: billingMonths } = generateBillingMonths(
      profile.sessionYear,
      profile.createdAt,
      cleanDate,
    );

    const validIncomes = (Array.isArray(incomes) ? incomes : []).filter(
      (tx) => tx && tx.status !== "rejected",
    );

    const validDueVouchers = (Array.isArray(dueVouchers) ? dueVouchers : [])
      .filter((dv) => dv && (dv.status === "unpaid" || dv.status === "collected"))
      .slice()
      .sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));

    // Apply persisted per-month & session fee overrides chronologically (oldest -> newest)
    const effectiveMonthExpectedMap = {};
    let effectiveSessionExpected = null;
    for (const dv of validDueVouchers) {
      if (dv.monthOverrides && typeof dv.monthOverrides === "object") {
        for (const [ym, overrideObj] of Object.entries(dv.monthOverrides)) {
          if (!/^\d{4}-\d{2}$/.test(ym) || !overrideObj) continue;
          const eff = round2(parseFloat(overrideObj.effectiveExpected));
          if (!Number.isNaN(eff) && eff >= 0) {
            effectiveMonthExpectedMap[ym] = eff;
          }
        }
      }
      if (dv.sessionFeeOverride && typeof dv.sessionFeeOverride === "object") {
        const overrideYear = String(dv.sessionFeeOverride.sessionYear || "").trim();
        if (!overrideYear || overrideYear === activeYear) {
          const effSession = round2(parseFloat(dv.sessionFeeOverride.effectiveExpected));
          if (!Number.isNaN(effSession) && effSession >= 0) {
            effectiveSessionExpected = effSession;
          }
        }
      }
    }

    const activeDueVoucher =
      validDueVouchers
        .filter((dv) => dv.status === "unpaid")
        .sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0))[0] ||
      null;

    const monthlyPaidMap = {};
    let sessionFeePaid = 0;
    let totalPaid = 0;

    const isMonthlyHead = (h) =>
      /টিউশন|বেতন|মাসিক|বোর্ডিং|আবাসিক|ডে-কেয়ার|ডে-কেয়ার|tuition|monthly|boarding/i.test(
        String(h || ""),
      );
    const isSessionHead = (h) => /সেশন|session/i.test(String(h || ""));

    for (const tx of validIncomes) {
      const txTotal = round2(parseFloat(tx.totalIncome) || 0);
      totalPaid = round2(totalPaid + txTotal);

      const txMonth = String(tx.month || (tx.date ? String(tx.date).slice(0, 7) : "")).trim();
      const txYear = txMonth.slice(0, 4);
      const items = Array.isArray(tx.items) ? tx.items : [];

      let txMonthlySum = 0;
      for (const item of items) {
        const amt = round2(parseFloat(item?.amount) || 0);
        const head = sanitizeFeeHead(item?.head || "");
        if (isSessionHead(head) && (!txYear || txYear === activeYear)) {
          sessionFeePaid = round2(sessionFeePaid + amt);
        } else if (isMonthlyHead(head)) {
          txMonthlySum = round2(txMonthlySum + amt);
        }
      }

      if (txMonthlySum > 0) {
        const coveredMonths =
          Array.isArray(tx.paidMonths) && tx.paidMonths.length > 0
            ? tx.paidMonths.filter((m) => /^\d{4}-\d{2}$/.test(String(m)))
            : /^\d{4}-\d{2}$/.test(txMonth)
              ? [txMonth]
              : [];

        if (coveredMonths.length === 1) {
          const mKey = coveredMonths[0];
          monthlyPaidMap[mKey] = round2((monthlyPaidMap[mKey] || 0) + txMonthlySum);
        } else if (coveredMonths.length > 1) {
          // Distribute multi-month payment sequentially across covered months
          let remaining = txMonthlySum;
          for (let i = 0; i < coveredMonths.length; i++) {
            const mKey = coveredMonths[i];
            const monthCap =
              effectiveMonthExpectedMap[mKey] !== undefined
                ? effectiveMonthExpectedMap[mKey]
                : rates.expectedMonthlyTotal;
            const share =
              i === coveredMonths.length - 1
                ? remaining
                : Math.min(remaining, monthCap);
            monthlyPaidMap[mKey] = round2((monthlyPaidMap[mKey] || 0) + share);
            remaining = round2(Math.max(0, remaining - share));
          }
        }
      }
    }

    const unpaidMonths = [];
    let totalExpectedMonthly = 0;
    let monthlyDueTotal = 0;

    for (const ym of billingMonths) {
      const defaultExpected = rates.expectedMonthlyTotal;
      const expected =
        effectiveMonthExpectedMap[ym] !== undefined
          ? effectiveMonthExpectedMap[ym]
          : defaultExpected;
      const paid = round2(monthlyPaidMap[ym] || 0);
      const due = round2(Math.max(0, expected - paid));
      totalExpectedMonthly = round2(totalExpectedMonthly + expected);
      if (due > 0) {
        monthlyDueTotal = round2(monthlyDueTotal + due);
        unpaidMonths.push({
          month: ym,
          labelBn: formatMonthBn(ym),
          tuitionFee: rates.monthlyTuition,
          boardingFee: rates.monthlyBoarding,
          defaultExpectedAmount: defaultExpected,
          expectedAmount: expected,
          paidAmount: paid,
          dueAmount: due,
          defaultDueAmount: round2(Math.max(0, defaultExpected - paid)),
          isOverridden:
            effectiveMonthExpectedMap[ym] !== undefined &&
            expected !== defaultExpected,
        });
      }
    }

    const resolvedSessionExpected =
      effectiveSessionExpected !== null ? effectiveSessionExpected : rates.sessionFee;
    const sessionFeeDue = round2(Math.max(0, resolvedSessionExpected - sessionFeePaid));
    const defaultSessionFeeDue = round2(Math.max(0, rates.sessionFee - sessionFeePaid));
    const totalExpected = round2(totalExpectedMonthly + resolvedSessionExpected);
    const extraDueTotal = activeDueVoucher
      ? round2(
          (Array.isArray(activeDueVoucher.items) ? activeDueVoucher.items : [])
            .filter((it) => it.category === "optional" || it.category === "custom")
            .reduce((sum, it) => sum + Math.max(0, parseFloat(it.amount) || 0), 0),
        )
      : 0;
    const currentDue = round2(monthlyDueTotal + sessionFeeDue + extraDueTotal);
    const dueMonthsCount = unpaidMonths.length;
    const autoLateFee = calculateLateFee(dueMonthsCount, cleanDate);
    const lateFee =
      activeDueVoucher && activeDueVoucher.lateFee !== undefined
        ? round2(Math.max(0, parseFloat(activeDueVoucher.lateFee) || 0))
        : autoLateFee;
    const grossAmount = round2(currentDue + lateFee);
    const discountAmount = activeDueVoucher
      ? round2(
          Math.min(
            grossAmount,
            Math.max(0, parseFloat(activeDueVoucher.discountAmount) || 0),
          ),
        )
      : 0;
    const netPayable = round2(Math.max(0, grossAmount - discountAmount));

    const recentPayments = validIncomes
      .slice()
      .sort((a, b) => {
        const da = String(a.date || "");
        const db = String(b.date || "");
        if (db !== da) return db.localeCompare(da);
        return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
      })
      .slice(0, 12)
      .map((tx) => ({
        _id: tx._id,
        receiptNo: tx.receiptNo || "N/A",
        date: tx.date || "",
        month: tx.month || "",
        monthLabelBn: formatMonthBn(tx.month || ""),
        paidMonths: Array.isArray(tx.paidMonths) ? tx.paidMonths : [],
        items: (Array.isArray(tx.items) ? tx.items : []).map((it) => ({
          head: sanitizeFeeHead(it.head || ""),
          amount: round2(parseFloat(it.amount) || 0),
        })),
        purpose: (Array.isArray(tx.items) ? tx.items : [])
          .map((it) => sanitizeFeeHead(it.head || ""))
          .filter(Boolean)
          .join(", "),
        totalIncome: round2(parseFloat(tx.totalIncome) || 0),
        discount: round2(parseFloat(tx.discount) || 0),
        lateFee: round2(parseFloat(tx.lateFee) || 0),
        paymentMethod: tx.paymentMethod || "Cash",
        status: tx.status || "approved",
      }));

    return {
      student: profile,
      referenceDate: cleanDate,
      activeSessionYear: activeYear,
      rates,
      activeDueVoucher,
      summary: {
        totalExpected,
        totalPaid,
        monthlyDueTotal,
        sessionFeeExpected: resolvedSessionExpected,
        defaultSessionFeeExpected: rates.sessionFee,
        sessionFeePaid,
        sessionFeeDue,
        defaultSessionFeeDue,
        extraDueTotal,
        currentDue,
        dueMonthsCount,
        lateFee,
        autoLateFee,
        grossAmount,
        discountAmount,
        netPayable,
      },
      unpaidMonths,
      selectableFees: [
        {
          key: "examFee",
          head: "পরীক্ষা ফি",
          label: "পরীক্ষার ফি",
          amount: rates.examFee,
        },
        {
          key: "softwareFee",
          head: "সফটওয়্যার চার্জ",
          label: "সফটওয়্যার ফি",
          amount: rates.softwareFee,
        },
      ],
      recentPayments,
    };
  };

  // খাত বা অ্যাকাউন্ট নম্বর থেকে ফান্ড অ্যাট্রিবিউশন নির্ধারণ হেল্পার
  const resolveFundAttribution = (explicitAccountNumber, items = []) => {
    const cleanAcc = explicitAccountNumber
      ? String(explicitAccountNumber).trim()
      : "";
    if (cleanAcc) {
      const matched = INITIAL_FUNDS.find((f) => f.accountNumber === cleanAcc);
      if (matched) {
        return {
          accountNumber: matched.accountNumber,
          fundKey: matched.fundKey,
          fundName: matched.name,
          fundNameBn: matched.nameBn,
        };
      }
    }

    // খাতের নাম (head) থেকে স্বয়ংক্রিয় ফান্ড ডিটেকশন (যদি explicitAccountNumber না থাকে)
    if (Array.isArray(items)) {
      for (const item of items) {
        const head = String(item?.head || "");
        const matchedFund = INITIAL_FUNDS.find(
          (f) =>
            !f.isDefault &&
            Array.isArray(f.headKeywords) &&
            f.headKeywords.some((kw) => head.includes(kw)),
        );
        if (matchedFund) {
          return {
            accountNumber: matchedFund.accountNumber,
            fundKey: matchedFund.fundKey,
            fundName: matchedFund.name,
            fundNameBn: matchedFund.nameBn,
          };
        }
      }
    }

    const defaultFund = INITIAL_FUNDS[0];
    return {
      accountNumber: defaultFund.accountNumber,
      fundKey: defaultFund.fundKey,
      fundName: defaultFund.name,
      fundNameBn: defaultFund.nameBn,
    };
  };

  // ফান্ড সিডিং, ইনডেক্সিং এবং পুরাতন লেনদেনের ফান্ড ব্যাকফিল হেল্পার (Idempotent)
  const initializeFinanceFundsAndIndexes = async () => {
    if (!fundsCollection) return [];
    try {
      await Promise.all([
        fundsCollection.createIndex({ accountNumber: 1 }, { unique: true }),
        financeIncomesCollection.createIndex({
          month: 1,
          accountNumber: 1,
          status: 1,
        }),
        financeExpensesCollection.createIndex({
          month: 1,
          accountNumber: 1,
          status: 1,
        }),
        financeExpensesCollection.createIndex({ advanceId: 1 }),
        ...(financeAdvancesCollection
          ? [
              financeAdvancesCollection.createIndex(
                { advanceNo: 1 },
                { unique: true, name: "unique_advance_no" },
              ),
              financeAdvancesCollection.createIndex({
                status: 1,
                accountNumber: 1,
                issueDate: -1,
              }),
              financeAdvancesCollection.createIndex({
                issueMonth: 1,
                accountNumber: 1,
              }),
              financeAdvancesCollection.createIndex({
                settledMonth: 1,
                accountNumber: 1,
              }),
            ]
          : []),
      ]);

      const now = new Date();
      for (const fund of INITIAL_FUNDS) {
        await fundsCollection.updateOne(
          { accountNumber: fund.accountNumber },
          {
            $setOnInsert: {
              ...fund,
              createdAt: now,
            },
          },
          { upsert: true },
        );
      }

      // পুরাতন লেনদেনগুলোতে accountNumber না থাকলে স্বয়ংক্রিয়ভাবে ব্যাকফিল করা
      const [legacyIncomes, legacyExpenses] = await Promise.all([
        financeIncomesCollection
          .find({
            $or: [
              { accountNumber: { $exists: false } },
              { accountNumber: null },
              { accountNumber: "" },
            ],
          })
          .toArray(),
        financeExpensesCollection
          .find({
            $or: [
              { accountNumber: { $exists: false } },
              { accountNumber: null },
              { accountNumber: "" },
            ],
          })
          .toArray(),
      ]);

      for (const inc of legacyIncomes) {
        const resolved = resolveFundAttribution(null, inc.items);
        await financeIncomesCollection.updateOne(
          { _id: inc._id },
          { $set: resolved },
        );
      }

      for (const exp of legacyExpenses) {
        const resolved = resolveFundAttribution(null, exp.items);
        await financeExpensesCollection.updateOne(
          { _id: exp._id },
          { $set: resolved },
        );
      }

      return await fundsCollection
        .find({})
        .sort({ isDefault: -1, accountNumber: 1 })
        .toArray();
    } catch (err) {
      console.error("Finance funds initialization error:", err);
      return [];
    }
  };

  // সার্ভার স্টার্টআপে স্বয়ংক্রিয়ভাবে ফান্ড ও ইনডেক্স নিশ্চিত করা
  initializeFinanceFundsAndIndexes();

  /**
   * ০.১. প্রাথমিক ফান্ড ও প্রারম্ভিক ব্যালেন্স সিড করার API (Idempotent)
   * Endpoint: POST /api/finance/funds/seed
   */
  router.post("/api/finance/funds/seed", async (req, res) => {
    try {
      const funds = await initializeFinanceFundsAndIndexes();
      res.status(200).json({
        success: true,
        message: "প্রাথমিক ফান্ড এবং প্রারম্ভিক ব্যালেন্স সফলভাবে সিঙ্ক করা হয়েছে!",
        data: funds,
      });
    } catch (error) {
      console.error("Error seeding finance funds:", error);
      res.status(500).json({
        success: false,
        message: "ফান্ড সিড করতে সমস্যা হয়েছে।",
      });
    }
  });

  // ডাইনামিক রসিদ ও ভাউচার আইডি জেনারেশন হেল্পার (EXP-MMYY<Serial> ও INC-MMYY<Serial>)
  const getNextFinanceId = async (type = "income", dateStr) => {
    let yy, mm;
    if (typeof dateStr === "string" && dateStr.includes("-")) {
      const parts = dateStr.split("-");
      if (parts.length >= 2) {
        yy = parts[0].trim().slice(-2);
        mm = parts[1].trim().padStart(2, "0");
      }
    }
    if (!yy || !mm) {
      const now = new Date();
      yy = String(now.getFullYear()).slice(-2);
      mm = String(now.getMonth() + 1).padStart(2, "0");
    }

    const isIncome = type === "income";
    // ফরম্যাট: EXP-MMYY<Serial> অথবা INC-MMYY<Serial> (e.g. EXP-10260007)
    const prefix = isIncome ? `INC-${mm}${yy}` : `EXP-${mm}${yy}`;
    const col = isIncome
      ? financeIncomesCollection
      : financeExpensesCollection;
    const idField = isIncome ? "receiptNo" : "voucherNo";

    // পূর্ববর্তী ভাউচার/রসিদ থেকে সিরিয়াল নম্বর এক্সট্র্যাক্ট করার হেল্পার
    const extractSerial = (val) => {
      if (!val || typeof val !== "string") return 0;
      // EXP-MMYY<serial>, EXP-YYMM<serial>, INC-MMYY<serial>, INC-YYMM<serial>
      const m = val.match(/^(?:EXP|INC)-\d{4}(\d+)$/i);
      if (m) {
        const num = parseInt(m[1], 10);
        if (!isNaN(num) && num < 1000000) return num;
      }
      // ট্রেইলিং ডিজিটস (e.g. EXP-0001, VOUCH-0001 ইত্যাদি)
      const m2 = val.match(/(\d+)$/);
      if (m2) {
        const num = parseInt(m2[1], 10);
        if (!isNaN(num) && num < 1000000) return num;
      }
      return 0;
    };

    // ডেটাবেজ থেকে সর্বশেষ পূর্ববর্তী রেকর্ড(সমূহ) নেওয়া
    const recentDocs = await col
      .find({ [idField]: { $exists: true, $nin: [null, ""] } })
      .sort({ _id: -1 })
      .limit(20)
      .toArray();

    let lastSerial = 0;
    if (recentDocs && recentDocs.length > 0) {
      for (const doc of recentDocs) {
        const s = extractSerial(doc[idField]);
        if (s > 0) {
          lastSerial = s;
          break;
        }
      }
    }

    // পূর্ববর্তী ভাউচার নম্বর থেকে ধারাবাহিক পরবর্তী সিরিয়াল (রিসেট না হয়ে সিকোয়েন্স বজায় থাকবে)
    let candidateCounter = lastSerial + 1;
    let candidateId = `${prefix}${String(candidateCounter).padStart(4, "0")}`;

    // ডেটাবেজে ইউনিকনেস নিশ্চিত করতে সংঘর্ষ প্রতিরোধ লুপ
    while (await col.findOne({ [idField]: candidateId })) {
      candidateCounter++;
      candidateId = `${prefix}${String(candidateCounter).padStart(4, "0")}`;
    }

    return candidateId;
  };

  // সরাসরি (অগ্রিম-বহির্ভূত) ব্যয় ফিল্টার — নগদ ব্যালেন্সে ডাবল-কাউন্টিং রোধ করে
  const DIRECT_EXPENSE_MATCH = {
    $or: [
      { advanceId: { $exists: false } },
      { advanceId: null },
      { advanceId: "" },
    ],
  };

  const buildDirectExpenseFilter = (baseFilter = {}) => {
    if (baseFilter.$or) {
      return { $and: [baseFilter, DIRECT_EXPENSE_MATCH] };
    }
    return { ...baseFilter, ...DIRECT_EXPENSE_MATCH };
  };

  // Asia/Dhaka টাইমজোনে issueDate থেকে ৬-অঙ্কের ddmmyy ফরম্যাট (যেমন 2026-12-15 -> 151226)
  const formatDhakaDdMmYy = (dateStr) => {
    const clean =
      typeof dateStr === "string" && /^\d{4}-\d{2}-\d{2}$/.test(dateStr.trim())
        ? dateStr.trim()
        : getTodayDhakaDateStr();
    const [yyyy, mm, dd] = clean.split("-");
    return `${dd}${mm}${yyyy.slice(-2)}`;
  };

  // কনকারেন্সি-সেফ ইউনিক অগ্রিম ভাউচার আইডি জেনারেশন: ADB-ddmmyy001 (e.g. ADB-151226001)
  const generateAdvanceNo = async (issueDateStr) => {
    const datePart = formatDhakaDdMmYy(issueDateStr);
    const counterKey = `ADB-${datePart}`;

    for (let attempt = 0; attempt < 10; attempt++) {
      let seqNum = 1;
      if (countersCollection) {
        const counterRes = await countersCollection.findOneAndUpdate(
          { _id: counterKey },
          {
            $inc: { seq: 1 },
            $setOnInsert: { createdAt: new Date() },
          },
          { upsert: true, returnDocument: "after" },
        );
        const seqDoc = counterRes?.value || counterRes;
        seqNum = Number(seqDoc?.seq || 1);
      } else {
        const existingCount = await financeAdvancesCollection.countDocuments({
          advanceNo: { $regex: `^${counterKey}` },
        });
        seqNum = existingCount + 1 + attempt;
      }

      const candidate = `${counterKey}${String(seqNum).padStart(3, "0")}`;
      const exists = await financeAdvancesCollection.findOne(
        { advanceNo: candidate },
        { projection: { _id: 1 } },
      );
      if (!exists) return candidate;
    }

    throw new Error("ইউনিক অগ্রিম ভাউচার নম্বর তৈরি করতে সমস্যা হয়েছে।");
  };

  // ফান্ড-ভিত্তিক অগ্রিম নগদ বহিঃপ্রবাহ (Issued - Returned + ExtraPaid) এগ্রিগেশন হেল্পার
  const getAdvanceCashOutflowByFund = async (
    monthCondition = null,
    accountNumber = null,
  ) => {
    if (!financeAdvancesCollection) {
      return { byFund: {}, total: 0 };
    }

    const baseAccMatch =
      accountNumber && accountNumber !== "all"
        ? { accountNumber: String(accountNumber).trim() }
        : {};

    const issuedMatch = { ...baseAccMatch };
    const returnedMatch = {
      ...baseAccMatch,
      status: "settled",
      returnedAmount: { $gt: 0 },
    };
    const extraMatch = {
      ...baseAccMatch,
      status: "settled",
      extraPaidAmount: { $gt: 0 },
    };

    if (monthCondition !== null && monthCondition !== undefined) {
      issuedMatch.issueMonth = monthCondition;
      returnedMatch.settledMonth = monthCondition;
      extraMatch.settledMonth = monthCondition;
    }

    const [issuedAgg, returnedAgg, extraAgg] = await Promise.all([
      financeAdvancesCollection
        .aggregate([
          { $match: issuedMatch },
          {
            $group: {
              _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
              total: { $sum: "$advanceAmount" },
            },
          },
        ])
        .toArray(),
      financeAdvancesCollection
        .aggregate([
          { $match: returnedMatch },
          {
            $group: {
              _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
              total: { $sum: "$returnedAmount" },
            },
          },
        ])
        .toArray(),
      financeAdvancesCollection
        .aggregate([
          { $match: extraMatch },
          {
            $group: {
              _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
              total: { $sum: "$extraPaidAmount" },
            },
          },
        ])
        .toArray(),
    ]);

    const byFund = {};
    for (const row of issuedAgg) {
      byFund[row._id] = round2((byFund[row._id] || 0) + (row.total || 0));
    }
    for (const row of returnedAgg) {
      byFund[row._id] = round2((byFund[row._id] || 0) - (row.total || 0));
    }
    for (const row of extraAgg) {
      byFund[row._id] = round2((byFund[row._id] || 0) + (row.total || 0));
    }

    const total = round2(
      Object.values(byFund).reduce((sum, val) => sum + (val || 0), 0),
    );
    return { byFund, total };
  };

  // সংযুক্ত ব্যয় ভাউচারগুলোর ভিত্তিতে অগ্রিমের adjustedAmount, remainingBalance ও ভাউচার স্ন্যাপশট পুনঃগণনা
  const recalculateAdvanceTotals = async (advanceId) => {
    if (!financeAdvancesCollection || !advanceId) return null;
    const strId = String(advanceId).trim();
    if (!ObjectId.isValid(strId)) return null;

    const advance = await financeAdvancesCollection.findOne({
      _id: new ObjectId(strId),
    });
    if (!advance) return null;

    const linkedVouchers = await financeExpensesCollection
      .find({
        advanceId: strId,
        status: { $ne: "rejected" },
      })
      .sort({ date: 1, createdAt: 1, _id: 1 })
      .toArray();

    const totalAdvance = round2(advance.advanceAmount || 0);
    let runningAdjusted = 0;

    for (const voucher of linkedVouchers) {
      const currentAmt = round2(voucher.totalExpense || 0);
      const previousAdjusted = round2(runningAdjusted);
      const afterAdjusted = round2(previousAdjusted + currentAmt);
      const remainingAfterVoucher = round2(totalAdvance - afterAdjusted);

      const nextSnapshot = {
        advanceId: strId,
        advanceNo: advance.advanceNo,
        advanceAmount: totalAdvance,
        previousAdjusted,
        currentVoucherAmount: currentAmt,
        remainingAfterVoucher,
      };

      const prevSnap = voucher.advanceSnapshot || {};
      const snapshotChanged =
        prevSnap.advanceNo !== nextSnapshot.advanceNo ||
        round2(prevSnap.advanceAmount || 0) !== nextSnapshot.advanceAmount ||
        round2(prevSnap.previousAdjusted || 0) !== nextSnapshot.previousAdjusted ||
        round2(prevSnap.currentVoucherAmount || 0) !== nextSnapshot.currentVoucherAmount ||
        round2(prevSnap.remainingAfterVoucher || 0) !== nextSnapshot.remainingAfterVoucher ||
        voucher.advanceNo !== advance.advanceNo;

      if (snapshotChanged) {
        await financeExpensesCollection.updateOne(
          { _id: voucher._id },
          {
            $set: {
              advanceNo: advance.advanceNo,
              advanceAmount: totalAdvance,
              balance: remainingAfterVoucher,
              advanceSnapshot: nextSnapshot,
              isAdvanceAdjustment: true,
            },
          },
        );
        voucher.advanceSnapshot = nextSnapshot;
        voucher.advanceNo = advance.advanceNo;
        voucher.advanceAmount = totalAdvance;
        voucher.balance = remainingAfterVoucher;
      }

      runningAdjusted = afterAdjusted;
    }

    const adjustedAmount = round2(runningAdjusted);
    const returnedAmount = round2(advance.returnedAmount || 0);
    const extraPaidAmount = round2(advance.extraPaidAmount || 0);
    const remainingBalance =
      advance.status === "settled"
        ? round2(totalAdvance - adjustedAmount - returnedAmount + extraPaidAmount)
        : round2(totalAdvance - adjustedAmount - returnedAmount);

    await financeAdvancesCollection.updateOne(
      { _id: advance._id },
      {
        $set: {
          adjustedAmount,
          remainingBalance,
          linkedVoucherCount: linkedVouchers.length,
          updatedAt: new Date(),
        },
      },
    );

    return {
      ...advance,
      adjustedAmount,
      remainingBalance,
      linkedVoucherCount: linkedVouchers.length,
      linkedVouchers,
    };
  };

  /**
   * ০. অটো রসিদ / ভাউচার নম্বর জেনারেট করার API
   * Endpoint: GET /api/finance/next-receipt-no
   */
  router.get("/api/finance/next-receipt-no", async (req, res) => {
    try {
      const { date, type = "income" } = req.query;
      const nextId = await getNextFinanceId(type, date);
      res.json({
        success: true,
        nextReceiptNo: nextId,
        type,
      });
    } catch (error) {
      console.error("Error generating next finance ID:", error);
      res.status(500).json({
        success: false,
        message: "রসিদ নম্বর জেনারেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ১. আয় এন্ট্রি করার API
   * Endpoint: POST /api/finance/income
   */
  router.post("/api/finance/income", async (req, res) => {
    try {
      const {
        receiptNo,
        accountNumber,
        payerName,
        payerType,
        donorName,
        studentId,
        studentName,
        className,
        discount,
        lateFee,
        paidMonths,
        dueVoucherId,
        dueVoucherNo,
        date,
        month,
        items,
        paymentMethod,
        description,
      } = req.body;

      if (!date || !month || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          success: false,
          message: "তারিখ, মাস এবং অন্তত একটি আয়ের খাত দেওয়া আবশ্যক।",
        });
      }

      const sanitizedItems = items.map((item) => ({
        ...item,
        head: sanitizeFeeHead(item.head),
      }));

      // মোট আয় হিসাব (২ দশমিক স্থান পর্যন্ত রাউন্ডিং)
      const itemsTotal = round2(
        sanitizedItems.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0),
      );
      const parsedDiscount = round2(parseFloat(discount) || 0);
      const parsedLateFee = round2(parseFloat(lateFee) || 0);
      const totalIncome = round2(itemsTotal - parsedDiscount);
      let finalReceiptNo = receiptNo ? String(receiptNo).trim() : "";
      if (
        !finalReceiptNo ||
        (await financeIncomesCollection.findOne({
          receiptNo: finalReceiptNo,
        }))
      ) {
        finalReceiptNo = await getNextFinanceId("income", date);
      }

      const fundAttribution = resolveFundAttribution(accountNumber, sanitizedItems);

      const newIncome = {
        receiptNo: finalReceiptNo,
        ...fundAttribution,
        payerName: payerName || "N/A",
        payerType: payerType || "donor",
        donorName: donorName || "",
        studentId: studentId || "",
        studentName: studentName || "",
        className: className || "",
        discount: parsedDiscount,
        lateFee: parsedLateFee,
        ...(Array.isArray(paidMonths) && paidMonths.length > 0
          ? { paidMonths: paidMonths.map((m) => String(m).trim()).filter(Boolean) }
          : {}),
        ...(dueVoucherId ? { dueVoucherId: String(dueVoucherId).trim() } : {}),
        ...(dueVoucherNo ? { dueVoucherNo: String(dueVoucherNo).trim() } : {}),
        date,
        month, // format: YYYY-MM
        items: sanitizedItems.map((item) => ({
          head: item.head,
          amount: round2(parseFloat(item.amount) || 0),
          accountNumber: item.accountNumber || fundAttribution.accountNumber,
        })),
        totalIncome,
        paymentMethod: paymentMethod || "Cash",
        description: sanitizeFeeHead(description || ""),
        status: "approved",
        createdAt: new Date(),
      };

      const result = await financeIncomesCollection.insertOne(newIncome);

      // Mark linked Due Voucher as collected so discounts/overrides are never double-counted
      if (financeDueVouchersCollection && dueVoucherId && ObjectId.isValid(String(dueVoucherId))) {
        await financeDueVouchersCollection.updateOne(
          { _id: new ObjectId(String(dueVoucherId)), status: "unpaid" },
          {
            $set: {
              status: "collected",
              linkedIncomeId: String(result.insertedId),
              linkedReceiptNo: finalReceiptNo,
              collectedAt: new Date(),
              updatedAt: new Date(),
            },
          },
        );
      }

      res.status(201).json({
        success: true,
        message: "আয়ের তথ্য সফলভাবে সংরক্ষণ করা হয়েছে!",
        insertedId: result.insertedId,
        data: newIncome,
      });
    } catch (error) {
      console.error("Income save error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে আয়ের তথ্য সংরক্ষণ করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ২. ব্যয় (ভাউচার) এন্ট্রি করার API
   * Endpoint: POST /api/finance/expense
   */
  router.post("/api/finance/expense", async (req, res) => {
    try {
      const {
        voucherNo,
        accountNumber,
        receiverName,
        advanceAmount,
        advanceId,
        chequeNo,
        date,
        month,
        items,
        description,
        reimbursement,
      } = req.body;

      if (!date || !month || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          success: false,
          message: "তারিখ, মাস এবং অন্তত একটি ব্যয়ের খাত দেওয়া আবশ্যক।",
        });
      }

      const totalExpense = round2(
        items.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0),
      );

      let linkedAdvance = null;
      const cleanAdvanceId = advanceId ? String(advanceId).trim() : "";
      if (cleanAdvanceId) {
        if (!ObjectId.isValid(cleanAdvanceId)) {
          return res.status(400).json({
            success: false,
            message: "অকার্যকর অগ্রিম ভাউচার আইডি।",
          });
        }
        linkedAdvance = await financeAdvancesCollection.findOne({
          _id: new ObjectId(cleanAdvanceId),
        });
        if (!linkedAdvance) {
          return res.status(404).json({
            success: false,
            message: "নির্বাচিত অগ্রিম রেকর্ডটি পাওয়া যায়নি।",
          });
        }
        if (linkedAdvance.status === "settled") {
          return res.status(400).json({
            success: false,
            message:
              "এই অগ্রিম হিসাবটি ইতিমধ্যে সমন্বয় ও ক্লোজ করা হয়েছে। নতুন ভাউচার যুক্ত করা যাবে না।",
          });
        }
      }

      const parsedAdvance = linkedAdvance
        ? round2(linkedAdvance.advanceAmount || 0)
        : round2(parseFloat(advanceAmount) || 0);
      const balance = round2(parsedAdvance - totalExpense);
      let finalVoucherNo = voucherNo ? String(voucherNo).trim() : "";
      if (
        !finalVoucherNo ||
        (await financeExpensesCollection.findOne({
          voucherNo: finalVoucherNo,
        }))
      ) {
        finalVoucherNo = await getNextFinanceId("expense", date);
      }

      const effectiveAccountNumber =
        linkedAdvance?.accountNumber || accountNumber;
      const fundAttribution = resolveFundAttribution(
        effectiveAccountNumber,
        items,
      );

      const newExpense = {
        voucherNo: finalVoucherNo,
        ...fundAttribution,
        receiverName: receiverName || linkedAdvance?.recipientName || "N/A",
        advanceAmount: parsedAdvance,
        advanceId: linkedAdvance ? String(linkedAdvance._id) : null,
        advanceNo: linkedAdvance ? linkedAdvance.advanceNo : null,
        isAdvanceAdjustment: Boolean(linkedAdvance),
        chequeNo: chequeNo || "",
        date,
        month, // format: YYYY-MM
        items: items.map((item) => ({
          head: item.head,
          amount: round2(parseFloat(item.amount) || 0),
          accountNumber: item.accountNumber || fundAttribution.accountNumber,
          institutionName: item.institutionName || "",
          shopName: item.shopName || "",
          shopVoucher: item.shopVoucher || "",
        })),
        totalExpense,
        balance,
        description: description || "",
        reimbursement: reimbursement || null,
        status: "pending",
        createdAt: new Date(),
      };

      const result = await financeExpensesCollection.insertOne(newExpense);
      let savedExpense = { ...newExpense, _id: result.insertedId };

      if (linkedAdvance) {
        await recalculateAdvanceTotals(linkedAdvance._id);
        const refreshed = await financeExpensesCollection.findOne({
          _id: result.insertedId,
        });
        if (refreshed) savedExpense = refreshed;
      }

      res.status(201).json({
        success: true,
        message: linkedAdvance
          ? `ব্যয়ের ভাউচারটি অগ্রিম (${linkedAdvance.advanceNo}) এর সাথে সফলভাবে সমন্বয় করা হয়েছে!`
          : "ব্যয়ের তথ্য সফলভাবে ভাউচার হিসেবে সংরক্ষণ করা হয়েছে!",
        insertedId: result.insertedId,
        data: savedExpense,
      });
    } catch (error) {
      console.error("Expense save error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে ব্যয়ের তথ্য সংরক্ষণ করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ০.২. সকল ফান্ড ও তাদের বর্তমান ব্যালেন্সের তালিকা পাওয়ার API
   * Endpoint: GET /api/finance/funds
   */
  router.get("/api/finance/funds", async (req, res) => {
    try {
      let funds = await fundsCollection
        .find({})
        .sort({ isDefault: -1, accountNumber: 1 })
        .toArray();

      if (!funds || funds.length === 0) {
        funds = await initializeFinanceFundsAndIndexes();
      }

      const [incomeByFundAgg, directExpenseByFundAgg, advanceOutflow] =
        await Promise.all([
          financeIncomesCollection
            .aggregate([
              {
                $match: {
                  status: { $ne: "pending" },
                  month: { $gte: FINANCE_OPENING_MONTH },
                },
              },
              {
                $group: {
                  _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
                  total: { $sum: "$totalIncome" },
                },
              },
            ])
            .toArray(),
          financeExpensesCollection
            .aggregate([
              {
                $match: buildDirectExpenseFilter({
                  status: { $ne: "pending" },
                  month: { $gte: FINANCE_OPENING_MONTH },
                }),
              },
              {
                $group: {
                  _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
                  total: { $sum: "$totalExpense" },
                },
              },
            ])
            .toArray(),
          getAdvanceCashOutflowByFund({ $gte: FINANCE_OPENING_MONTH }),
        ]);

      const incomeMap = {};
      incomeByFundAgg.forEach((row) => {
        incomeMap[row._id] = round2(row.total);
      });

      const expenseMap = {};
      directExpenseByFundAgg.forEach((row) => {
        expenseMap[row._id] = round2(row.total);
      });
      Object.entries(advanceOutflow.byFund || {}).forEach(([acc, amt]) => {
        expenseMap[acc] = round2((expenseMap[acc] || 0) + amt);
      });

      const enrichedFunds = funds.map((f) => {
        const initOpening = round2(f.openingBalance);
        const inc = incomeMap[f.accountNumber] || 0;
        const exp = expenseMap[f.accountNumber] || 0;
        const availableBalance = round2(initOpening + inc);
        const currentBalance = round2(availableBalance - exp);
        return {
          ...f,
          openingBalance: initOpening,
          totalIncome: inc,
          availableBalance,
          totalExpense: exp,
          currentBalance,
        };
      });

      res.status(200).json({
        success: true,
        data: enrichedFunds,
      });
    } catch (error) {
      console.error("Error fetching finance funds:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভার থেকে ফান্ডের তালিকা আনতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ০.৩. ফান্ডের প্রারম্ভিক ব্যালেন্স বা তথ্য আপডেট করার API
   * Endpoint: PUT /api/finance/funds/:accountNumber
   */
  router.put("/api/finance/funds/:accountNumber", async (req, res) => {
    try {
      const { accountNumber } = req.params;
      const { openingBalance, openingDate, openingMonth, name, nameBn, isActive } =
        req.body;

      const updateFields = { updatedAt: new Date() };
      if (openingBalance !== undefined) {
        updateFields.openingBalance = round2(parseFloat(openingBalance) || 0);
      }
      if (openingDate) updateFields.openingDate = String(openingDate).trim();
      if (openingMonth) updateFields.openingMonth = String(openingMonth).trim();
      if (name) updateFields.name = String(name).trim();
      if (nameBn) updateFields.nameBn = String(nameBn).trim();
      if (typeof isActive === "boolean") updateFields.isActive = isActive;

      const result = await fundsCollection.updateOne(
        { accountNumber: String(accountNumber).trim() },
        { $set: updateFields },
      );

      if (result.matchedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "নির্দিষ্ট ব্যাংক হিসাব / ফান্ডটি পাওয়া যায়নি।",
        });
      }

      const updatedFund = await fundsCollection.findOne({
        accountNumber: String(accountNumber).trim(),
      });

      res.status(200).json({
        success: true,
        message: "ফান্ডের তথ্য সফলভাবে আপডেট করা হয়েছে!",
        data: updatedFund,
      });
    } catch (error) {
      console.error("Error updating fund:", error);
      res.status(500).json({
        success: false,
        message: "ফান্ডের তথ্য আপডেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৩. মাসিক আয়ের ও ব্যয়ের সারসংক্ষেপ, রোলিং ব্যালেন্স এবং ফান্ড-ভিত্তিক হিসাব
   * Endpoint: GET /api/finance/summary
   */
  router.get("/api/finance/summary", async (req, res) => {
    try {
      const { month, year, accountNumber } = req.query;
      const selectedAcc =
        accountNumber && accountNumber !== "all"
          ? String(accountNumber).trim()
          : "all";

      // ১. সকল ফান্ড লোড করা
      let allFunds = await fundsCollection
        .find({})
        .sort({ isDefault: -1, accountNumber: 1 })
        .toArray();
      if (!allFunds || allFunds.length === 0) {
        allFunds = await initializeFinanceFundsAndIndexes();
      }

      const targetFunds =
        selectedAcc !== "all"
          ? allFunds.filter((f) => f.accountNumber === selectedAcc)
          : allFunds;

      // ২. পিরিয়ড এবং মাস/বছর ফিল্টার নির্ধারণ
      const periodIncomeFilter = { status: { $ne: "pending" } };
      const periodExpenseFilter = { status: { $ne: "pending" } };

      if (selectedAcc !== "all") {
        periodIncomeFilter.accountNumber = selectedAcc;
        periodExpenseFilter.accountNumber = selectedAcc;
      }

      let targetMonthLabel = "all";
      const resolvedYear =
        year && year !== "all"
          ? String(year).trim()
          : month && month !== "all"
            ? String(new Date().getFullYear())
            : "all";

      let periodMonthCondition = null;
      if (resolvedYear !== "all") {
        if (month && month !== "all") {
          const formattedMonth = String(month).padStart(2, "0");
          targetMonthLabel = `${resolvedYear}-${formattedMonth}`;
          periodIncomeFilter.month = targetMonthLabel;
          periodExpenseFilter.month = targetMonthLabel;
          periodMonthCondition = targetMonthLabel;
        } else {
          targetMonthLabel = `${resolvedYear}`;
          periodIncomeFilter.month = { $regex: `^${resolvedYear}-` };
          periodExpenseFilter.month = { $regex: `^${resolvedYear}-` };
          periodMonthCondition = { $regex: `^${resolvedYear}-` };
        }
      }

      // ৩. পিরিয়ড অনুযায়ী ফান্ড-ভিত্তিক আয় ও ব্যয় এগ্রিগেশন (সরাসরি ব্যয় + অগ্রিম নগদ বহিঃপ্রবাহ — ডাবল কাউন্টিং মুক্ত)
      const [
        periodIncomeByFund,
        periodDirectExpenseByFund,
        periodAdvanceOutflow,
      ] = await Promise.all([
        financeIncomesCollection
          .aggregate([
            { $match: periodIncomeFilter },
            {
              $group: {
                _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
                total: { $sum: "$totalIncome" },
              },
            },
          ])
          .toArray(),
        financeExpensesCollection
          .aggregate([
            { $match: buildDirectExpenseFilter(periodExpenseFilter) },
            {
              $group: {
                _id: { $ifNull: ["$accountNumber", DEFAULT_ACCOUNT_NUMBER] },
                total: { $sum: "$totalExpense" },
              },
            },
          ])
          .toArray(),
        getAdvanceCashOutflowByFund(periodMonthCondition, selectedAcc),
      ]);

      const periodIncMap = {};
      periodIncomeByFund.forEach((r) => {
        periodIncMap[r._id] = round2(r.total);
      });
      const periodExpMap = {};
      periodDirectExpenseByFund.forEach((r) => {
        periodExpMap[r._id] = round2(r.total);
      });
      Object.entries(periodAdvanceOutflow.byFund || {}).forEach(([acc, amt]) => {
        periodExpMap[acc] = round2((periodExpMap[acc] || 0) + amt);
      });

      // ৪. রোলিং ওপেনিং ব্যালেন্স ক্যালকুলেশন (প্রতিটি ফান্ডের নিজস্ব openingMonth অ্যাঙ্কর থেকে)
      const isSpecificMonth = /^\d{4}-\d{2}$/.test(targetMonthLabel);
      const isSpecificYear = /^\d{4}$/.test(targetMonthLabel);

      const fundBreakdown = [];

      for (const fund of targetFunds) {
        const accNo = fund.accountNumber;
        const anchorMonth = fund.openingMonth || FINANCE_OPENING_MONTH;
        const initialSeed = round2(fund.openingBalance);

        let fundOpening = 0;

        if (isSpecificMonth) {
          if (targetMonthLabel >= anchorMonth) {
            // অ্যাঙ্কর মাস (যেমন 2026-10) বা তার পরবর্তী মাসগুলোর জন্য:
            // Opening(M) = InitialOpening(2026-10) + NetTransactions([2026-10, M))
            let priorInc = 0;
            let priorExp = 0;
            if (targetMonthLabel > anchorMonth) {
              const priorMonthCond = {
                $gte: anchorMonth,
                $lt: targetMonthLabel,
              };
              const [pIncAgg, pExpAgg, pAdvOut] = await Promise.all([
                financeIncomesCollection
                  .aggregate([
                    {
                      $match: {
                        accountNumber: accNo,
                        status: { $ne: "pending" },
                        month: priorMonthCond,
                      },
                    },
                    { $group: { _id: null, total: { $sum: "$totalIncome" } } },
                  ])
                  .toArray(),
                financeExpensesCollection
                  .aggregate([
                    {
                      $match: buildDirectExpenseFilter({
                        accountNumber: accNo,
                        status: { $ne: "pending" },
                        month: priorMonthCond,
                      }),
                    },
                    { $group: { _id: null, total: { $sum: "$totalExpense" } } },
                  ])
                  .toArray(),
                getAdvanceCashOutflowByFund(priorMonthCond, accNo),
              ]);
              priorInc = round2(pIncAgg[0]?.total || 0);
              priorExp = round2(
                (pExpAgg[0]?.total || 0) + (pAdvOut.byFund[accNo] || 0),
              );
            }
            fundOpening = round2(initialSeed + priorInc - priorExp);
          } else {
            // অ্যাঙ্কর মাসের পূর্ববর্তী মাসের (যেমন < 2026-10) জন্য শুধুমাত্র পূর্ববর্তী লেনদেনগুলোর সমষ্টি
            const priorMonthCond = { $lt: targetMonthLabel };
            const [pIncAgg, pExpAgg, pAdvOut] = await Promise.all([
              financeIncomesCollection
                .aggregate([
                  {
                    $match: {
                      accountNumber: accNo,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    },
                  },
                  { $group: { _id: null, total: { $sum: "$totalIncome" } } },
                ])
                .toArray(),
              financeExpensesCollection
                .aggregate([
                  {
                    $match: buildDirectExpenseFilter({
                      accountNumber: accNo,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    }),
                  },
                  { $group: { _id: null, total: { $sum: "$totalExpense" } } },
                ])
                .toArray(),
              getAdvanceCashOutflowByFund(priorMonthCond, accNo),
            ]);
            fundOpening = round2(
              (pIncAgg[0]?.total || 0) -
                ((pExpAgg[0]?.total || 0) + (pAdvOut.byFund[accNo] || 0)),
            );
          }
        } else if (isSpecificYear) {
          const yearStart = `${targetMonthLabel}-01`;
          const yearEnd = `${targetMonthLabel}-12`;
          if (yearStart > anchorMonth) {
            const priorMonthCond = { $gte: anchorMonth, $lt: yearStart };
            const [pIncAgg, pExpAgg, pAdvOut] = await Promise.all([
              financeIncomesCollection
                .aggregate([
                  {
                    $match: {
                      accountNumber: accNo,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    },
                  },
                  { $group: { _id: null, total: { $sum: "$totalIncome" } } },
                ])
                .toArray(),
              financeExpensesCollection
                .aggregate([
                  {
                    $match: buildDirectExpenseFilter({
                      accountNumber: accNo,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    }),
                  },
                  { $group: { _id: null, total: { $sum: "$totalExpense" } } },
                ])
                .toArray(),
              getAdvanceCashOutflowByFund(priorMonthCond, accNo),
            ]);
            fundOpening = round2(
              initialSeed +
                (pIncAgg[0]?.total || 0) -
                ((pExpAgg[0]?.total || 0) + (pAdvOut.byFund[accNo] || 0)),
            );
          } else if (yearEnd >= anchorMonth) {
            fundOpening = initialSeed;
          } else {
            const priorMonthCond = { $lt: yearStart };
            const [pIncAgg, pExpAgg, pAdvOut] = await Promise.all([
              financeIncomesCollection
                .aggregate([
                  {
                    $match: {
                      accountNumber: accNo,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    },
                  },
                  { $group: { _id: null, total: { $sum: "$totalIncome" } } },
                ])
                .toArray(),
              financeExpensesCollection
                .aggregate([
                  {
                    $match: buildDirectExpenseFilter({
                      accountNumber: accNo,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    }),
                  },
                  { $group: { _id: null, total: { $sum: "$totalExpense" } } },
                ])
                .toArray(),
              getAdvanceCashOutflowByFund(priorMonthCond, accNo),
            ]);
            fundOpening = round2(
              (pIncAgg[0]?.total || 0) -
                ((pExpAgg[0]?.total || 0) + (pAdvOut.byFund[accNo] || 0)),
            );
          }
        } else {
          // "all" পিরিয়ডের ক্ষেত্রে ফান্ডের প্রারম্ভিক ব্যালেন্স
          fundOpening = initialSeed;
        }

        const fIncome = periodIncMap[accNo] || 0;
        const fExpense = periodExpMap[accNo] || 0;
        // Core Business Formula:
        // Available Balance = Opening Balance + Total Incomes
        // Closing Balance = Available Balance - Total Expenses
        const fAvailable = round2(fundOpening + fIncome);
        const fClosing = round2(fAvailable - fExpense);

        fundBreakdown.push({
          accountNumber: accNo,
          fundKey: fund.fundKey,
          name: fund.name,
          nameBn: fund.nameBn,
          initialOpeningBalance: initialSeed,
          openingDate: fund.openingDate || FINANCE_OPENING_DATE,
          openingMonth: anchorMonth,
          openingBalance: fundOpening,
          totalIncome: fIncome,
          availableBalance: fAvailable,
          totalExpense: fExpense,
          closingBalance: fClosing,
        });
      }

      // ৫. সামগ্রিক (Consolidated) পিরিয়ড ব্যালেন্স হিসাব
      const openingBalance = round2(
        fundBreakdown.reduce((sum, f) => sum + f.openingBalance, 0),
      );
      const totalIncome = round2(
        fundBreakdown.reduce((sum, f) => sum + f.totalIncome, 0),
      );
      const totalUsableFund = round2(openingBalance + totalIncome);
      const totalExpense = round2(
        fundBreakdown.reduce((sum, f) => sum + f.totalExpense, 0),
      );
      const netBalance = round2(totalUsableFund - totalExpense);

      // ৬. সার্বিক (Overall all-time) মোট প্রারম্ভিক, আয়, ব্যয় ও বর্তমান উদ্বৃত্ত হিসাব
      const overallMatch = { status: { $ne: "pending" } };
      if (selectedAcc !== "all") {
        overallMatch.accountNumber = selectedAcc;
      }

      const [
        overallIncomeAgg,
        overallDirectExpenseAgg,
        overallAdvanceOutflow,
        activeAdvanceAgg,
      ] = await Promise.all([
        financeIncomesCollection
          .aggregate([
            { $match: overallMatch },
            { $group: { _id: null, total: { $sum: "$totalIncome" } } },
          ])
          .toArray(),
        financeExpensesCollection
          .aggregate([
            { $match: buildDirectExpenseFilter(overallMatch) },
            { $group: { _id: null, total: { $sum: "$totalExpense" } } },
          ])
          .toArray(),
        getAdvanceCashOutflowByFund(null, selectedAcc),
        financeAdvancesCollection
          ? financeAdvancesCollection
              .aggregate([
                {
                  $match: {
                    status: "active",
                    ...(selectedAcc !== "all"
                      ? { accountNumber: selectedAcc }
                      : {}),
                  },
                },
                {
                  $group: {
                    _id: null,
                    totalAdvance: { $sum: "$advanceAmount" },
                    totalAdjusted: { $sum: "$adjustedAmount" },
                    totalRemaining: { $sum: "$remainingBalance" },
                    count: { $sum: 1 },
                  },
                },
              ])
              .toArray()
          : Promise.resolve([]),
      ]);

      const overallOpeningBalance = round2(
        targetFunds.reduce((sum, f) => sum + (f.openingBalance || 0), 0),
      );
      const overallIncome = round2(overallIncomeAgg[0]?.total || 0);
      const overallExpense = round2(
        (overallDirectExpenseAgg[0]?.total || 0) +
          (overallAdvanceOutflow.total || 0),
      );
      const overallUsableFund = round2(overallOpeningBalance + overallIncome);
      const overallBalance = round2(overallUsableFund - overallExpense);
      const outstandingAdvancesTotal = round2(
        activeAdvanceAgg[0]?.totalRemaining || 0,
      );
      const activeAdvancesCount = Number(activeAdvanceAgg[0]?.count || 0);

      // ৭. খাত-ভিত্তিক আয়ের ও ব্যয়ের হিসাব (সকল অনুমোদিত ব্যয় ভাউচারসহ — অগ্রিম-সমন্বিত ভাউচারও অন্তর্ভুক্ত)
      const [incomeCategoryBreakdown, expenseCategoryBreakdown] =
        await Promise.all([
          financeIncomesCollection
            .aggregate([
              { $match: periodIncomeFilter },
              { $unwind: "$items" },
              {
                $group: {
                  _id: "$items.head",
                  total: { $sum: "$items.amount" },
                },
              },
              { $sort: { total: -1 } },
            ])
            .toArray(),
          financeExpensesCollection
            .aggregate([
              { $match: periodExpenseFilter },
              { $unwind: "$items" },
              {
                $group: {
                  _id: "$items.head",
                  total: { $sum: "$items.amount" },
                },
              },
              { $sort: { total: -1 } },
            ])
            .toArray(),
        ]);

      const categoryExpenseTotal = round2(
        expenseCategoryBreakdown.reduce((sum, r) => sum + (r.total || 0), 0),
      );

      // ৮. সক্রিয় মাসসমূহ (Active months list, 2026-10 সহ)
      const [
        activeIncomeMonths,
        activeExpenseMonths,
        activeAdvanceIssueMonths,
        activeAdvanceSettledMonths,
      ] = await Promise.all([
        financeIncomesCollection.distinct("month", {
          status: { $ne: "pending" },
        }),
        financeExpensesCollection.distinct("month", {
          status: { $ne: "pending" },
        }),
        financeAdvancesCollection
          ? financeAdvancesCollection.distinct("issueMonth", {})
          : Promise.resolve([]),
        financeAdvancesCollection
          ? financeAdvancesCollection.distinct("settledMonth", {
              status: "settled",
            })
          : Promise.resolve([]),
      ]);
      const activeMonths = Array.from(
        new Set([
          FINANCE_OPENING_MONTH,
          ...activeIncomeMonths,
          ...activeExpenseMonths,
          ...activeAdvanceIssueMonths,
          ...activeAdvanceSettledMonths,
        ]),
      )
        .filter(Boolean)
        .sort()
        .reverse();

      res.status(200).json({
        success: true,
        data: {
          month: targetMonthLabel,
          accountNumber: selectedAcc,
          openingBalance,
          totalIncome,
          totalUsableFund,
          availableBalance: totalUsableFund,
          totalExpense,
          advanceNetCashOutflow: round2(periodAdvanceOutflow.total || 0),
          categoryExpenseTotal,
          outstandingAdvancesTotal,
          activeAdvancesCount,
          netBalance,
          closingBalance: netBalance,
          overallOpeningBalance,
          overallIncome,
          overallUsableFund,
          overallExpense,
          overallBalance,
          activeMonths,
          funds: allFunds,
          fundBreakdown,
          incomeBreakdown: incomeCategoryBreakdown.map((item) => ({
            head: sanitizeFeeHead(item._id),
            amount: round2(item.total),
          })),
          expenseBreakdown: expenseCategoryBreakdown.map((item) => ({
            head: item._id,
            amount: round2(item.total),
          })),
        },
      });
    } catch (error) {
      console.error("Summary query error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভার থেকে আর্থিক সারসংক্ষেপ আনতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৪. লেনদেনের ইতিহাস ও অনুসন্ধান (Pagination & Search)
   * Endpoint: GET /api/finance/transactions
   */
  router.get("/api/finance/transactions", async (req, res) => {
    try {
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 10;
      const type = req.query.type || "all"; // all, income, expense
      const search = req.query.search || "";
      const startDate = req.query.startDate;
      const endDate = req.query.endDate;
      const status = req.query.status;
      const accountNumber = req.query.accountNumber;

      const skip = (page - 1) * limit;

      const buildFilter = (isIncome) => {
        const filter = {};

        if (status && status !== "all") {
          filter.status = status;
        } else if (status !== "all") {
          filter.status = { $ne: "pending" };
        }

        if (accountNumber && accountNumber !== "all") {
          filter.accountNumber = String(accountNumber).trim();
        }

        if (search) {
          const regex = { $regex: search, $options: "i" };
          if (isIncome) {
            filter.$or = [
              { receiptNo: regex },
              { payerName: regex },
              { description: regex },
              { "items.head": regex },
              { accountNumber: regex },
              { fundName: regex },
              { fundNameBn: regex },
            ];
          } else {
            filter.$or = [
              { voucherNo: regex },
              { advanceNo: regex },
              { receiverName: regex },
              { chequeNo: regex },
              { description: regex },
              { "items.head": regex },
              { accountNumber: regex },
              { fundName: regex },
              { fundNameBn: regex },
            ];
          }
        }

        if (startDate || endDate) {
          filter.date = {};
          if (startDate) filter.date.$gte = startDate;
          if (endDate) filter.date.$lte = endDate;
        }

        return filter;
      };

      const attachFallbackFundInfo = (tx, txType) => {
        const sanitizedItems = Array.isArray(tx.items)
          ? tx.items.map((it) => ({ ...it, head: sanitizeFeeHead(it.head) }))
          : [];
        const baseTx = {
          ...tx,
          items: sanitizedItems,
          description: sanitizeFeeHead(tx.description || ""),
        };
        if (baseTx.accountNumber && baseTx.fundName) {
          return { ...baseTx, type: txType };
        }
        const resolved = resolveFundAttribution(baseTx.accountNumber, sanitizedItems);
        return { ...baseTx, ...resolved, type: txType };
      };

      let transactions = [];
      let totalCount = 0;

      if (type === "income") {
        const filter = buildFilter(true);
        totalCount = await financeIncomesCollection.countDocuments(filter);
        const list = await financeIncomesCollection
          .find(filter)
          .sort({ date: -1, createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .toArray();
        transactions = list.map((item) =>
          attachFallbackFundInfo(item, "income"),
        );
      } else if (type === "expense") {
        const filter = buildFilter(false);
        totalCount = await financeExpensesCollection.countDocuments(filter);
        const list = await financeExpensesCollection
          .find(filter)
          .sort({ date: -1, createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .toArray();
        transactions = list.map((item) =>
          attachFallbackFundInfo(item, "expense"),
        );
      } else {
        const filterIncome = buildFilter(true);
        const filterExpense = buildFilter(false);

        const facetPipeline = [
          { $match: filterIncome },
          { $addFields: { type: "income" } },
          {
            $unionWith: {
              coll: "finance_expenses",
              pipeline: [
                { $match: filterExpense },
                { $addFields: { type: "expense" } },
              ],
            },
          },
          { $sort: { date: -1, createdAt: -1 } },
          {
            $facet: {
              metadata: [{ $count: "total" }],
              data: [{ $skip: skip }, { $limit: limit }],
            },
          },
        ];

        const result = await financeIncomesCollection
          .aggregate(facetPipeline)
          .toArray();
        const rawList = result[0]?.data || [];
        transactions = rawList.map((item) =>
          attachFallbackFundInfo(item, item.type),
        );
        totalCount = result[0]?.metadata[0]?.total || 0;
      }

      res.status(200).json({
        success: true,
        page,
        limit,
        totalCount,
        totalPages: Math.ceil(totalCount / limit),
        data: transactions,
      });
    } catch (error) {
      console.error("Transactions query error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভার থেকে লেনদেনের তালিকা আনতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৪.৫. ট্রানজেকশন অনুমোদন করার API (অ্যাডমিন বা finance_pending_vouchers পারমিশনধারী)
   * Endpoint: PUT /api/finance/approve
   */
  router.put("/api/finance/approve", pendingVouchersGuard, async (req, res) => {
    try {
      const { id, type } = req.body;
      if (!id || !type) {
        return res.status(400).json({
          success: false,
          message: "আইডি এবং প্রকার (income/expense) প্রদান করা আবশ্যক।",
        });
      }

      if (!ObjectId.isValid(id)) {
        return res
          .status(400)
          .json({ success: false, message: "অকার্যকর আইডি।" });
      }

      const collection =
        type === "income"
          ? financeIncomesCollection
          : financeExpensesCollection;
      const targetDoc =
        type === "expense"
          ? await collection.findOne({ _id: new ObjectId(id) })
          : null;
      const result = await collection.updateOne(
        { _id: new ObjectId(id) },
        { $set: { status: "approved", updatedAt: new Date() } },
      );

      if (result.matchedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "লেনদেনটি পাওয়া যায়নি।" });
      }

      if (type === "expense" && targetDoc?.advanceId) {
        await recalculateAdvanceTotals(targetDoc.advanceId);
      }

      res.json({
        success: true,
        message: "লেনদেনটি সফলভাবে অনুমোদন করা হয়েছে!",
      });
    } catch (error) {
      console.error("Approve transaction error:", error);
      res
        .status(500)
        .json({ success: false, message: "সার্ভারে সমস্যা হয়েছে।" });
    }
  });

  /**
   * ৪.৬ ট্রানজেকশন ডিলিট করার API (অ্যাডমিন বা finance_pending_vouchers পারমিশনধারী)
   * Endpoint: DELETE /api/finance/delete
   */
  router.delete("/api/finance/delete", pendingVouchersGuard, async (req, res) => {
    try {
      const { id, type } = req.body;
      if (!id || !type) {
        return res.status(400).json({
          success: false,
          message: "আইডি এবং প্রকার (income/expense) প্রদান করা আবশ্যক।",
        });
      }

      if (!ObjectId.isValid(id)) {
        return res
          .status(400)
          .json({ success: false, message: "অকার্যকর আইডি।" });
      }

      const collection =
        type === "income"
          ? financeIncomesCollection
          : financeExpensesCollection;

      const existingDoc = await collection.findOne({ _id: new ObjectId(id) });

      const result = await collection.deleteOne({ _id: new ObjectId(id) });

      if (result.deletedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "লেনদেনটি পাওয়া যায়নি।" });
      }

      if (type === "expense" && existingDoc?.advanceId) {
        await recalculateAdvanceTotals(existingDoc.advanceId);
      }

      if (
        type === "income" &&
        financeDueVouchersCollection &&
        existingDoc?.dueVoucherId &&
        ObjectId.isValid(String(existingDoc.dueVoucherId))
      ) {
        await financeDueVouchersCollection.updateOne(
          {
            _id: new ObjectId(String(existingDoc.dueVoucherId)),
            linkedIncomeId: String(existingDoc._id),
          },
          {
            $set: {
              status: "unpaid",
              linkedIncomeId: null,
              linkedReceiptNo: "",
              collectedAt: null,
              updatedAt: new Date(),
            },
          },
        );
      }

      res.json({
        success: true,
        message: "লেনদেনটি সফলভাবে মুছে ফেলা হয়েছে!",
      });
    } catch (error) {
      console.error("Delete transaction error:", error);
      res
        .status(500)
        .json({ success: false, message: "সার্ভারে সমস্যা হয়েছে।" });
    }
  });

  /**
   * ১.৫. আয় আপডেট করার API
   * Endpoint: PUT /api/finance/income/:id
   */
  router.put("/api/finance/income/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res
          .status(400)
          .json({ success: false, message: "অকার্যকর আইডি।" });
      }

      const existingIncome = await financeIncomesCollection.findOne({
        _id: new ObjectId(id),
      });
      if (!existingIncome) {
        return res
          .status(404)
          .json({ success: false, message: "আয়ের তথ্য পাওয়া যায়নি।" });
      }

      if (existingIncome.status === "pending") {
        const authUser = getAuthUser ? await getAuthUser(req) : null;
        if (!hasPendingVouchersAccess(authUser)) {
          return res.status(403).json({
            success: false,
            message:
              "পেন্ডিং ভাউচার/রসিদ এডিট করার অনুমতি শুধুমাত্র অ্যাডমিন বা অনুমোদিত ব্যবহারকারীর রয়েছে।",
          });
        }
      }

      const {
        receiptNo,
        accountNumber,
        payerName,
        payerType,
        donorName,
        studentId,
        studentName,
        className,
        discount,
        lateFee,
        paidMonths,
        dueVoucherId,
        dueVoucherNo,
        date,
        month,
        items,
        paymentMethod,
        description,
      } = req.body;

      if (!date || !month || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          success: false,
          message: "তারিখ, মাস এবং অন্তত একটি আয়ের খাত দেওয়া আবশ্যক।",
        });
      }

      const sanitizedItems = items.map((item) => ({
        ...item,
        head: sanitizeFeeHead(item.head),
      }));

      // মোট আয় হিসাব (২ দশমিক স্থান পর্যন্ত রাউন্ডিং)
      const itemsTotal = round2(
        sanitizedItems.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0),
      );
      const parsedDiscount = round2(parseFloat(discount) || 0);
      const parsedLateFee = round2(parseFloat(lateFee) || 0);
      const totalIncome = round2(itemsTotal - parsedDiscount);
      const fundAttribution = resolveFundAttribution(accountNumber, sanitizedItems);

      const updateDoc = {
        $set: {
          receiptNo,
          ...fundAttribution,
          payerName: payerName || "N/A",
          payerType,
          donorName,
          studentId,
          studentName,
          className,
          discount: parsedDiscount,
          lateFee: parsedLateFee,
          ...(Array.isArray(paidMonths)
            ? { paidMonths: paidMonths.map((m) => String(m).trim()).filter(Boolean) }
            : {}),
          date,
          month,
          items: sanitizedItems.map((item) => ({
            head: item.head,
            amount: round2(parseFloat(item.amount) || 0),
            accountNumber: item.accountNumber || fundAttribution.accountNumber,
          })),
          totalIncome,
          paymentMethod: paymentMethod || "Cash",
          description: sanitizeFeeHead(description || ""),
          updatedAt: new Date(),
        },
      };

      const result = await financeIncomesCollection.updateOne(
        { _id: new ObjectId(id) },
        updateDoc,
      );
      if (result.matchedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "আয়ের তথ্য পাওয়া যায়নি।" });
      }

      res.json({
        success: true,
        message: "আয়ের তথ্য সফলভাবে আপডেট করা হয়েছে!",
      });
    } catch (error) {
      console.error("Income update error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে আয়ের তথ্য আপডেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ২.৫. ব্যয় আপডেট করার API
   * Endpoint: PUT /api/finance/expense/:id
   */
  router.put("/api/finance/expense/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res
          .status(400)
          .json({ success: false, message: "অকার্যকর আইডি।" });
      }

      const existingExpense = await financeExpensesCollection.findOne({
        _id: new ObjectId(id),
      });
      if (!existingExpense) {
        return res
          .status(404)
          .json({ success: false, message: "ব্যয়ের তথ্য পাওয়া যায়নি।" });
      }

      if (existingExpense.status === "pending") {
        const authUser = getAuthUser ? await getAuthUser(req) : null;
        if (!hasPendingVouchersAccess(authUser)) {
          return res.status(403).json({
            success: false,
            message:
              "পেন্ডিং ভাউচার এডিট করার অনুমতি শুধুমাত্র অ্যাডমিন বা অনুমোদিত ব্যবহারকারীর রয়েছে।",
          });
        }
      }

      const {
        voucherNo,
        accountNumber,
        receiverName,
        advanceAmount,
        advanceId,
        chequeNo,
        date,
        month,
        items,
        description,
        reimbursement,
      } = req.body;

      if (!date || !month || !Array.isArray(items) || items.length === 0) {
        return res.status(400).json({
          success: false,
          message: "তারিখ, মাস এবং অন্তত একটি ব্যয়ের খাত দেওয়া আবশ্যক।",
        });
      }

      const totalExpense = round2(
        items.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0),
      );

      const previousAdvanceId = existingExpense.advanceId
        ? String(existingExpense.advanceId).trim()
        : "";
      const nextAdvanceId =
        advanceId !== undefined
          ? String(advanceId || "").trim()
          : previousAdvanceId;

      let linkedAdvance = null;
      if (nextAdvanceId) {
        if (!ObjectId.isValid(nextAdvanceId)) {
          return res.status(400).json({
            success: false,
            message: "অকার্যকর অগ্রিম ভাউচার আইডি।",
          });
        }
        linkedAdvance = await financeAdvancesCollection.findOne({
          _id: new ObjectId(nextAdvanceId),
        });
        if (!linkedAdvance) {
          return res.status(404).json({
            success: false,
            message: "নির্বাচিত অগ্রিম রেকর্ডটি পাওয়া যায়নি।",
          });
        }
        if (
          linkedAdvance.status === "settled" &&
          nextAdvanceId !== previousAdvanceId
        ) {
          return res.status(400).json({
            success: false,
            message:
              "ক্লোজ করা অগ্রিম হিসাবের সাথে নতুন করে ভাউচার যুক্ত করা যাবে না।",
          });
        }
      }

      const parsedAdvance = linkedAdvance
        ? round2(linkedAdvance.advanceAmount || 0)
        : round2(parseFloat(advanceAmount) || 0);
      const balance = round2(parsedAdvance - totalExpense);
      const effectiveAccountNumber =
        linkedAdvance?.accountNumber || accountNumber;
      const fundAttribution = resolveFundAttribution(
        effectiveAccountNumber,
        items,
      );

      const updateFields = {
        voucherNo,
        ...fundAttribution,
        receiverName: receiverName || linkedAdvance?.recipientName || "N/A",
        advanceAmount: parsedAdvance,
        advanceId: linkedAdvance ? String(linkedAdvance._id) : null,
        advanceNo: linkedAdvance ? linkedAdvance.advanceNo : null,
        isAdvanceAdjustment: Boolean(linkedAdvance),
        chequeNo: chequeNo || "",
        date,
        month,
        items: items.map((item) => ({
          head: item.head,
          amount: round2(parseFloat(item.amount) || 0),
          accountNumber: item.accountNumber || fundAttribution.accountNumber,
          institutionName: item.institutionName || "",
          shopName: item.shopName || "",
          shopVoucher: item.shopVoucher || "",
        })),
        totalExpense,
        balance,
        description: description || "",
        reimbursement: reimbursement || null,
        updatedAt: new Date(),
      };

      const updateDoc = linkedAdvance
        ? { $set: updateFields }
        : { $set: updateFields, $unset: { advanceSnapshot: "" } };

      const result = await financeExpensesCollection.updateOne(
        { _id: new ObjectId(id) },
        updateDoc,
      );
      if (result.matchedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "ব্যয়ের তথ্য পাওয়া যায়নি।" });
      }

      if (previousAdvanceId && previousAdvanceId !== nextAdvanceId) {
        await recalculateAdvanceTotals(previousAdvanceId);
      }
      if (linkedAdvance) {
        await recalculateAdvanceTotals(linkedAdvance._id);
      }

      const refreshedExpense = await financeExpensesCollection.findOne({
        _id: new ObjectId(id),
      });

      res.json({
        success: true,
        message: "ব্যয়ের তথ্য সফলভাবে আপডেট করা হয়েছে!",
        data: refreshedExpense,
      });
    } catch (error) {
      console.error("Expense update error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে ব্যয়ের তথ্য আপডেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫.১. ক্যাটাগরি তৈরি করার API
   * Endpoint: POST /api/finance/categories
   */
  router.post("/api/finance/categories", async (req, res) => {
    try {
      const { name, presetFee } = req.body;
      if (!name) {
        return res
          .status(400)
          .json({ success: false, message: "খাতের নাম দেওয়া আবশ্যক।" });
      }

      const newCategory = {
        name: sanitizeFeeHead(name),
        presetFee: parseFloat(presetFee) || 0,
        createdAt: new Date(),
      };

      const result = await financeCategoriesCollection.insertOne(newCategory);
      res.status(201).json({
        success: true,
        message: "খাত সফলভাবে তৈরি করা হয়েছে!",
        data: newCategory,
        insertedId: result.insertedId,
      });
    } catch (error) {
      console.error("Category save error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে খাত সংরক্ষণ করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫.২. ক্যাটাগরি তালিকা পাওয়ার API
   * Endpoint: GET /api/finance/categories
   */
  router.get("/api/finance/categories", async (req, res) => {
    try {
      const categories = await financeCategoriesCollection.find({}).toArray();
      const sanitized = categories.map((cat) => ({
        ...cat,
        name: sanitizeFeeHead(cat.name),
      }));
      res.json({ success: true, data: sanitized });
    } catch (error) {
      console.error("Category fetch error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভার থেকে খাতের তালিকা আনতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫.৩. ক্যাটাগরি ডিলিট করার API
   * Endpoint: DELETE /api/finance/categories/:id
   */
  router.delete("/api/finance/categories/:id", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res
          .status(400)
          .json({ success: false, message: "অকার্যকর আইডি।" });
      }

      const result = await financeCategoriesCollection.deleteOne({
        _id: new ObjectId(id),
      });
      if (result.deletedCount === 0) {
        return res
          .status(404)
          .json({ success: false, message: "খাতটি পাওয়া যায়নি।" });
      }

      res.json({ success: true, message: "খাতটি সফলভাবে মুছে ফেলা হয়েছে।" });
    } catch (error) {
      console.error("Category delete error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে খাতটি মুছে ফেলতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৬.১. শিক্ষার্থী ডুয়াল সার্চ API (আইডি, বাংলা/ইংরেজি নাম, অথবা রোল দ্বারা)
   * Endpoint: GET /api/finance/students/search?q=<query>&class=<optional>&limit=15
   */
  router.get("/api/finance/students/search", async (req, res) => {
    try {
      const rawQ = String(req.query.q || "").trim();
      const classFilter = String(req.query.class || "").trim();
      const limitNum = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 15));

      const andClauses = [{ activity: { $nin: ["permanent_inactive", "temporary_inactive"] } }];

      if (classFilter && classFilter !== "all") {
        andClauses.push({
          $or: [
            { "divisionAcademy.active": true, "divisionAcademy.class": classFilter },
            { "divisionPreHifz.active": true, "divisionPreHifz.class": classFilter },
            { "divisionHifz.active": true, "divisionHifz.class": classFilter },
            { "officeUse.recommendedClass": classFilter },
          ],
        });
      }

      if (rawQ) {
        const enQ = bnToEnDigits(rawQ);
        const escapedRaw = rawQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escapedEn = enQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const orClauses = [
          { studentId: { $regex: escapedRaw, $options: "i" } },
          { studentNameBangla: { $regex: escapedRaw, $options: "i" } },
          { studentNameEnglish: { $regex: escapedRaw, $options: "i" } },
          { roll: { $regex: escapedRaw, $options: "i" } },
          { fatherMobile: { $regex: escapedRaw, $options: "i" } },
        ];
        if (escapedEn !== escapedRaw) {
          orClauses.push(
            { studentId: { $regex: escapedEn, $options: "i" } },
            { roll: { $regex: escapedEn, $options: "i" } },
          );
        }
        andClauses.push({ $or: orClauses });
      }

      const students = await studentsCollection
        .find({ $and: andClauses })
        .sort({ studentId: 1 })
        .limit(limitNum)
        .toArray();

      res.json({
        success: true,
        data: students.map((s) => extractStudentProfile(s)),
      });
    } catch (error) {
      console.error("Student search error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষার্থী খুঁজতে সার্ভার ত্রুটি হয়েছে।",
      });
    }
  });

  /**
   * ৬.২. শিক্ষার্থীর সম্পূর্ণ আর্থিক লেজার, বকেয়া ও পেমেন্ট হিস্টোরি API
   * Endpoint: GET /api/finance/students/:studentId/ledger?date=YYYY-MM-DD
   */
  router.get("/api/finance/students/:studentId/ledger", async (req, res) => {
    try {
      const cleanId = bnToEnDigits(String(req.params.studentId || "").trim());
      const referenceDate = String(req.query.date || "").trim() || getTodayDhakaDateStr();

      const student = await studentsCollection.findOne({
        $or: [
          { studentId: cleanId },
          { studentId: String(req.params.studentId || "").trim() },
        ],
      });

      if (!student) {
        return res
          .status(404)
          .json({ success: false, message: "শিক্ষার্থী পাওয়া যায়নি।" });
      }

      const studentIdStr = String(student.studentId || cleanId);
      const escapedId = studentIdStr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      const [incomes, dbCategories, studentDueVouchers] = await Promise.all([
        financeIncomesCollection
          .find({
            $or: [
              { studentId: studentIdStr },
              { payerName: { $regex: `/\\s*${escapedId}$`, $options: "i" } },
            ],
          })
          .sort({ date: -1, createdAt: -1 })
          .toArray(),
        financeCategoriesCollection.find({}).toArray(),
        financeDueVouchersCollection
          ? financeDueVouchersCollection
              .find({
                studentId: studentIdStr,
                status: { $in: ["unpaid", "collected"] },
              })
              .sort({ createdAt: -1 })
              .toArray()
          : Promise.resolve([]),
      ]);

      const ledger = buildStudentLedger(
        student,
        incomes,
        dbCategories,
        referenceDate,
        studentDueVouchers,
      );
      res.json({ success: true, data: ledger });
    } catch (error) {
      console.error("Student ledger error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষার্থীর বকেয়া ও লেনদেন ইতিহাস আনতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৬.৩. শ্রেণি ও অনুসন্ধান ভিত্তিক বকেয়া শিক্ষার্থীদের তালিকা API (Due Voucher Tab)
   * Endpoint: GET /api/finance/dues?class=<optional>&search=<optional>&date=YYYY-MM-DD&onlyWithDue=true
   */
  router.get("/api/finance/dues", async (req, res) => {
    try {
      const classFilter = String(req.query.class || "").trim();
      const rawSearch = String(req.query.search || "").trim();
      const referenceDate = String(req.query.date || "").trim() || getTodayDhakaDateStr();
      const onlyWithDue = req.query.onlyWithDue !== "false";

      const andClauses = [{ activity: { $nin: ["permanent_inactive", "temporary_inactive"] } }];

      if (classFilter && classFilter !== "all") {
        andClauses.push({
          $or: [
            { "divisionAcademy.active": true, "divisionAcademy.class": classFilter },
            { "divisionPreHifz.active": true, "divisionPreHifz.class": classFilter },
            { "divisionHifz.active": true, "divisionHifz.class": classFilter },
            { "officeUse.recommendedClass": classFilter },
          ],
        });
      }

      if (rawSearch) {
        const enQ = bnToEnDigits(rawSearch);
        const escapedRaw = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escapedEn = enQ.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const orClauses = [
          { studentId: { $regex: escapedRaw, $options: "i" } },
          { studentNameBangla: { $regex: escapedRaw, $options: "i" } },
          { studentNameEnglish: { $regex: escapedRaw, $options: "i" } },
          { roll: { $regex: escapedRaw, $options: "i" } },
        ];
        if (escapedEn !== escapedRaw) {
          orClauses.push(
            { studentId: { $regex: escapedEn, $options: "i" } },
            { roll: { $regex: escapedEn, $options: "i" } },
          );
        }
        andClauses.push({ $or: orClauses });
      }

      const [students, dbCategories] = await Promise.all([
        studentsCollection
          .find({ $and: andClauses })
          .sort({ studentId: 1 })
          .limit(200)
          .toArray(),
        financeCategoriesCollection.find({}).toArray(),
      ]);

      const studentIds = students
        .map((s) => String(s.studentId || "").trim())
        .filter(Boolean);

      const [allStudentIncomes, allStudentDueVouchers] = await Promise.all([
        studentIds.length > 0
          ? financeIncomesCollection
              .find({
                $or: [
                  { studentId: { $in: studentIds } },
                  { payerType: "student" },
                  { payerType: "parent" },
                ],
                status: { $ne: "rejected" },
              })
              .toArray()
          : Promise.resolve([]),
        studentIds.length > 0 && financeDueVouchersCollection
          ? financeDueVouchersCollection
              .find({
                studentId: { $in: studentIds },
                status: { $in: ["unpaid", "collected"] },
              })
              .sort({ createdAt: -1 })
              .toArray()
          : Promise.resolve([]),
      ]);

      const incomesByStudentId = new Map();
      for (const tx of allStudentIncomes) {
        let sid = String(tx.studentId || "").trim();
        if (!sid && tx.payerName && tx.payerName.includes(" / ")) {
          sid = String(tx.payerName.split(" / ").pop() || "").trim();
        }
        if (!sid) continue;
        if (!incomesByStudentId.has(sid)) {
          incomesByStudentId.set(sid, []);
        }
        incomesByStudentId.get(sid).push(tx);
      }

      const dueVouchersByStudentId = new Map();
      for (const dv of allStudentDueVouchers) {
        const sid = String(dv.studentId || "").trim();
        if (!sid) continue;
        if (!dueVouchersByStudentId.has(sid)) {
          dueVouchersByStudentId.set(sid, []);
        }
        dueVouchersByStudentId.get(sid).push(dv);
      }

      const ledgers = students
        .map((s) => {
          const sid = String(s.studentId || "").trim();
          const studentIncomes = incomesByStudentId.get(sid) || [];
          const studentDueVouchers = dueVouchersByStudentId.get(sid) || [];
          return buildStudentLedger(
            s,
            studentIncomes,
            dbCategories,
            referenceDate,
            studentDueVouchers,
          );
        })
        .filter((l) =>
          onlyWithDue
            ? l.summary.netPayable > 0 || l.summary.currentDue > 0
            : true,
        );

      res.json({
        success: true,
        referenceDate,
        total: ledgers.length,
        data: ledgers,
      });
    } catch (error) {
      console.error("Finance dues list error:", error);
      res.status(500).json({
        success: false,
        message: "বকেয়া তালিকা লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৬.৪. বকেয়া ভাউচার (Due Voucher) সংরক্ষণ, তালিকা, আপডেট ও বাতিল API
   * Endpoints:
   *  - GET    /api/finance/due-vouchers
   *  - POST   /api/finance/due-vouchers
   *  - PUT    /api/finance/due-vouchers/:id
   *  - DELETE /api/finance/due-vouchers/:id
   */
  const normalizeDueVoucherBody = (body = {}) => {
    const rawItems = Array.isArray(body.items) ? body.items : [];
    const items = rawItems
      .map((item, idx) => {
        const amount = round2(Math.max(0, parseFloat(item?.amount) || 0));
        const defaultAmount = round2(
          Math.max(0, parseFloat(item?.defaultAmount ?? item?.amount) || 0),
        );
        const basePaidAmount = round2(
          Math.max(0, parseFloat(item?.basePaidAmount) || 0),
        );
        const category = ["monthly", "session", "optional", "custom"].includes(
          item?.category,
        )
          ? item.category
          : "custom";
        return {
          key: String(item?.key || `${category}-${idx}`),
          category,
          ...(item?.month ? { month: String(item.month).trim() } : {}),
          head: sanitizeFeeHead(item?.head || item?.label || "বকেয়া ফি"),
          label: sanitizeFeeHead(item?.label || item?.head || "বকেয়া ফি"),
          detail: sanitizeFeeHead(item?.detail || ""),
          defaultAmount,
          basePaidAmount,
          amount,
        };
      })
      .filter((it) => it.label && (it.amount > 0 || it.category === "monthly" || it.category === "session"));

    const subtotal = round2(items.reduce((sum, it) => sum + it.amount, 0));
    const lateFee = round2(Math.max(0, parseFloat(body.lateFee) || 0));
    const grossAmount = round2(subtotal + lateFee);
    const rawDiscount = round2(
      Math.max(0, parseFloat(body.discountAmount ?? body.discount) || 0),
    );
    const discountAmount = round2(Math.min(grossAmount, rawDiscount));
    const netAmount = round2(Math.max(0, grossAmount - discountAmount));

    const monthOverrides = {};
    let sessionFeeOverride = null;
    for (const it of items) {
      if (it.category === "monthly" && it.month && /^\d{4}-\d{2}$/.test(it.month)) {
        monthOverrides[it.month] = {
          editedDueAmount: it.amount,
          defaultDueAmount: it.defaultAmount,
          basePaidAmount: it.basePaidAmount,
          effectiveExpected: round2(it.basePaidAmount + it.amount),
        };
      } else if (it.category === "session") {
        sessionFeeOverride = {
          editedDueAmount: it.amount,
          defaultDueAmount: it.defaultAmount,
          basePaidAmount: it.basePaidAmount,
          effectiveExpected: round2(it.basePaidAmount + it.amount),
          sessionYear: String(body.activeSessionYear || "").trim(),
        };
      }
    }

    const selectedMonths = Array.isArray(body.selectedMonths)
      ? body.selectedMonths.map((m) => String(m).trim()).filter((m) => /^\d{4}-\d{2}$/.test(m))
      : Object.keys(monthOverrides);

    return {
      items,
      selectedMonths,
      monthOverrides,
      sessionFeeOverride,
      includeSessionFee: Boolean(body.includeSessionFee || sessionFeeOverride),
      subtotal,
      lateFee,
      grossAmount,
      discountAmount,
      netAmount,
      issueDate: String(body.issueDate || getTodayDhakaDateStr()).trim(),
      lastPaymentDate: String(body.lastPaymentDate || "").trim(),
      activeSessionYear: String(body.activeSessionYear || "").trim(),
      guardianNote: sanitizeFeeHead(body.guardianNote || ""),
    };
  };

  router.get("/api/finance/due-vouchers", async (req, res) => {
    try {
      if (!financeDueVouchersCollection) {
        return res.json({ success: true, data: [] });
      }
      const query = {};
      if (req.query.studentId) {
        query.studentId = bnToEnDigits(String(req.query.studentId).trim());
      }
      if (req.query.status && req.query.status !== "all") {
        query.status = String(req.query.status).trim();
      }
      const list = await financeDueVouchersCollection
        .find(query)
        .sort({ updatedAt: -1, createdAt: -1 })
        .limit(200)
        .toArray();
      res.json({ success: true, data: list });
    } catch (error) {
      console.error("Fetch due vouchers error:", error);
      res.status(500).json({
        success: false,
        message: "বকেয়া ভাউচার তালিকা আনতে সমস্যা হয়েছে।",
      });
    }
  });

  router.post("/api/finance/due-vouchers", async (req, res) => {
    try {
      if (!financeDueVouchersCollection) {
        return res.status(500).json({
          success: false,
          message: "বকেয়া ভাউচার কালেকশন কনফিগার করা নেই।",
        });
      }

      const studentId = bnToEnDigits(
        String(req.body?.studentId || req.body?.student?.studentId || "").trim(),
      );
      if (!studentId) {
        return res.status(400).json({
          success: false,
          message: "শিক্ষার্থীর আইডি প্রদান করা আবশ্যক।",
        });
      }

      const normalized = normalizeDueVoucherBody(req.body);
      if (normalized.items.length === 0 && normalized.lateFee <= 0) {
        return res.status(400).json({
          success: false,
          message: "কমপক্ষে একটি বকেয়া খাত নির্বাচন করা আবশ্যক।",
        });
      }

      const authUser = getAuthUser ? await getAuthUser(req) : null;
      const compactDate = normalized.issueDate.replace(/-/g, "").slice(2) || "000000";
      let voucherNo = String(req.body?.voucherNo || "").trim() || `DUE-${compactDate}-${studentId}`;

      // Ensure unique voucherNo if same-day re-created after superseded/collected
      const existingSameNo = await financeDueVouchersCollection.findOne({ voucherNo });
      if (existingSameNo) {
        const suffix = String(Date.now()).slice(-4);
        voucherNo = `DUE-${compactDate}-${studentId}-${suffix}`;
      }

      // Supersede any previous active unpaid due voucher for this student (zero double-counting)
      await financeDueVouchersCollection.updateMany(
        { studentId, status: "unpaid" },
        { $set: { status: "superseded", updatedAt: new Date() } },
      );

      const studentObj = req.body?.student || {};
      const now = new Date();
      const doc = {
        voucherNo,
        studentId,
        studentName: String(studentObj.name || req.body?.studentName || "N/A").trim(),
        className: String(studentObj.className || req.body?.className || "N/A").trim(),
        roll: String(studentObj.roll || req.body?.roll || "").trim(),
        residentialType: String(studentObj.residentialType || "অনাবাসিক").trim(),
        fatherName: String(studentObj.fatherName || "").trim(),
        fatherMobile: String(studentObj.fatherMobile || "").trim(),
        ...normalized,
        status: "unpaid",
        linkedIncomeId: null,
        linkedReceiptNo: "",
        collectedAt: null,
        createdBy: authUser?.email || req.headers["x-user-email"] || "",
        createdAt: now,
        updatedAt: now,
      };

      const insertRes = await financeDueVouchersCollection.insertOne(doc);
      res.status(201).json({
        success: true,
        message: "বকেয়া ভাউচার সফলভাবে সংরক্ষণ করা হয়েছে!",
        insertedId: insertRes.insertedId,
        data: { ...doc, _id: insertRes.insertedId },
      });
    } catch (error) {
      console.error("Save due voucher error:", error);
      res.status(500).json({
        success: false,
        message: "বকেয়া ভাউচার সংরক্ষণ করতে সমস্যা হয়েছে।",
      });
    }
  });

  router.put("/api/finance/due-vouchers/:id", async (req, res) => {
    try {
      if (!financeDueVouchersCollection) {
        return res.status(500).json({
          success: false,
          message: "বকেয়া ভাউচার কালেকশন কনফিগার করা নেই।",
        });
      }
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ success: false, message: "অকার্যকর ভাউচার আইডি।" });
      }

      const existing = await financeDueVouchersCollection.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        return res.status(404).json({ success: false, message: "বকেয়া ভাউচার পাওয়া যায়নি।" });
      }
      if (existing.status === "collected") {
        return res.status(400).json({
          success: false,
          message: "ইতিমধ্যে আদায়কৃত বকেয়া ভাউচার পরিবর্তন করা যাবে না।",
        });
      }

      const normalized = normalizeDueVoucherBody(req.body);
      if (normalized.items.length === 0 && normalized.lateFee <= 0) {
        return res.status(400).json({
          success: false,
          message: "কমপক্ষে একটি বকেয়া খাত নির্বাচন করা আবশ্যক।",
        });
      }

      const now = new Date();
      await financeDueVouchersCollection.updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            ...normalized,
            updatedAt: now,
          },
        },
      );

      const updated = await financeDueVouchersCollection.findOne({ _id: new ObjectId(id) });
      res.json({
        success: true,
        message: "বকেয়া ভাউচার সফলভাবে আপডেট করা হয়েছে!",
        data: updated,
      });
    } catch (error) {
      console.error("Update due voucher error:", error);
      res.status(500).json({
        success: false,
        message: "বকেয়া ভাউচার আপডেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  router.delete("/api/finance/due-vouchers/:id", async (req, res) => {
    try {
      if (!financeDueVouchersCollection) {
        return res.status(500).json({
          success: false,
          message: "বকেয়া ভাউচার কালেকশন কনফিগার করা নেই।",
        });
      }
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({ success: false, message: "অকার্যকর ভাউচার আইডি।" });
      }
      const existing = await financeDueVouchersCollection.findOne({ _id: new ObjectId(id) });
      if (!existing) {
        return res.status(404).json({ success: false, message: "বকেয়া ভাউচার পাওয়া যায়নি।" });
      }
      if (existing.status === "collected") {
        return res.status(400).json({
          success: false,
          message: "আদায়কৃত বকেয়া ভাউচার মুছে ফেলা যাবে না।",
        });
      }
      await financeDueVouchersCollection.deleteOne({ _id: new ObjectId(id) });
      res.json({
        success: true,
        message: "সংরক্ষিত বকেয়া ভাউচার বাতিল করা হয়েছে এবং ডিফল্ট হার পুনরুদ্ধার হয়েছে।",
      });
    } catch (error) {
      console.error("Delete due voucher error:", error);
      res.status(500).json({
        success: false,
        message: "বকেয়া ভাউচার বাতিল করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৬. স্টুডেন্ট আইডি দিয়ে খোঁজ করার API (Backwards Compatible)
   * Endpoint: GET /api/finance/students/:studentId
   */
  router.get("/api/finance/students/:studentId", async (req, res) => {
    try {
      const cleanId = bnToEnDigits(String(req.params.studentId || "").trim());
      const student = await studentsCollection.findOne({
        $or: [
          { studentId: cleanId },
          { studentId: String(req.params.studentId || "").trim() },
        ],
      });
      if (!student) {
        return res
          .status(404)
          .json({ success: false, message: "শিক্ষার্থী পাওয়া যায়নি।" });
      }

      const profile = extractStudentProfile(student);
      res.json({ success: true, data: profile });
    } catch (error) {
      console.error("Student fetch error:", error);
      res
        .status(500)
        .json({ success: false, message: "সার্ভারে সমস্যা হয়েছে।" });
    }
  });

  /**
   * ৭. সম্পূর্ণ মাসিক হিসাব-নিকাশ রিপোর্ট API (Server-Aggregated Ledger for MonthlyReport.jsx)
   * Endpoint: GET /api/finance/monthly-report?month=YYYY-MM&accountNumber=all|...
   */
  router.get("/api/finance/monthly-report", async (req, res) => {
    try {
      const { month, accountNumber } = req.query;
      const selectedAcc =
        accountNumber && accountNumber !== "all"
          ? String(accountNumber).trim()
          : "all";
      const targetMonth =
        month && /^\d{4}-\d{2}$/.test(String(month).trim())
          ? String(month).trim()
          : new Date().toISOString().slice(0, 7);

      const allFunds = await initializeFinanceFundsAndIndexes();
      const targetFunds =
        selectedAcc === "all"
          ? allFunds
          : allFunds.filter((f) => f.accountNumber === selectedAcc);

      const baseMatch = { month: targetMonth, status: { $ne: "pending" } };
      if (selectedAcc !== "all") baseMatch.accountNumber = selectedAcc;

      const [incomes, expenses, incomeByHead, expenseByHead, monthAdvanceOutflow] =
        await Promise.all([
          financeIncomesCollection
            .find(baseMatch)
            .sort({ date: 1, createdAt: 1 })
            .toArray(),
          financeExpensesCollection
            .find(baseMatch)
            .sort({ date: 1, createdAt: 1 })
            .toArray(),
          financeIncomesCollection
            .aggregate([
              { $match: baseMatch },
              { $unwind: "$items" },
              {
                $group: {
                  _id: "$items.head",
                  total: { $sum: "$items.amount" },
                  count: { $sum: 1 },
                },
              },
              { $sort: { total: -1 } },
            ])
            .toArray(),
          financeExpensesCollection
            .aggregate([
              { $match: baseMatch },
              { $unwind: "$items" },
              {
                $group: {
                  _id: "$items.head",
                  total: { $sum: "$items.amount" },
                  count: { $sum: 1 },
                },
              },
              { $sort: { total: -1 } },
            ])
            .toArray(),
          getAdvanceCashOutflowByFund(targetMonth, selectedAcc),
        ]);

      const totalIncome = round2(
        incomes.reduce((acc, i) => acc + (Number(i.totalIncome) || 0), 0),
      );
      const directExpenseTotal = round2(
        expenses
          .filter((e) => !e.advanceId)
          .reduce((acc, e) => acc + (Number(e.totalExpense) || 0), 0),
      );
      const categoryExpenseTotal = round2(
        expenses.reduce((acc, e) => acc + (Number(e.totalExpense) || 0), 0),
      );
      const advanceNetCashOutflow = round2(monthAdvanceOutflow.total || 0);
      const totalExpense = round2(directExpenseTotal + advanceNetCashOutflow);

      // Compute rolling opening balance across target funds (direct expenses + net advance cash flow)
      let openingBalance = 0;
      for (const fund of targetFunds) {
        const anchorMonth = fund.openingMonth || FINANCE_OPENING_MONTH;
        const seed = round2(fund.openingBalance);
        if (targetMonth >= anchorMonth) {
          let priorNet = 0;
          if (targetMonth > anchorMonth) {
            const priorMonthCond = { $gte: anchorMonth, $lt: targetMonth };
            const [pInc, pExp, pAdvOut] = await Promise.all([
              financeIncomesCollection
                .aggregate([
                  {
                    $match: {
                      accountNumber: fund.accountNumber,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    },
                  },
                  { $group: { _id: null, total: { $sum: "$totalIncome" } } },
                ])
                .toArray(),
              financeExpensesCollection
                .aggregate([
                  {
                    $match: buildDirectExpenseFilter({
                      accountNumber: fund.accountNumber,
                      status: { $ne: "pending" },
                      month: priorMonthCond,
                    }),
                  },
                  { $group: { _id: null, total: { $sum: "$totalExpense" } } },
                ])
                .toArray(),
              getAdvanceCashOutflowByFund(priorMonthCond, fund.accountNumber),
            ]);
            priorNet = round2(
              (pInc[0]?.total || 0) -
                ((pExp[0]?.total || 0) +
                  (pAdvOut.byFund[fund.accountNumber] || 0)),
            );
          }
          openingBalance = round2(openingBalance + seed + priorNet);
        } else {
          const priorMonthCond = { $lt: targetMonth };
          const [pInc, pExp, pAdvOut] = await Promise.all([
            financeIncomesCollection
              .aggregate([
                {
                  $match: {
                    accountNumber: fund.accountNumber,
                    status: { $ne: "pending" },
                    month: priorMonthCond,
                  },
                },
                { $group: { _id: null, total: { $sum: "$totalIncome" } } },
              ])
              .toArray(),
            financeExpensesCollection
              .aggregate([
                {
                  $match: buildDirectExpenseFilter({
                    accountNumber: fund.accountNumber,
                    status: { $ne: "pending" },
                    month: priorMonthCond,
                  }),
                },
                { $group: { _id: null, total: { $sum: "$totalExpense" } } },
              ])
              .toArray(),
            getAdvanceCashOutflowByFund(priorMonthCond, fund.accountNumber),
          ]);
          openingBalance = round2(
            openingBalance +
              (pInc[0]?.total || 0) -
              ((pExp[0]?.total || 0) +
                (pAdvOut.byFund[fund.accountNumber] || 0)),
          );
        }
      }

      const usableFund = round2(openingBalance + totalIncome);
      const closingBalance = round2(usableFund - totalExpense);

      res.status(200).json({
        success: true,
        data: {
          month: targetMonth,
          accountNumber: selectedAcc,
          openingBalance,
          totalIncome,
          usableFund,
          totalExpense,
          directExpenseTotal,
          advanceNetCashOutflow,
          categoryExpenseTotal,
          closingBalance,
          incomeCount: incomes.length,
          expenseCount: expenses.length,
          incomeByHead,
          expenseByHead,
          incomes,
          expenses,
          funds: allFunds,
        },
      });
    } catch (error) {
      console.error("Finance Monthly Report API Error:", error);
      res.status(500).json({
        success: false,
        message: "মাসিক হিসাব রিপোর্ট প্রস্তুত করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * ৮.১. অগ্রিম (Advances) তালিকা ও সংযুক্ত ব্যয় ভাউচার পাওয়ার API
   * Endpoint: GET /api/finance/advances?status=active|settled|all&search=&accountNumber=
   */
  router.get("/api/finance/advances", async (req, res) => {
    try {
      if (!financeAdvancesCollection) {
        return res.json({ success: true, data: [], summary: {} });
      }

      const statusParam = String(req.query.status || "all").trim().toLowerCase();
      const rawSearch = String(req.query.search || "").trim();
      const accountNumber = String(req.query.accountNumber || "").trim();

      const filter = {};
      if (statusParam === "active" || statusParam === "settled") {
        filter.status = statusParam;
      }
      if (accountNumber && accountNumber !== "all") {
        filter.accountNumber = accountNumber;
      }
      if (rawSearch) {
        const escaped = rawSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regex = { $regex: escaped, $options: "i" };
        filter.$or = [
          { advanceNo: regex },
          { recipientName: regex },
          { recipientRole: regex },
          { phone: regex },
          { purpose: regex },
          { fundNameBn: regex },
          { accountNumber: regex },
        ];
      }

      const advances = await financeAdvancesCollection
        .find(filter)
        .sort({ issueDate: -1, createdAt: -1 })
        .toArray();

      const advanceIds = advances.map((a) => String(a._id));
      const allLinkedVouchers =
        advanceIds.length > 0
          ? await financeExpensesCollection
              .find({
                advanceId: { $in: advanceIds },
                status: { $ne: "rejected" },
              })
              .sort({ date: 1, createdAt: 1, _id: 1 })
              .toArray()
          : [];

      const vouchersByAdvance = new Map();
      for (const v of allLinkedVouchers) {
        const key = String(v.advanceId);
        if (!vouchersByAdvance.has(key)) vouchersByAdvance.set(key, []);
        vouchersByAdvance.get(key).push(v);
      }

      const enriched = advances.map((adv) => {
        const linkedVouchers = vouchersByAdvance.get(String(adv._id)) || [];
        return {
          ...adv,
          linkedVoucherCount: linkedVouchers.length,
          linkedVouchers,
        };
      });

      const activeList = enriched.filter((a) => a.status === "active");
      const settledList = enriched.filter((a) => a.status === "settled");

      res.status(200).json({
        success: true,
        data: enriched,
        summary: {
          totalCount: enriched.length,
          activeCount: activeList.length,
          settledCount: settledList.length,
          totalActiveAdvance: round2(
            activeList.reduce((s, a) => s + (Number(a.advanceAmount) || 0), 0),
          ),
          totalActiveAdjusted: round2(
            activeList.reduce((s, a) => s + (Number(a.adjustedAmount) || 0), 0),
          ),
          totalActiveRemaining: round2(
            activeList.reduce(
              (s, a) => s + (Number(a.remainingBalance) || 0),
              0,
            ),
          ),
        },
      });
    } catch (error) {
      console.error("Finance advances list error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভার থেকে অগ্রিম হিসাবের তালিকা আনতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৮.২. নতুন অগ্রিম (Advance) প্রদান ও ইউনিক ADB-ddmmyy001 ভাউচার তৈরির API
   * Endpoint: POST /api/finance/advances
   */
  router.post("/api/finance/advances", async (req, res) => {
    try {
      const {
        recipientName,
        recipientRole,
        phone,
        accountNumber,
        purpose,
        issueDate,
        paymentMethod,
        advanceAmount,
        notes,
      } = req.body;

      const cleanRecipient = String(recipientName || "").trim();
      const parsedAmount = round2(parseFloat(advanceAmount) || 0);
      const cleanIssueDate =
        typeof issueDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(issueDate.trim())
          ? issueDate.trim()
          : getTodayDhakaDateStr();

      if (!cleanRecipient) {
        return res.status(400).json({
          success: false,
          message: "অগ্রিম প্রাপকের নাম প্রদান করা আবশ্যক।",
        });
      }
      if (parsedAmount <= 0) {
        return res.status(400).json({
          success: false,
          message: "অগ্রিম প্রদানের পরিমাণ শূন্যের চেয়ে বেশি হতে হবে।",
        });
      }

      const fundAttribution = resolveFundAttribution(accountNumber, []);
      const issueMonth = cleanIssueDate.slice(0, 7);

      let insertedAdvance = null;
      let lastErr = null;
      for (let retry = 0; retry < 3; retry++) {
        try {
          const advanceNo = await generateAdvanceNo(cleanIssueDate);
          const doc = {
            advanceNo,
            recipientName: cleanRecipient,
            recipientRole: String(recipientRole || "").trim(),
            phone: String(phone || "").trim(),
            ...fundAttribution,
            purpose: String(purpose || "").trim(),
            issueDate: cleanIssueDate,
            issueMonth,
            paymentMethod: String(paymentMethod || "Cash").trim(),
            advanceAmount: parsedAmount,
            adjustedAmount: 0,
            returnedAmount: 0,
            extraPaidAmount: 0,
            remainingBalance: parsedAmount,
            linkedVoucherCount: 0,
            status: "active",
            notes: String(notes || "").trim(),
            createdAt: new Date(),
            updatedAt: new Date(),
          };
          const result = await financeAdvancesCollection.insertOne(doc);
          insertedAdvance = {
            ...doc,
            _id: result.insertedId,
            linkedVouchers: [],
          };
          break;
        } catch (err) {
          if (err?.code === 11000) {
            lastErr = err;
            continue;
          }
          throw err;
        }
      }

      if (!insertedAdvance) {
        throw lastErr || new Error("অগ্রিম ভাউচার সংরক্ষণে ব্যর্থ।");
      }

      res.status(201).json({
        success: true,
        message: `অগ্রিম ভাউচার (${insertedAdvance.advanceNo}) সফলভাবে ইস্যু করা হয়েছে!`,
        insertedId: insertedAdvance._id,
        data: insertedAdvance,
      });
    } catch (error) {
      console.error("Create finance advance error:", error);
      res.status(500).json({
        success: false,
        message: "অগ্রিম প্রদান সংরক্ষণ করতে সার্ভার ত্রুটি হয়েছে।",
      });
    }
  });

  /**
   * ৮.৩. অগ্রিম চূড়ান্ত সমন্বয় ও ক্লোজ করার API
   * Endpoint: POST /api/finance/advances/:id/settle
   */
  router.post("/api/finance/advances/:id/settle", async (req, res) => {
    try {
      const { id } = req.params;
      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অকার্যকর অগ্রিম আইডি।",
        });
      }

      const refreshed = await recalculateAdvanceTotals(id);
      if (!refreshed) {
        return res.status(404).json({
          success: false,
          message: "অগ্রিম রেকর্ডটি পাওয়া যায়নি।",
        });
      }

      if (refreshed.status === "settled") {
        return res.status(400).json({
          success: false,
          message: "এই অগ্রিম হিসাবটি ইতিমধ্যে সমন্বয় ও ক্লোজ করা হয়েছে।",
        });
      }

      const totalAdvance = round2(refreshed.advanceAmount || 0);
      const adjustedAmount = round2(refreshed.adjustedAmount || 0);
      const rawDiff = round2(totalAdvance - adjustedAmount);

      let returnedAmount = 0;
      let extraPaidAmount = 0;
      let settlementType = "exact_match";

      if (rawDiff > 0) {
        returnedAmount = rawDiff;
        settlementType = "cash_returned";
      } else if (rawDiff < 0) {
        extraPaidAmount = round2(Math.abs(rawDiff));
        settlementType = "extra_reimbursed";
      }

      const cleanSettledDate =
        typeof req.body?.settledDate === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(req.body.settledDate.trim())
          ? req.body.settledDate.trim()
          : getTodayDhakaDateStr();
      const settledMonth = cleanSettledDate.slice(0, 7);
      const settlementNote = String(req.body?.settlementNote || "").trim();

      await financeAdvancesCollection.updateOne(
        { _id: new ObjectId(id) },
        {
          $set: {
            status: "settled",
            adjustedAmount,
            returnedAmount,
            extraPaidAmount,
            remainingBalance: 0,
            settlementType,
            settledDate: cleanSettledDate,
            settledMonth,
            settlementNote,
            settledAt: new Date(),
            updatedAt: new Date(),
          },
        },
      );

      const finalAdvance = await financeAdvancesCollection.findOne({
        _id: new ObjectId(id),
      });

      res.status(200).json({
        success: true,
        message: `অগ্রিম (${finalAdvance.advanceNo}) সফলভাবে চূড়ান্ত সমন্বয় ও ক্লোজ করা হয়েছে!`,
        data: {
          ...finalAdvance,
          linkedVouchers: refreshed.linkedVouchers || [],
        },
      });
    } catch (error) {
      console.error("Settle finance advance error:", error);
      res.status(500).json({
        success: false,
        message: "অগ্রিম সমন্বয় ও ক্লোজ করতে সার্ভার ত্রুটি হয়েছে।",
      });
    }
  });

  /**
   * ৯.১. পেন্ডিং ভাউচার / রসিদ তালিকা পাওয়ার আলাদা সুরক্ষিত API
   * (অ্যাডমিন বা finance_pending_vouchers পারমিশনধারী)
   * Endpoint: GET /api/finance/pending-vouchers?type=all|income|expense&search=
   */
  router.get(
    "/api/finance/pending-vouchers",
    pendingVouchersGuard,
    async (req, res) => {
      try {
        const type = String(req.query.type || "all").trim().toLowerCase();
        const rawSearch = String(req.query.search || "").trim();
        const escaped = rawSearch
          ? rawSearch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          : "";
        const regex = escaped ? { $regex: escaped, $options: "i" } : null;

        const incomeFilter = { status: "pending" };
        const expenseFilter = { status: "pending" };

        if (regex) {
          incomeFilter.$or = [
            { receiptNo: regex },
            { payerName: regex },
            { description: regex },
            { "items.head": regex },
            { fundNameBn: regex },
          ];
          expenseFilter.$or = [
            { voucherNo: regex },
            { advanceNo: regex },
            { receiverName: regex },
            { chequeNo: regex },
            { description: regex },
            { "items.head": regex },
            { fundNameBn: regex },
          ];
        }

        const [incomes, expenses] = await Promise.all([
          type === "expense"
            ? Promise.resolve([])
            : financeIncomesCollection
                .find(incomeFilter)
                .sort({ date: -1, createdAt: -1 })
                .limit(1000)
                .toArray(),
          type === "income"
            ? Promise.resolve([])
            : financeExpensesCollection
                .find(expenseFilter)
                .sort({ date: -1, createdAt: -1 })
                .limit(1000)
                .toArray(),
        ]);

        const normalizeTx = (tx, txType) => {
          const sanitizedItems = Array.isArray(tx.items)
            ? tx.items.map((it) => ({ ...it, head: sanitizeFeeHead(it.head) }))
            : [];
          const baseTx = {
            ...tx,
            items: sanitizedItems,
            description: sanitizeFeeHead(tx.description || ""),
            type: txType,
          };
          if (baseTx.accountNumber && baseTx.fundName) return baseTx;
          return {
            ...baseTx,
            ...resolveFundAttribution(baseTx.accountNumber, sanitizedItems),
          };
        };

        const merged = [
          ...incomes.map((i) => normalizeTx(i, "income")),
          ...expenses.map((e) => normalizeTx(e, "expense")),
        ].sort((a, b) => {
          const dateDiff = String(b.date || "").localeCompare(
            String(a.date || ""),
          );
          if (dateDiff !== 0) return dateDiff;
          return (
            new Date(b.createdAt || 0).getTime() -
            new Date(a.createdAt || 0).getTime()
          );
        });

        res.status(200).json({
          success: true,
          totalCount: merged.length,
          incomeCount: incomes.length,
          expenseCount: expenses.length,
          data: merged,
        });
      } catch (error) {
        console.error("GET /api/finance/pending-vouchers error:", error);
        res.status(500).json({
          success: false,
          message: "পেন্ডিং ভাউচারের তালিকা আনতে সার্ভার ত্রুটি হয়েছে।",
        });
      }
    },
  );

  /**
   * ৯.২. হাজিরা ভিত্তিক শিক্ষকদের বেতন কর্তনযোগ্য দিন (Salary Deduction Days Only — NO Currency/Taka)
   * (অ্যাডমিন বা finance_salary_deduction পারমিশনধারী)
   * Endpoint: GET /api/finance/salary-deduction?month=MM&year=YYYY&type=all|residential|non-residential|hifz&search=
   */
  router.get(
    "/api/finance/salary-deduction",
    salaryDeductionGuard,
    async (req, res) => {
      try {
        const dhakaNow = getDhakaTime();
        const yearNum =
          parseInt(String(req.query.year || "").trim(), 10) || dhakaNow.year;
        const monthNum =
          parseInt(String(req.query.month || "").trim(), 10) || dhakaNow.month;
        const safeMonth = Math.min(12, Math.max(1, monthNum));
        const monthStr = `${yearNum}-${String(safeMonth).padStart(2, "0")}`;
        const daysInMonth = getDaysInMonth(yearNum, safeMonth);
        const todayStr = dhakaNow.dateStr;

        const typeFilter = String(req.query.type || "all")
          .trim()
          .toLowerCase();
        const roleTypeFilter = String(req.query.roleType || "teachers")
          .trim()
          .toLowerCase();
        const includeTeachers =
          roleTypeFilter === "teachers" ||
          roleTypeFilter === "teacher" ||
          roleTypeFilter === "all";
        const includeStaff =
          roleTypeFilter === "staff" ||
          roleTypeFilter === "staffs" ||
          roleTypeFilter === "all";
        const searchQ = String(req.query.search || "").trim().toLowerCase();

        const normalizeTeacherDesignation = (raw = "") => {
          const d = String(raw || "").trim();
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
        };

        const formatTeacherId = (idx, doc) => {
          const customId = String(doc?.teacherId || doc?.idNo || "").trim();
          if (customId && !/^[a-f\d]{24}$/i.test(customId)) return customId;
          return `${institutionConfig.name.short}-T-${String(idx + 1).padStart(3, "0")}`;
        };

        const [
          teachersProfiles,
          teacherUsers,
          offDaysMap,
          attendanceLogs,
          leaveRecords,
        ] = await Promise.all([
          teachersCollection
            ? teachersCollection
                .find({})
                .sort({ order: 1, priority: 1, createdAt: 1 })
                .toArray()
                .catch(() => [])
            : Promise.resolve([]),
          usersCollection
            ? usersCollection
                .find({
                  $or: [
                    { role: { $regex: /(teacher|residential|hifz|admin)/i } },
                    { permissions: "teacher" },
                  ],
                })
                .sort({ order: 1, priority: 1, createdAt: 1 })
                .toArray()
                .catch(() => [])
            : Promise.resolve([]),
          offDaysCollection
            ? getOffDaysMapForMonth(offDaysCollection, monthStr)
            : Promise.resolve(new Map()),
          teacherAttendanceCollection
            ? teacherAttendanceCollection
                .find({ date: { $regex: `^${monthStr}-` } })
                .toArray()
                .catch(() => [])
            : Promise.resolve([]),
          teacherLeavesCollection
            ? teacherLeavesCollection
                .find({
                  $or: [
                    { dates: { $regex: `^${monthStr}-` } },
                    { unapprovedDates: { $regex: `^${monthStr}-` } },
                    { resolvedDates: { $regex: `^${monthStr}-` } },
                  ],
                })
                .toArray()
                .catch(() => [])
            : Promise.resolve([]),
        ]);

        // Unified teacher catalog (matching teacherRoutes.js)
        const unifiedTeachers = [];
        const seenEmails = new Set();

        teachersProfiles.forEach((t, idx) => {
          const emailLower = String(t.email || "").trim().toLowerCase();
          if (emailLower) seenEmails.add(emailLower);
          const normDesig = normalizeTeacherDesignation(t.designation);
          const salInfo = resolveBaseSalary(t);
          unifiedTeachers.push({
            mongoId: t._id ? t._id.toString() : `teacher-${idx + 1}`,
            teacherId: formatTeacherId(idx, t),
            teacherName: t.fullName || t.name || "নাম পাওয়া যায়নি",
            teacherEmail: t.email || "",
            designation: normDesig,
            category: getTeacherCategory(normDesig),
            baseSalary: salInfo.baseSalary,
          });
        });

        teacherUsers.forEach((u) => {
          const emailLower = String(u.email || "").trim().toLowerCase();
          if (emailLower && !seenEmails.has(emailLower)) {
            seenEmails.add(emailLower);
            const idx = unifiedTeachers.length;
            const normDesig = normalizeTeacherDesignation(
              u.designation || u.role,
            );
            const salInfo = resolveBaseSalary(u);
            unifiedTeachers.push({
              mongoId: u._id ? u._id.toString() : `teacher-u-${idx + 1}`,
              teacherId: formatTeacherId(idx, u),
              teacherName:
                u.name ||
                u.fullName ||
                emailLower.split("@")[0] ||
                "নাম পাওয়া যায়নি",
              teacherEmail: u.email || "",
              designation: normDesig,
              category: getTeacherCategory(normDesig),
              baseSalary: salInfo.baseSalary,
            });
          }
        });

        // Index attendance logs and leave metadata by email + date
        const logsByEmailDate = new Map();
        for (const log of attendanceLogs) {
          const emailLower = String(log.teacherEmail || "").trim().toLowerCase();
          if (!emailLower || !log.date) continue;
          if (!logsByEmailDate.has(emailLower)) {
            logsByEmailDate.set(emailLower, new Map());
          }
          logsByEmailDate.get(emailLower).set(log.date, log);
        }

        const leaveByEmailDate = new Map();
        for (const lv of leaveRecords) {
          const emailLower = String(lv.teacherEmail || "").trim().toLowerCase();
          if (!emailLower) continue;
          if (!leaveByEmailDate.has(emailLower)) {
            leaveByEmailDate.set(emailLower, new Map());
          }
          const tMap = leaveByEmailDate.get(emailLower);
          for (const d of Array.isArray(lv.dates) ? lv.dates : []) {
            if (d.startsWith(monthStr)) {
              tMap.set(d, {
                status: "LEAVE",
                applicationNo: lv.applicationNo || "",
                remarks: lv.remarks || "",
              });
            }
          }
          for (const d of Array.isArray(lv.unapprovedDates)
            ? lv.unapprovedDates
            : []) {
            if (d.startsWith(monthStr) && !tMap.has(d)) {
              tMap.set(d, {
                status: "ABSENT",
                applicationNo: lv.applicationNo || "",
                remarks: lv.remarks || "",
              });
            }
          }
        }

        const results = [];

        if (includeTeachers) {
          for (const teacher of unifiedTeachers) {
          const category = teacher.category || "regular"; // "residential" | "hifz" | "regular"
          const categoryKey =
            category === "residential"
              ? "residential"
              : category === "hifz"
                ? "hifz"
                : "non-residential";
          const categoryLabelBn =
            category === "residential"
              ? "আবাসিক"
              : category === "hifz"
                ? "হিফজ"
                : "অনাবাসিক";

          if (typeFilter !== "all" && typeFilter !== categoryKey) {
            continue;
          }

          if (searchQ) {
            const hay = `${teacher.teacherName} ${teacher.teacherId} ${teacher.designation} ${teacher.teacherEmail}`.toLowerCase();
            if (!hay.includes(searchQ)) continue;
          }

          const emailLower = String(teacher.teacherEmail || "")
            .trim()
            .toLowerCase();
          const tLogs = logsByEmailDate.get(emailLower) || new Map();
          const tLeaves = leaveByEmailDate.get(emailLower) || new Map();

          let totalOfficeDays = 0;
          let approvedLeaveDays = 0;
          let unapprovedAbsentDays = 0;
          let shiftAbsenceDays = 0;
          let lateDays = 0;
          const auditLog = [];

          for (let dayNum = 1; dayNum <= daysInMonth; dayNum++) {
            const dateStr = `${monthStr}-${String(dayNum).padStart(2, "0")}`;
            if (dateStr > todayStr) continue; // Do not evaluate future dates

            const instOffDay = offDaysMap.get(dateStr) || null;
            const weeklyOff = isWeeklyOffDay(category, dateStr);
            if (instOffDay || weeklyOff) continue;

            totalOfficeDays++;

            const log = tLogs.get(dateStr) || null;
            const leaveMeta = tLeaves.get(dateStr) || null;
            const checkedInAny = hasCheckedInOnRecord(log);
            const isApprovedLeave =
              !checkedInAny &&
              (isLeaveRecord(log) ||
                (leaveMeta && leaveMeta.status === "LEAVE"));

            if (isApprovedLeave) {
              approvedLeaveDays++;
              auditLog.push({
                date: dateStr,
                status: "LEAVE",
                statusLabelBn: "অনুমোদিত ছুটি",
                reason:
                  log?.leaveApplicationNo || leaveMeta?.applicationNo
                    ? `আবেদন নং: ${log?.leaveApplicationNo || leaveMeta?.applicationNo}`
                    : "অনুমোদিত ছুটি",
                deductionDays: 0,
              });
              continue;
            }

            if (category === "residential") {
              // Residential Teacher Rule:
              // - 3 sessions/day (2 active sessions on Friday)
              // - Absent in 2 or more sessions on an office day without approved leave = 1 full absent day (1 deduction day)
              const activeShifts = getActiveShiftIdsForDate(
                "residential",
                dateStr,
              );
              const shiftMap = log?.shifts || {};
              const hasShiftData =
                log?.shifts &&
                typeof log.shifts === "object" &&
                Object.keys(log.shifts).length > 0;

              let presentShiftsCount = 0;
              let missedShiftsCount = 0;
              let lateShifts = [];
              const shiftSummary = [];

              if (hasShiftData) {
                for (const sKey of activeShifts) {
                  const sLog = shiftMap[sKey] || null;
                  const sName =
                    RESIDENTIAL_ATTENDANCE_RULES[sKey]?.name || sKey;
                  if (sLog && sLog.checkInTime) {
                    presentShiftsCount++;
                    const isShiftLate = sLog.checkInStatus === "Late";
                    if (isShiftLate) lateShifts.push(sName);
                    shiftSummary.push({
                      shiftId: sKey,
                      name: sName,
                      status: isShiftLate ? "LATE" : "PRESENT",
                      time: formatDhakaTimeCompact(sLog.checkInTime),
                    });
                  } else {
                    missedShiftsCount++;
                    shiftSummary.push({
                      shiftId: sKey,
                      name: sName,
                      status: "ABSENT",
                      time: "",
                    });
                  }
                }
              } else if (log && log.checkInTime) {
                // Legacy single check-in fallback
                presentShiftsCount = activeShifts.length;
                missedShiftsCount = 0;
                if (log.checkInStatus === "Late") {
                  lateShifts.push("উপস্থিতি");
                }
              } else {
                presentShiftsCount = 0;
                missedShiftsCount = activeShifts.length;
                for (const sKey of activeShifts) {
                  shiftSummary.push({
                    shiftId: sKey,
                    name: RESIDENTIAL_ATTENDANCE_RULES[sKey]?.name || sKey,
                    status: "ABSENT",
                    time: "",
                  });
                }
              }

              if (presentShiftsCount === 0 || missedShiftsCount >= 2) {
                unapprovedAbsentDays++;
                if (presentShiftsCount > 0) shiftAbsenceDays++;
                auditLog.push({
                  date: dateStr,
                  status: presentShiftsCount === 0 ? "ABSENT" : "SHIFT_ABSENT",
                  statusLabelBn:
                    presentShiftsCount === 0
                      ? "পূর্ণ দিন অনুপস্থিত"
                      : `${activeShifts.length} বেলার মধ্যে ${missedShiftsCount} বেলা অনুপস্থিত`,
                  reason:
                    presentShiftsCount === 0
                      ? "অনুমোদিত ছুটি ব্যতীত পূর্ণ দিন অনুপস্থিতি (১ দিন কর্তন)"
                      : `আবাসিক ৩-বেলা নিয়ম: ${missedShiftsCount} সেশনে অনুপস্থিতি (১ দিন কর্তন)`,
                  deductionDays: 1,
                  shifts: shiftSummary,
                });
              } else if (lateShifts.length > 0) {
                lateDays++;
                auditLog.push({
                  date: dateStr,
                  status: "LATE",
                  statusLabelBn: "বিলম্বে উপস্থিতি",
                  reason: `বিলম্ব শিফট: ${lateShifts.join(", ")}`,
                  deductionDays: 0,
                  shifts: shiftSummary,
                });
              }
            } else {
              // Non-Residential & Hifz Teachers Rule:
              // - 1 unapproved absent office day = 1 day deduction
              // - Every 3 late days = 1 day deduction
              if (!checkedInAny) {
                unapprovedAbsentDays++;
                auditLog.push({
                  date: dateStr,
                  status: "ABSENT",
                  statusLabelBn: "অননুমোদিত অনুপস্থিতি",
                  reason:
                    log?.leaveApplicationNo || leaveMeta?.applicationNo
                      ? `অননুমোদিত অনুপস্থিতি (আবেদন: ${log?.leaveApplicationNo || leaveMeta?.applicationNo})`
                      : "অনুমোদিত ছুটি ব্যতীত অনুপস্থিতি (১ দিন কর্তন)",
                  deductionDays: 1,
                });
              } else {
                let isLateDay = false;
                let lateDetail = "";

                if (category === "hifz" && log?.shifts) {
                  const activeShifts = getActiveShiftIdsForDate("hifz", dateStr);
                  const lateShiftNames = activeShifts
                    .filter((sKey) => log.shifts?.[sKey]?.checkInStatus === "Late")
                    .map((sKey) => HIFZ_ATTENDANCE_RULES[sKey]?.name || sKey);
                  if (lateShiftNames.length > 0) {
                    isLateDay = true;
                    lateDetail = `বিলম্ব শিফট: ${lateShiftNames.join(", ")}`;
                  } else if (log.checkInStatus === "Late") {
                    isLateDay = true;
                    lateDetail = `প্রবেশ: ${formatDhakaTimeCompact(log.checkInTime)}`;
                  }
                } else if (log?.checkInStatus === "Late") {
                  isLateDay = true;
                  lateDetail = `প্রবেশ: ${formatDhakaTimeCompact(log.checkInTime)}`;
                }

                if (isLateDay) {
                  lateDays++;
                  auditLog.push({
                    date: dateStr,
                    status: "LATE",
                    statusLabelBn: "বিলম্বে উপস্থিতি",
                    reason: lateDetail || "বিলম্বে প্রবেশ",
                    deductionDays: 0,
                  });
                }
              }
            }
          }

          const presentDays = Math.max(
            0,
            totalOfficeDays - approvedLeaveDays - unapprovedAbsentDays,
          );
          const salaryCalc = computeAttendanceSalaryBreakdown({
            baseSalary: teacher.baseSalary || 0,
            daysInMonth,
            totalWorkingDays: totalOfficeDays,
            presentDays,
            approvedLeaveDays,
            absentDays: unapprovedAbsentDays,
            lateDays,
            onTimeDays: Math.max(0, presentDays - lateDays),
          });

          results.push({
            mongoId: teacher.mongoId,
            roleType: "teacher",
            teacherId: teacher.teacherId,
            teacherName: teacher.teacherName,
            teacherEmail: teacher.teacherEmail,
            designation: teacher.designation,
            category: categoryKey,
            categoryLabelBn,
            totalOfficeDays,
            totalWorkingDays: totalOfficeDays,
            presentDays,
            approvedLeaveDays,
            absentDays: unapprovedAbsentDays,
            unapprovedAbsentDays,
            shiftAbsenceDays,
            lateDays,
            lateConvertedAbsents: salaryCalc.lateConvertedAbsents,
            lateDeductionDays: salaryCalc.lateDeductionDays,
            effectiveAbsentDays: salaryCalc.effectiveAbsentDays,
            totalDeductionDays: salaryCalc.totalDeductionDays,
            baseSalary: salaryCalc.baseSalary,
            dailyRate: salaryCalc.dailyRate,
            totalDeductionAmount: salaryCalc.totalDeductionAmount,
            netPayableSalary: salaryCalc.netPayableSalary,
            auditLog,
          });
          }
        }

        // Staff Salary & Attendance Deduction Evaluation (using identical shared helper)
        if (includeStaff && staffCollection) {
          const [staffProfiles, staffUsers, staffLogs] = await Promise.all([
            staffCollection
              .find({})
              .sort({ order: 1, priority: 1, createdAt: 1 })
              .toArray()
              .catch(() => []),
            usersCollection
              ? usersCollection
                  .find({ role: { $regex: /^staff$/i } })
                  .toArray()
                  .catch(() => [])
              : Promise.resolve([]),
            staffAttendanceCollection
              ? staffAttendanceCollection
                  .find({ date: { $regex: `^${monthStr}-` } })
                  .toArray()
                  .catch(() => [])
              : Promise.resolve([]),
          ]);

          const unifiedStaff = [];
          const seenStaffEmails = new Set();

          staffProfiles.forEach((s, idx) => {
            const emailLower = String(s.email || "").trim().toLowerCase();
            if (emailLower) seenStaffEmails.add(emailLower);
            unifiedStaff.push({
              mongoId: s._id ? s._id.toString() : `staff-${idx + 1}`,
              staffId:
                String(s.staffId || "").trim() ||
                `${institutionConfig.name.short}-S-${String(idx + 1).padStart(3, "0")}`,
              fullName: s.fullName || s.name || "নাম পাওয়া যায়নি",
              email: s.email || "",
              designation: s.designation || "স্টাফ",
              department: s.department || "সাধারণ প্রশাসন",
              joiningDate: s.joiningDate || "",
              rawDoc: s,
            });
          });

          staffUsers.forEach((u, idx) => {
            const emailLower = String(u.email || "").trim().toLowerCase();
            if (emailLower && !seenStaffEmails.has(emailLower)) {
              seenStaffEmails.add(emailLower);
              unifiedStaff.push({
                mongoId: u._id ? u._id.toString() : `staff-u-${idx + 1}`,
                staffId: `ST-${emailLower.split("@")[0].toUpperCase()}`,
                fullName: u.name || emailLower.split("@")[0] || "নাম পাওয়া যায়নি",
                email: u.email || "",
                designation: u.designation || "স্টাফ",
                department: "সাধারণ প্রশাসন",
                joiningDate: "",
                rawDoc: u,
              });
            }
          });

          const staffLogsByKey = new Map();
          for (const l of staffLogs) {
            const em = String(l.staffEmail || "").trim().toLowerCase();
            const sid = String(l.staffId || "").trim();
            if (em) {
              if (!staffLogsByKey.has(`email:${em}`)) {
                staffLogsByKey.set(`email:${em}`, []);
              }
              staffLogsByKey.get(`email:${em}`).push(l);
            }
            if (sid) {
              if (!staffLogsByKey.has(`sid:${sid}`)) {
                staffLogsByKey.set(`sid:${sid}`, []);
              }
              staffLogsByKey.get(`sid:${sid}`).push(l);
            }
          }

          for (const st of unifiedStaff) {
            if (searchQ) {
              const hay = `${st.fullName} ${st.staffId} ${st.designation} ${st.department} ${st.email}`.toLowerCase();
              if (!hay.includes(searchQ)) continue;
            }

            const emailLower = String(st.email || "").trim().toLowerCase();
            const matchedLogs =
              (emailLower ? staffLogsByKey.get(`email:${emailLower}`) : null) ||
              (st.staffId ? staffLogsByKey.get(`sid:${st.staffId}`) : null) ||
              [];

            const evaluated = evaluateStaffMonthAttendance({
              logs: matchedLogs,
              yearNum,
              monthNum: safeMonth,
              todayStr,
              offDaysMap,
              joiningDate: st.joiningDate,
              profileDoc: st.rawDoc,
            });

            results.push({
              mongoId: st.mongoId,
              roleType: "staff",
              teacherId: st.staffId,
              staffId: st.staffId,
              teacherName: st.fullName,
              staffName: st.fullName,
              teacherEmail: st.email,
              staffEmail: st.email,
              designation: st.designation,
              department: st.department,
              category: "staff",
              categoryLabelBn: "স্টাফ",
              totalOfficeDays: evaluated.totalWorkingDays,
              totalWorkingDays: evaluated.totalWorkingDays,
              presentDays: evaluated.presentDays,
              approvedLeaveDays: evaluated.approvedLeaveDays,
              absentDays: evaluated.absentDays,
              unapprovedAbsentDays: evaluated.absentDays,
              shiftAbsenceDays: 0,
              lateDays: evaluated.lateDays,
              lateConvertedAbsents: evaluated.lateConvertedAbsents,
              lateDeductionDays: evaluated.lateDeductionDays,
              effectiveAbsentDays: evaluated.effectiveAbsentDays,
              totalDeductionDays: evaluated.totalDeductionDays,
              baseSalary: evaluated.baseSalary,
              dailyRate: evaluated.dailyRate,
              totalDeductionAmount: evaluated.totalDeductionAmount,
              netPayableSalary: evaluated.netPayableSalary,
              auditLog: evaluated.auditLog,
            });
          }
        }

        // Sort highest deduction days first, then by name
        results.sort((a, b) => {
          if (b.totalDeductionDays !== a.totalDeductionDays) {
            return b.totalDeductionDays - a.totalDeductionDays;
          }
          return String(a.teacherName || "").localeCompare(
            String(b.teacherName || ""),
          );
        });

        const totals = {
          totalRecords: results.length,
          totalTeachers: results.length,
          teachersWithDeduction: results.filter((r) => r.totalDeductionDays > 0)
            .length,
          totalUnapprovedAbsentDays: results.reduce(
            (s, r) => s + r.unapprovedAbsentDays,
            0,
          ),
          totalLateDays: results.reduce((s, r) => s + r.lateDays, 0),
          totalLateDeductionDays: results.reduce(
            (s, r) => s + r.lateDeductionDays,
            0,
          ),
          totalDeductionDays: results.reduce(
            (s, r) => s + r.totalDeductionDays,
            0,
          ),
          totalBaseSalary: results.reduce(
            (s, r) => s + (r.baseSalary || 0),
            0,
          ),
          totalDeductionAmount: results.reduce(
            (s, r) => s + (r.totalDeductionAmount || 0),
            0,
          ),
          totalNetPayableSalary: results.reduce(
            (s, r) => s + (r.netPayableSalary || 0),
            0,
          ),
        };

        res.status(200).json({
          success: true,
          roleType: roleTypeFilter,
          month: String(safeMonth).padStart(2, "0"),
          year: String(yearNum),
          monthKey: monthStr,
          daysInMonth,
          evaluatedUpTo:
            monthStr === todayStr.slice(0, 7)
              ? todayStr
              : `${monthStr}-${String(daysInMonth).padStart(2, "0")}`,
          summary: totals,
          data: results,
        });
      } catch (error) {
        console.error("GET /api/finance/salary-deduction error:", error);
        res.status(500).json({
          success: false,
          message: "বেতন কর্তন রিপোর্ট প্রস্তুত করতে সার্ভার ত্রুটি হয়েছে।",
        });
      }
    },
  );

  return router;
}

module.exports = financeRoutes;
