/**
 * Shared Live Student Finance Ledger Engine
 * Single source of truth for student fee expectations, paid receipts,
 * due balance calculations, late fee rules, and printable due voucher payloads.
 * Mirrors the exact logic in routes/financeRoutes.js so Finance, Student/Parent Portal,
 * Results, and Admit Card due-gates are always 100% synchronized.
 */

const round2 = (val) =>
  Math.round(((Number(val) || 0) + Number.EPSILON) * 100) / 100;

const sanitizeFeeHead = (head = "") => {
  const clean = String(head || "").trim();
  if (!clean) return clean;
  return clean.replace(/জরিমানা/g, "বিলম্ব ফি");
};

const bnToEnDigits = (val = "") =>
  String(val || "").replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));

const enToBnDigits = (val = "") =>
  String(val || "").replace(/[0-9]/g, (d) => "০১২৩৪৫৬৭৮৯"[Number(d)] ?? d);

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

const getTodayDhakaDateStr = () => {
  const now = new Date();
  const dhakaMs = now.getTime() + 6 * 60 * 60 * 1000;
  return new Date(dhakaMs).toISOString().slice(0, 10);
};

const calculateLateFee = (dueMonthsCount, referenceDateStr) => {
  const months = Math.max(0, parseInt(dueMonthsCount, 10) || 0);
  if (months <= 0) return 0;
  if (months >= 2) return 200;

  const cleanDate =
    typeof referenceDateStr === "string" &&
    /^\d{4}-\d{2}-\d{2}/.test(referenceDateStr)
      ? referenceDateStr
      : getTodayDhakaDateStr();
  const dayOfMonth = parseInt(cleanDate.slice(8, 10), 10) || 1;
  return dayOfMonth <= 15 ? 0 : 150;
};

const DEFAULT_FEE_CHART = {
  boardingMonthly: 4000,
  sessionFee: 5600,
  softwareFee: 30,
  examFee: 500,
};

const getDefaultMonthlyTuitionByClass = (className = "") => {
  const c = String(className || "").trim().toLowerCase();
  if (!c) return 1200;
  if (/প্লে|play|নার্সারি|নার্সারী|nursery|কেজি|kg/.test(c)) return 800;
  if (/প্রথম|১ম|ওয়ান|ওয়ান|one|দ্বিতীয়|দ্বিতীয়|দ্বীতিয়|২য়|২য়|টু|two/.test(c))
    return 1100;
  if (/তৃতীয়|তৃতীয়|৩য়|৩য়|থ্রি|three|চতুর্থ|৪র্থ|ফোর|four/.test(c))
    return 1200;
  if (/পঞ্চম|৫ম|ফাইভ|five/.test(c)) return 1300;
  if (/ষষ্ঠ|৬ষ্ঠ|সিক্স|six|সপ্তম|৭ম|সেভেন|seven/.test(c)) return 1400;
  if (
    /অষ্টম|৮ম|এইট|eight|নবম|৯ম|নাইন|nine|দশম|১০ম|ten|বিশেষ|প্রি-হিফজ|কায়দা|কায়দা|আমপারা|নাজেরা|নাযেরা|হিফজ|সবক|শুনানি/.test(
      c,
    )
  ) {
    return 1500;
  }
  return 1200;
};

const extractStudentProfile = (student) => {
  let className = "N/A";
  let division = "";
  let divisionKey = "none";
  let academyType = "";
  let residentialType = "অনাবাসিক";

  if (student.divisionAcademy?.active) {
    className = student.divisionAcademy.class || "N/A";
    divisionKey = "academy";
    academyType = student.divisionAcademy.academyType || "";
    division = academyType ? `একাডেমিক (${academyType})` : "একাডেমিক";
    residentialType = student.divisionAcademy.type || "অনাবাসিক";
  } else if (student.divisionPreHifz?.active) {
    className = student.divisionPreHifz.class || "প্রি-হিফজ";
    divisionKey = "preHifz";
    division = "প্রি-হিফজ";
    residentialType = student.divisionPreHifz.type || "অনাবাসিক";
  } else if (student.divisionHifz?.active) {
    className = student.divisionHifz.class || "হিফজ";
    divisionKey = "hifz";
    division = "হিফজ";
    residentialType = student.divisionHifz.type || "আবাসিক";
  } else {
    className =
      student.officeUse?.recommendedClass ||
      student.previousClass ||
      student.className ||
      "N/A";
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
    roll: student.roll || student.officeUse?.rollNumber || "",
    division,
    divisionKey,
    academyType,
    residentialType: isResidential ? "আবাসিক" : residentialType || "অনাবাসিক",
    isResidential,
    sessionYear: student.sessionYear || "",
    fatherName: student.fatherNameBangla || student.fatherNameEnglish || "",
    fatherMobile: student.fatherMobile || student.guardianMobile || "",
    photo: student.studentImage || student.photoUrl || "",
    createdAt: student.createdAt || null,
  };
};

const resolveFeeRatesForStudent = (profile, dbCategories = []) => {
  const categories = Array.isArray(dbCategories) ? dbCategories : [];
  const normalizedClass = String(profile.className || "").trim().toLowerCase();

  const findCategoryFee = (matchFn) => {
    const found = categories.find(
      (c) =>
        c &&
        Number(c.presetFee) > 0 &&
        matchFn(String(c.name || "").toLowerCase()),
    );
    return found ? round2(found.presetFee) : null;
  };

  const classSpecificTuition = normalizedClass
    ? findCategoryFee(
        (n) =>
          (n.includes("টিউশন") || n.includes("বেতন")) &&
          n.includes(normalizedClass),
      )
    : null;
  const genericTuition = findCategoryFee(
    (n) =>
      (n === "মাসিক টিউশন" ||
        n === "মাসিক বেতন" ||
        n.includes("মাসিক টিউশন")) &&
      !n.includes("("),
  );
  const monthlyTuition =
    classSpecificTuition ??
    genericTuition ??
    getDefaultMonthlyTuitionByClass(profile.className);

  const boardingOverride = findCategoryFee(
    (n) => n.includes("বোর্ডিং") || n.includes("আবাসিক"),
  );
  const monthlyBoarding = profile.isResidential
    ? (boardingOverride ?? DEFAULT_FEE_CHART.boardingMonthly)
    : 0;

  const sessionOverride = findCategoryFee(
    (n) =>
      n.includes("সেশন ভর্তি ফি") || n.includes("সেশন ফি") || n === "সেশন",
  );
  const sessionFee = sessionOverride ?? DEFAULT_FEE_CHART.sessionFee;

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
  };
};

const generateBillingMonths = (sessionYearRaw, createdAt, referenceDateStr) => {
  const cleanRef =
    typeof referenceDateStr === "string" &&
    /^\d{4}-\d{2}-\d{2}/.test(referenceDateStr)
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
    if (
      !Number.isNaN(createdDate.getTime()) &&
      createdDate.getFullYear() === activeYear
    ) {
      startMonth = Math.max(1, Math.min(12, createdDate.getMonth() + 1));
    }
  }

  let endMonth = 12;
  if (activeYear === refYear) {
    endMonth = refMonth;
  } else if (activeYear > refYear) {
    endMonth = 0;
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
    typeof referenceDateStr === "string" &&
    /^\d{4}-\d{2}-\d{2}/.test(referenceDateStr)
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
      const overrideYear = String(
        dv.sessionFeeOverride.sessionYear || "",
      ).trim();
      if (!overrideYear || overrideYear === activeYear) {
        const effSession = round2(
          parseFloat(dv.sessionFeeOverride.effectiveExpected),
        );
        if (!Number.isNaN(effSession) && effSession >= 0) {
          effectiveSessionExpected = effSession;
        }
      }
    }
  }

  const activeDueVoucher =
    validDueVouchers
      .filter((dv) => dv.status === "unpaid")
      .sort(
        (a, b) =>
          new Date(b.updatedAt || b.createdAt || 0) -
          new Date(a.updatedAt || a.createdAt || 0),
      )[0] || null;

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

    const txMonth = String(
      tx.month || (tx.date ? String(tx.date).slice(0, 7) : ""),
    ).trim();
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
    effectiveSessionExpected !== null
      ? effectiveSessionExpected
      : rates.sessionFee;
  const sessionFeeDue = round2(
    Math.max(0, resolvedSessionExpected - sessionFeePaid),
  );
  const defaultSessionFeeDue = round2(
    Math.max(0, rates.sessionFee - sessionFeePaid),
  );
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

  const paidVouchers = validIncomes
    .slice()
    .sort((a, b) => {
      const da = String(a.date || "");
      const db = String(b.date || "");
      if (db !== da) return db.localeCompare(da);
      return new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
    })
    .map((tx) => ({
      ...tx,
      _id: tx._id,
      receiptNo: tx.receiptNo || "N/A",
      voucherNo: tx.voucherNo || tx.receiptNo || "N/A",
      payerName:
        tx.payerName ||
        profile.name ||
        profile.fatherName ||
        "শিক্ষার্থী",
      payerType: tx.payerType || "student",
      studentId: tx.studentId || profile.studentId,
      studentName: tx.studentName || profile.name,
      className: tx.className || profile.className,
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

  // Build printable dynamic Due Voucher payload compatible with DueVoucherHtmlLayout.jsx
  let printableDueVoucher = null;
  if (netPayable > 0) {
    const dvItems = [];
    if (
      activeDueVoucher &&
      Array.isArray(activeDueVoucher.items) &&
      activeDueVoucher.items.length > 0
    ) {
      activeDueVoucher.items.forEach((it) => {
        const amt = round2(parseFloat(it.amount) || 0);
        if (amt > 0) {
          dvItems.push({
            label: sanitizeFeeHead(it.label || it.head || "বকেয়া ফি"),
            detail: it.detail || "",
            amount: amt,
            category: it.category || "monthly",
            month: it.month || "",
          });
        }
      });
    } else {
      for (const m of unpaidMonths) {
        const parts = [];
        if (m.tuitionFee > 0) parts.push(`টিউশন ৳${m.tuitionFee}`);
        if (m.boardingFee > 0) parts.push(`বোর্ডিং ৳${m.boardingFee}`);
        if (m.paidAmount > 0) parts.push(`পরিশোধিত ৳${m.paidAmount}`);
        dvItems.push({
          label: `মাসিক ফি — ${m.labelBn}`,
          detail: parts.join(" • "),
          amount: m.dueAmount,
          category: "monthly",
          month: m.month,
        });
      }
      if (sessionFeeDue > 0) {
        dvItems.push({
          label: `সেশন ফি (${enToBnDigits(activeYear)})`,
          detail:
            sessionFeePaid > 0
              ? `নির্ধারিত ৳${resolvedSessionExpected} • পরিশোধিত ৳${sessionFeePaid}`
              : `শিক্ষাবর্ষ ${enToBnDigits(activeYear)}`,
          amount: sessionFeeDue,
          category: "session",
        });
      }
    }

    const compactDate = cleanDate.replace(/-/g, "").slice(2);
    printableDueVoucher = {
      voucherNo:
        activeDueVoucher?.voucherNo ||
        `DUE-${compactDate}-${profile.studentId || "STU"}`,
      issueDate: activeDueVoucher?.issueDate || cleanDate,
      lastPaymentDate: activeDueVoucher?.lastPaymentDate || "",
      student: profile,
      items: dvItems,
      subtotal: currentDue,
      lateFee,
      grossAmount,
      discountAmount,
      netAmount: netPayable,
      grandTotal: netPayable,
      guardianNote:
        activeDueVoucher?.guardianNote ||
        "আপনার সন্তানের শিক্ষা কার্যক্রম নির্বিঘ্ন রাখতে উল্লিখিত বকেয়া ফি মাদরাসার হিসাব শাখায় পরিশোধ করার জন্য বিনীত অনুরোধ করা যাচ্ছে। ইতিমধ্যে পরিশোধ করে থাকলে এই নোটিশটি উপেক্ষা করুন।",
      isSavedVoucher: Boolean(activeDueVoucher),
    };
  }

  return {
    student: profile,
    referenceDate: cleanDate,
    activeSessionYear: activeYear,
    rates,
    activeDueVoucher,
    printableDueVoucher,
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
      hasDue: netPayable > 0,
    },
    unpaidMonths,
    paidVouchers,
    recentPayments: paidVouchers.slice(0, 12),
  };
};

/**
 * Queries MongoDB and computes the live financial ledger for a single student.
 */
async function getStudentLiveLedger(collections, student, referenceDateStr) {
  if (!student || !collections) return null;
  const studentIdStr = String(student.studentId || "").trim();
  const stripped = bnToEnDigits(studentIdStr).replace(/^0+/, "");
  const idConditions = [{ studentId: studentIdStr }];
  if (stripped && /^\d+$/.test(stripped)) {
    idConditions.push({ studentId: { $regex: new RegExp(`^0*${stripped}$`) } });
  }

  const [incomes, dbCategories, dueVouchers] = await Promise.all([
    collections.financeIncomesCollection
      ? collections.financeIncomesCollection
          .find({ $or: idConditions })
          .sort({ date: -1, createdAt: -1 })
          .toArray()
          .catch(() => [])
      : Promise.resolve([]),
    collections.financeCategoriesCollection
      ? collections.financeCategoriesCollection
          .find({ type: "income" })
          .toArray()
          .catch(() => [])
      : Promise.resolve([]),
    collections.financeDueVouchersCollection
      ? collections.financeDueVouchersCollection
          .find({ $or: idConditions })
          .sort({ createdAt: -1 })
          .toArray()
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  return buildStudentLedger(
    student,
    incomes,
    dbCategories,
    referenceDateStr,
    dueVouchers,
  );
}

module.exports = {
  round2,
  sanitizeFeeHead,
  bnToEnDigits,
  enToBnDigits,
  formatMonthBn,
  getTodayDhakaDateStr,
  calculateLateFee,
  DEFAULT_FEE_CHART,
  getDefaultMonthlyTuitionByClass,
  extractStudentProfile,
  resolveFeeRatesForStudent,
  generateBillingMonths,
  buildStudentLedger,
  getStudentLiveLedger,
};
