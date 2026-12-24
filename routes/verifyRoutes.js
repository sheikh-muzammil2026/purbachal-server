const express = require("express");
const { ObjectId } = require("mongodb");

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

const AR_TO_EN = {
  "٠": "0",
  "١": "1",
  "٢": "2",
  "٣": "3",
  "٤": "4",
  "٥": "5",
  "٦": "6",
  "٧": "7",
  "٨": "8",
  "٩": "9",
};

const CERT_CODE_MAP = {
  COM: {
    en: "Certificate of Completion",
    ar: "شهادة إتمام الدراسة",
  },
  HIF: {
    en: "Certificate of Quran Memorization",
    ar: "شهادة إتمام حفظ القرآن الكريم",
  },
  MER: {
    en: "Certificate of Academic Merit",
    ar: "شهادة التفوق والامتياز الأكاديمي",
  },
  CHA: {
    en: "Character Certificate",
    ar: "شهادة حسن السيرة والسلوك",
  },
  TES: {
    en: "Certificate of Testimonial",
    ar: "شهادة تقدير وتوصية",
  },
  TRA: {
    en: "Transfer Certificate",
    ar: "شهادة انتقال",
  },
};

function toEnglishDigits(val) {
  return String(val ?? "")
    .replace(/[০-৯]/g, (d) => BN_TO_EN[d] ?? d)
    .replace(/[٠-٩]/g, (d) => AR_TO_EN[d] ?? d);
}

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCodeInput(raw) {
  let decoded = String(raw || "");
  try {
    decoded = decodeURIComponent(decoded);
  } catch (_) {}
  return toEnglishDigits(decoded).trim();
}

function buildFlexibleCodeRegex(code) {
  const compact = String(code || "").replace(/\s+/g, "");
  if (!compact) return null;
  // Allow matching slash or hyphen interchangeably (e.g., CODE/YYYY/COM-001 vs CODE-YYYY-COM-001)
  const parts = compact.split(/[/\-]+/).filter(Boolean).map(escapeRegex);
  if (parts.length === 0) return null;
  return new RegExp(`^\\s*${parts.join("[/\\-\\s]*")}\\s*$`, "i");
}

function resolveStudentClassInfo(student) {
  if (!student) {
    return { className: "", divisionName: "" };
  }
  if (student.divisionPreHifz?.active) {
    return {
      className: student.divisionPreHifz.class || "",
      divisionName: "Pre-Hifz",
    };
  }
  if (student.divisionHifz?.active) {
    return {
      className: student.divisionHifz.class || "",
      divisionName: "Hifzul Quran",
    };
  }
  if (student.divisionAcademy?.active) {
    return {
      className: student.divisionAcademy.class || "",
      divisionName: "Academic",
    };
  }
  return {
    className: student.officeUse?.recommendedClass || "",
    divisionName: "",
  };
}

function isStudentRecordActive(student) {
  const statusStr = String(student?.status || "").trim().toLowerCase();
  const activityStr = String(student?.activity || "active").trim().toLowerCase();
  if (student?.isActive === false) return false;
  if (["inactive", "left", "expelled", "revoked", "suspended", "alumni"].includes(activityStr)) {
    return false;
  }
  if (["rejected", "cancelled", "revoked", "inactive", "suspended"].includes(statusStr)) {
    return false;
  }
  return statusStr === "approved" || statusStr === "active" || statusStr === "";
}

function resolveEmployeeStatus(profileDoc, userDoc) {
  if (userDoc?.isBanned || String(userDoc?.status || "").toLowerCase() === "banned") {
    return { status: "Revoked", isActive: false };
  }
  const rawStatus = String(
    profileDoc?.status || userDoc?.status || "",
  )
    .trim()
    .toLowerCase();

  if (
    profileDoc?.isActive === false ||
    userDoc?.isActive === false ||
    ["inactive", "resigned", "retired", "terminated", "left", "suspended"].includes(rawStatus)
  ) {
    return { status: "Inactive", isActive: false };
  }
  if (["revoked", "banned", "dismissed"].includes(rawStatus)) {
    return { status: "Revoked", isActive: false };
  }
  return { status: "Active", isActive: true };
}

/**
 * Lightweight per-IP rate limiter for public verification lookups (60 req/min).
 */
function createVerifyRateLimiter({ windowMs = 60_000, maxRequests = 60 } = {}) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits.entries()) {
      if (now >= v.resetAt) hits.delete(k);
    }
  }, windowMs);
  if (typeof timer.unref === "function") timer.unref();

  return function verifyRateLimiter(req, res, next) {
    const forwarded = String(req.headers["x-forwarded-for"] || "")
      .split(",")[0]
      .trim();
    const ip = forwarded || req.ip || req.socket?.remoteAddress || "unknown";
    const now = Date.now();
    const entry = hits.get(ip);

    if (!entry || now >= entry.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }

    entry.count += 1;
    if (entry.count > maxRequests) {
      return res.status(429).json({
        success: false,
        message: "Too many verification requests. Please wait a moment and try again.",
      });
    }
    return next();
  };
}

function createVerifyRoutes(collections, authHelpers, database) {
  const router = express.Router();
  const {
    studentsCollection,
    teachersCollection,
    staffCollection,
    usersCollection,
    financeIncomesCollection,
    financeExpensesCollection,
    financeDueVouchersCollection,
    financeAdvancesCollection,
    receiptsCollection,
    seatPlansCollection,
    examsCollection,
  } = collections;

  const rateLimiter = createVerifyRateLimiter();

  async function findLinkedUserPhotoAndState(email) {
    if (!email || !usersCollection) return null;
    const cleanEmail = String(email).trim();
    if (!cleanEmail) return null;
    return usersCollection
      .findOne(
        { email: { $regex: new RegExp(`^${escapeRegex(cleanEmail)}$`, "i") } },
        { projection: { image: 1, isBanned: 1, status: 1, isActive: 1 } },
      )
      .catch(() => null);
  }

  async function findStudentByCode(code) {
    if (!studentsCollection || !code) return null;
    const compact = code.replace(/\s+/g, "");
    const codeRegex = new RegExp(`^\\s*${escapeRegex(compact)}\\s*$`, "i");
    const safeProjection = {
      studentId: 1,
      roll: 1,
      studentNameEnglish: 1,
      studentNameBangla: 1,
      studentNameArabic: 1,
      studentImage: 1,
      sessionYear: 1,
      bloodGroup: 1,
      status: 1,
      activity: 1,
      isActive: 1,
      divisionPreHifz: 1,
      divisionHifz: 1,
      divisionAcademy: 1,
      "officeUse.recommendedClass": 1,
    };

    const orFilters = [{ studentId: compact }, { studentId: { $regex: codeRegex } }];
    if (ObjectId.isValid(compact)) {
      orFilters.push({ _id: new ObjectId(compact) });
    }

    return studentsCollection.findOne({ $or: orFilters }, { projection: safeProjection });
  }

  async function verifyStudent(code) {
    const student = await findStudentByCode(code);
    if (!student) return null;

    const { className, divisionName } = resolveStudentClassInfo(student);
    const active = isStudentRecordActive(student);

    return {
      type: "student",
      status: active ? "Active" : "Inactive",
      isValid: active,
      studentNameEnglish: student.studentNameEnglish || "",
      studentNameBangla: student.studentNameBangla || "",
      photo: student.studentImage || "",
      studentId: toEnglishDigits(student.studentId || ""),
      roll: toEnglishDigits(student.roll || ""),
      className,
      divisionName,
      sessionYear: toEnglishDigits(student.sessionYear || ""),
      bloodGroup: student.bloodGroup || "",
    };
  }

  async function verifyTeacher(code) {
    const compact = code.replace(/\s+/g, "");
    const flexRegex = buildFlexibleCodeRegex(compact);
    const teacherProjection = {
      teacherId: 1,
      idNo: 1,
      fullName: 1,
      nameEnglish: 1,
      name: 1,
      designation: 1,
      bloodGroup: 1,
      blood: 1,
      profileImage: 1,
      photo: 1,
      image: 1,
      status: 1,
      isActive: 1,
      email: 1, // Internal lookup only — NEVER returned in API response
    };

    const orFilters = [
      { teacherId: compact },
      { idNo: compact },
      ...(flexRegex ? [{ teacherId: { $regex: flexRegex } }, { idNo: { $regex: flexRegex } }] : []),
    ];
    if (ObjectId.isValid(compact)) {
      orFilters.push({ _id: new ObjectId(compact) });
    }

    let teacherDoc = teachersCollection
      ? await teachersCollection.findOne({ $or: orFilters }, { projection: teacherProjection })
      : null;

    let userDoc = null;
    if (teacherDoc?.email) {
      userDoc = await findLinkedUserPhotoAndState(teacherDoc.email);
    }

    if (!teacherDoc && usersCollection) {
      const userOr = [
        { teacherId: compact },
        { idNo: compact },
        ...(flexRegex ? [{ teacherId: { $regex: flexRegex } }, { idNo: { $regex: flexRegex } }] : []),
      ];
      if (ObjectId.isValid(compact)) {
        userOr.push({ _id: new ObjectId(compact) });
      }
      userDoc = await usersCollection.findOne(
        {
          $and: [
            { $or: userOr },
            { role: { $in: ["teacher", "principal", "vice-principal", "admin", "superadmin"] } },
          ],
        },
        {
          projection: {
            teacherId: 1,
            idNo: 1,
            name: 1,
            fullName: 1,
            designation: 1,
            bloodGroup: 1,
            image: 1,
            isBanned: 1,
            status: 1,
            isActive: 1,
          },
        },
      );
    }

    if (!teacherDoc && !userDoc) return null;

    const { status, isActive } = resolveEmployeeStatus(teacherDoc, userDoc);
    const resolvedPhoto =
      teacherDoc?.profileImage ||
      teacherDoc?.photo ||
      teacherDoc?.image ||
      userDoc?.image ||
      "";

    return {
      type: "teacher",
      status,
      isValid: isActive,
      fullName: teacherDoc?.fullName || teacherDoc?.name || userDoc?.fullName || userDoc?.name || "",
      nameEnglish: teacherDoc?.nameEnglish || teacherDoc?.fullName || userDoc?.name || "",
      photo: resolvedPhoto,
      idNo: teacherDoc?.teacherId || teacherDoc?.idNo || userDoc?.teacherId || userDoc?.idNo || compact,
      designation: teacherDoc?.designation || userDoc?.designation || "Teacher",
      bloodGroup: teacherDoc?.bloodGroup || teacherDoc?.blood || userDoc?.bloodGroup || "",
    };
  }

  async function verifyStaff(code) {
    const compact = code.replace(/\s+/g, "");
    const flexRegex = buildFlexibleCodeRegex(compact);
    const staffProjection = {
      staffId: 1,
      idNo: 1,
      fullName: 1,
      nameEnglish: 1,
      name: 1,
      designation: 1,
      role: 1,
      bloodGroup: 1,
      blood: 1,
      profileImage: 1,
      photo: 1,
      image: 1,
      status: 1,
      isActive: 1,
      email: 1, // Internal lookup only — NEVER returned in API response
    };

    const orFilters = [
      { staffId: compact },
      { idNo: compact },
      ...(flexRegex ? [{ staffId: { $regex: flexRegex } }, { idNo: { $regex: flexRegex } }] : []),
    ];
    if (ObjectId.isValid(compact)) {
      orFilters.push({ _id: new ObjectId(compact) });
    }

    // Check both `staff` and `staffs` collections safely
    let staffDoc = staffCollection
      ? await staffCollection.findOne({ $or: orFilters }, { projection: staffProjection })
      : null;

    if (!staffDoc && database) {
      staffDoc = await database
        .collection("staffs")
        .findOne({ $or: orFilters }, { projection: staffProjection })
        .catch(() => null);
    }

    let userDoc = null;
    if (staffDoc?.email) {
      userDoc = await findLinkedUserPhotoAndState(staffDoc.email);
    }

    if (!staffDoc && usersCollection) {
      const userOr = [
        { staffId: compact },
        { idNo: compact },
        ...(flexRegex ? [{ staffId: { $regex: flexRegex } }, { idNo: { $regex: flexRegex } }] : []),
      ];
      if (ObjectId.isValid(compact)) {
        userOr.push({ _id: new ObjectId(compact) });
      }
      userDoc = await usersCollection.findOne(
        {
          $and: [
            { $or: userOr },
            { role: { $in: ["staff", "accountant", "office", "admin", "superadmin"] } },
          ],
        },
        {
          projection: {
            staffId: 1,
            idNo: 1,
            name: 1,
            fullName: 1,
            designation: 1,
            role: 1,
            bloodGroup: 1,
            image: 1,
            isBanned: 1,
            status: 1,
            isActive: 1,
          },
        },
      );
    }

    if (!staffDoc && !userDoc) return null;

    const { status, isActive } = resolveEmployeeStatus(staffDoc, userDoc);
    const resolvedPhoto =
      staffDoc?.profileImage ||
      staffDoc?.photo ||
      staffDoc?.image ||
      userDoc?.image ||
      "";

    return {
      type: "staff",
      status,
      isValid: isActive,
      fullName: staffDoc?.fullName || staffDoc?.name || userDoc?.fullName || userDoc?.name || "",
      nameEnglish: staffDoc?.nameEnglish || staffDoc?.fullName || userDoc?.name || "",
      photo: resolvedPhoto,
      idNo: staffDoc?.staffId || staffDoc?.idNo || userDoc?.staffId || userDoc?.idNo || compact,
      designation: staffDoc?.designation || staffDoc?.role || userDoc?.designation || "Staff",
      bloodGroup: staffDoc?.bloodGroup || staffDoc?.blood || userDoc?.bloodGroup || "",
    };
  }

  async function verifyCertificate(code) {
    const compact = code.replace(/\s+/g, "");
    const flexRegex = buildFlexibleCodeRegex(compact);

    // 1. Check persisted `certificates` collection first (if records exist)
    if (database) {
      const certDoc = await database
        .collection("certificates")
        .findOne(
          {
            $or: [
              { certificateCode: compact },
              { refNumber: compact },
              ...(flexRegex
                ? [
                    { certificateCode: { $regex: flexRegex } },
                    { refNumber: { $regex: flexRegex } },
                  ]
                : []),
              ...(ObjectId.isValid(compact) ? [{ _id: new ObjectId(compact) }] : []),
            ],
          },
          {
            projection: {
              status: 1,
              certificateCode: 1,
              certificateType: 1,
              certificateTypeAr: 1,
              refNumber: 1,
              studentName: 1,
              studentNameEnglish: 1,
              studentId: 1,
              className: 1,
              course: 1,
              courseEn: 1,
              sessionYear: 1,
              grade: 1,
              score: 1,
              issueDate: 1,
            },
          },
        )
        .catch(() => null);

      if (certDoc) {
        const rawStatus = String(certDoc.status || "Valid").trim();
        const valid = !["revoked", "invalid", "cancelled"].includes(rawStatus.toLowerCase());
        return {
          type: "certificate",
          status: valid ? "Valid" : "Revoked",
          isValid: valid,
          certificateCode: certDoc.certificateCode || "",
          certificateType: certDoc.certificateType || "",
          certificateTypeAr: certDoc.certificateTypeAr || "",
          refNumber: certDoc.refNumber || certDoc.certificateCode || compact,
          studentName: certDoc.studentName || certDoc.studentNameEnglish || "",
          studentId: toEnglishDigits(certDoc.studentId || ""),
          className: certDoc.className || "",
          course: certDoc.course || certDoc.courseEn || certDoc.className || "",
          sessionYear: toEnglishDigits(certDoc.sessionYear || ""),
          grade: certDoc.grade || "",
          score: certDoc.score || "",
          issueDate: certDoc.issueDate || "",
        };
      }
    }

    // 2. Parse canonical reference format: ORG/YEAR/CODE-STUDENT_ID or ORG-YEAR-CODE-STUDENT_ID
    const refMatch = compact.match(
      /^([A-Z0-9]+)[/\-](\d{4})[/\-]([A-Z]{3})[/\-]([A-Za-z0-9]+)$/i,
    );

    let student = null;
    let parsedYear = "";
    let certMeta = { en: "", ar: "" };
    let canonicalRef = compact;

    if (refMatch) {
      const [, orgCode, yearStr, certCodeRaw, extractedId] = refMatch;
      const certCode = certCodeRaw.toUpperCase();
      certMeta = CERT_CODE_MAP[certCode] || { en: "", ar: "" };
      parsedYear = yearStr;
      canonicalRef = `${orgCode.toUpperCase()}/${yearStr}/${certCode}-${extractedId}`;
      student = await findStudentByCode(extractedId);
    } else {
      // Fallback: allow verifying directly by studentId if passed as certificate code
      student = await findStudentByCode(compact);
    }

    if (!student) return null;

    const { className, divisionName } = resolveStudentClassInfo(student);
    const active = isStudentRecordActive(student);
    const statusStr = String(student.status || "").trim().toLowerCase();
    const isRevoked = ["rejected", "revoked", "cancelled"].includes(statusStr);

    return {
      type: "certificate",
      status: isRevoked ? "Revoked" : "Valid",
      isValid: !isRevoked,
      certificateType: certMeta.en,
      certificateTypeAr: certMeta.ar,
      refNumber: canonicalRef,
      studentName: student.studentNameEnglish || student.studentNameBangla || "",
      photo: student.studentImage || "",
      studentId: toEnglishDigits(student.studentId || ""),
      className,
      divisionName,
      course:
        className && divisionName
          ? `${className} (${divisionName})`
          : className || divisionName || "",
      sessionYear: parsedYear || toEnglishDigits(student.sessionYear || ""),
      grade: "",
      score: "",
      issueDate: "",
      studentStatus: active ? "Active" : "Inactive",
    };
  }

  async function verifyAdmitCard(code) {
    const student = await findStudentByCode(code);
    if (!student) return null;

    const { className, divisionName } = resolveStudentClassInfo(student);
    const active = isStudentRecordActive(student);

    // Fetch latest seat plan entry for this student if present
    let seatInfo = null;
    if (seatPlansCollection) {
      seatInfo = await seatPlansCollection
        .findOne(
          {
            $or: [
              { studentId: student.studentId },
              { studentId: String(student._id) },
            ],
          },
          {
            sort: { updatedAt: -1, createdAt: -1 },
            projection: { examName: 1, roomName: 1, roomNo: 1, seatNo: 1, benchNo: 1 },
          },
        )
        .catch(() => null);
    }

    let latestExamName = seatInfo?.examName || "";
    if (!latestExamName && examsCollection) {
      const latestExam = await examsCollection
        .findOne({}, { sort: { createdAt: -1 }, projection: { examName: 1, name: 1 } })
        .catch(() => null);
      latestExamName = latestExam?.examName || latestExam?.name || "";
    }

    return {
      type: "admit-card",
      status: active ? "Valid" : "Inactive",
      isValid: active,
      studentNameEnglish: student.studentNameEnglish || "",
      studentNameBangla: student.studentNameBangla || "",
      photo: student.studentImage || "",
      studentId: toEnglishDigits(student.studentId || ""),
      roll: toEnglishDigits(student.roll || ""),
      className,
      divisionName,
      sessionYear: toEnglishDigits(student.sessionYear || ""),
      examName: latestExamName,
      roomNo: seatInfo?.roomName || seatInfo?.roomNo || "",
      seatNo: seatInfo?.seatNo || seatInfo?.benchNo || "",
    };
  }

  async function verifyVoucher(code) {
    const compact = code.replace(/\s+/g, "");
    const flexRegex = buildFlexibleCodeRegex(compact);
    const idFilter = ObjectId.isValid(compact) ? [{ _id: new ObjectId(compact) }] : [];

    // 1. Income Voucher (`finance_incomes`)
    if (financeIncomesCollection) {
      const inc = await financeIncomesCollection
        .findOne(
          {
            $or: [
              { receiptNo: compact },
              ...(flexRegex ? [{ receiptNo: { $regex: flexRegex } }] : []),
              ...idFilter,
            ],
          },
          {
            projection: {
              receiptNo: 1,
              totalIncome: 1,
              amount: 1,
              date: 1,
              createdAt: 1,
              status: 1,
              items: 1,
              category: 1,
              paymentMethod: 1,
            },
          },
        )
        .catch(() => null);

      if (inc) {
        const rawStatus = String(inc.status || "approved").toLowerCase();
        const isRejected = ["rejected", "cancelled", "void"].includes(rawStatus);
        const categorySummary =
          Array.isArray(inc.items) && inc.items.length > 0
            ? inc.items
                .map((it) => it?.head)
                .filter(Boolean)
                .slice(0, 3)
                .join(", ")
            : inc.category || "Tuition / General Income";

        return {
          type: "voucher",
          voucherType: "Income Receipt",
          status: isRejected
            ? "Revoked"
            : rawStatus === "pending"
              ? "Pending"
              : "Paid",
          isValid: !isRejected,
          voucherNo: inc.receiptNo || String(inc._id),
          amount: Number(inc.totalIncome ?? inc.amount ?? 0),
          date: inc.date || inc.createdAt || "",
          category: categorySummary,
          paymentMethod: inc.paymentMethod || "",
        };
      }
    }

    // 2. Expense Voucher (`finance_expenses`)
    if (financeExpensesCollection) {
      const exp = await financeExpensesCollection
        .findOne(
          {
            $or: [
              { voucherNo: compact },
              ...(flexRegex ? [{ voucherNo: { $regex: flexRegex } }] : []),
              ...idFilter,
            ],
          },
          {
            projection: {
              voucherNo: 1,
              totalExpense: 1,
              amount: 1,
              date: 1,
              createdAt: 1,
              status: 1,
              category: 1,
              items: 1,
            },
          },
        )
        .catch(() => null);

      if (exp) {
        const rawStatus = String(exp.status || "approved").toLowerCase();
        const isRejected = ["rejected", "cancelled", "void"].includes(rawStatus);
        const categorySummary =
          exp.category ||
          (Array.isArray(exp.items) && exp.items.length > 0
            ? exp.items
                .map((it) => it?.head || it?.description)
                .filter(Boolean)
                .slice(0, 3)
                .join(", ")
            : "Institutional Expense");

        return {
          type: "voucher",
          voucherType: "Expense Voucher",
          status: isRejected
            ? "Revoked"
            : rawStatus === "pending"
              ? "Pending"
              : "Verified",
          isValid: !isRejected,
          voucherNo: exp.voucherNo || String(exp._id),
          amount: Number(exp.totalExpense ?? exp.amount ?? 0),
          date: exp.date || exp.createdAt || "",
          category: categorySummary,
        };
      }
    }

    // 3. Due Voucher (`finance_due_vouchers`)
    if (financeDueVouchersCollection) {
      const due = await financeDueVouchersCollection
        .findOne(
          {
            $or: [
              { voucherNo: compact },
              ...(flexRegex ? [{ voucherNo: { $regex: flexRegex } }] : []),
              ...idFilter,
            ],
          },
          {
            projection: {
              voucherNo: 1,
              totalDue: 1,
              amount: 1,
              createdAt: 1,
              status: 1,
            },
          },
        )
        .catch(() => null);

      if (due) {
        const rawStatus = String(due.status || "unpaid").toLowerCase();
        const isRevoked = ["cancelled", "void", "rejected"].includes(rawStatus);
        return {
          type: "voucher",
          voucherType: "Due Fee Voucher",
          status: isRevoked
            ? "Revoked"
            : rawStatus === "paid"
              ? "Paid"
              : "Verified",
          isValid: !isRevoked,
          voucherNo: due.voucherNo || String(due._id),
          amount: Number(due.totalDue ?? due.amount ?? 0),
          date: due.createdAt || "",
          category: "Student Due Statement",
        };
      }
    }

    // 4. Advance Slip (`finance_advances`)
    if (financeAdvancesCollection) {
      const adv = await financeAdvancesCollection
        .findOne(
          {
            $or: [
              { advanceNo: compact },
              ...(flexRegex ? [{ advanceNo: { $regex: flexRegex } }] : []),
              ...idFilter,
            ],
          },
          {
            projection: {
              advanceNo: 1,
              amount: 1,
              date: 1,
              createdAt: 1,
              status: 1,
            },
          },
        )
        .catch(() => null);

      if (adv) {
        const rawStatus = String(adv.status || "active").toLowerCase();
        const isRevoked = ["cancelled", "rejected", "void"].includes(rawStatus);
        return {
          type: "voucher",
          voucherType: "Advance Voucher",
          status: isRevoked ? "Revoked" : "Verified",
          isValid: !isRevoked,
          voucherNo: adv.advanceNo || String(adv._id),
          amount: Number(adv.amount ?? 0),
          date: adv.date || adv.createdAt || "",
          category: "Staff Advance",
        };
      }
    }

    // 5. Legacy `finance_receipts`
    if (receiptsCollection) {
      const rec = await receiptsCollection
        .findOne(
          {
            $or: [
              { receiptNo: compact },
              ...(flexRegex ? [{ receiptNo: { $regex: flexRegex } }] : []),
              ...idFilter,
            ],
          },
          {
            projection: {
              receiptNo: 1,
              amount: 1,
              totalAmount: 1,
              date: 1,
              createdAt: 1,
              category: 1,
            },
          },
        )
        .catch(() => null);

      if (rec) {
        return {
          type: "voucher",
          voucherType: "Official Receipt",
          status: "Paid",
          isValid: true,
          voucherNo: rec.receiptNo || String(rec._id),
          amount: Number(rec.totalAmount ?? rec.amount ?? 0),
          date: rec.date || rec.createdAt || "",
          category: rec.category || "Fee Receipt",
        };
      }
    }

    return null;
  }

  async function handleVerifyRequest(req, res) {
    try {
      const rawType = String(req.params.type || "").trim().toLowerCase();
      // Support both `:code` and multi-segment unencoded paths (e.g. `CODE/YYYY/COM-001`)
      const rawCode = Array.isArray(req.params.code)
        ? req.params.code.join("/")
        : req.params.code;
      const code = normalizeCodeInput(rawCode);

      if (!code || code.length > 120) {
        return res.status(400).json({
          success: false,
          message: "Invalid verification code.",
        });
      }

      let record = null;
      switch (rawType) {
        case "student":
        case "students":
          record = await verifyStudent(code);
          break;
        case "teacher":
        case "teachers":
          record = await verifyTeacher(code);
          break;
        case "staff":
        case "employee":
          record = await verifyStaff(code);
          break;
        case "certificate":
        case "certificates":
          record = await verifyCertificate(code);
          break;
        case "voucher":
        case "receipt":
        case "vouchers":
          record = await verifyVoucher(code);
          break;
        case "admit-card":
        case "admitcard":
        case "admit":
          record = await verifyAdmitCard(code);
          break;
        default:
          return res.status(400).json({
            success: false,
            message: `Unsupported verification type: ${rawType}`,
          });
      }

      if (!record) {
        return res.status(404).json({
          success: false,
          message: "Record not found",
        });
      }

      return res.status(200).json({
        success: true,
        verifiedAt: new Date().toISOString(),
        data: record,
      });
    } catch (error) {
      console.error("Public verification error:", error?.message || error);
      return res.status(500).json({
        success: false,
        message: "Verification service temporarily unavailable.",
      });
    }
  }

  // Primary public read-only verification endpoint (supports both encoded and unencoded slash codes)
  router.get("/api/public/verify/:type/:code", rateLimiter, handleVerifyRequest);
  router.get("/api/public/verify/:type/*code", rateLimiter, handleVerifyRequest);

  return router;
}

module.exports = createVerifyRoutes;
