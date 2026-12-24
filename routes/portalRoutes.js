const express = require("express");
const institutionConfig = require("../config/institutionConfig");
const { requireStudentOrParent } = require("../middleware/authMiddleware");
const {
  extractStudentProfile,
  getStudentLiveLedger,
  bnToEnDigits,
  formatMonthBn,
} = require("../utils/studentFinanceLedger");
const {
  isExcludedSubjectForClass,
  sortSubjectsByClassOrder,
} = require("../utils/subjectConfig");
const {
  evaluateStudentForMerit,
  evaluateStudentForModelTestMerit,
  getInstitutionalOverallGrade,
  getInstitutionalSubjectGrade,
  getSemesterMarkState,
  isModelTestOnlyRecord,
  normalizeExamKey,
  shouldExcludeSpokenEnglishForTerm,
} = require("../utils/resultCalculations");

function portalRoutes(collections, authHelpers, database) {
  const router = express.Router();
  const {
    studentsCollection,
    admissionCollection,
    studentAttendanceCollection,
    routinesCollection,
    seatPlansCollection,
    settingsCollection,
    marksCollection,
    syllabusCollection,
  } = collections;
  const noticesCollection = database.collection("notices");
  const { getAuthUser, resolveAuthorizedStudents, sanitizeYear } = authHelpers;

  const portalGuard = requireStudentOrParent(getAuthUser);

  const normalizeClassStr = (val = "") => {
    const s = String(val || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (s === "আমপারা/কায়দা" || s === "কায়দা/আমপারা" || s === "কায়দা / আমপারা") {
      return "কায়দা/আমপারা";
    }
    if (s === "নাযেরা" || s === "নাজেরা") return "নাজেরা";
    if (s === "অষ্টম" || s === "৮ম শ্রেণি" || s === "৮ম") return "অষ্টম";
    return s;
  };

  const formatStudentBrief = (student) => {
    const profile = extractStudentProfile(student);
    return {
      _id: String(student._id),
      studentId: profile.studentId,
      name: profile.name,
      studentNameBangla: student.studentNameBangla || "",
      studentNameEnglish: student.studentNameEnglish || "",
      className: profile.className,
      division: profile.division,
      divisionKey: profile.divisionKey,
      academyType: profile.academyType,
      residentialType: profile.residentialType,
      roll: profile.roll || "",
      sessionYear: sanitizeYear(student.sessionYear, "") || "",
      photo: profile.photo || "",
      fatherName: profile.fatherName || "",
      motherName: student.motherNameBangla || student.motherNameEnglish || "",
      guardianMobile: profile.fatherMobile || "",
      activity: student.activity || "active",
      status: student.status || "Approved",
    };
  };

  const resolvePublishFlags = (marksDocs = [], examTypeOrKey = "term1") => {
    if (!Array.isArray(marksDocs) || marksDocs.length === 0) {
      return {
        isPublished: false,
        isCTPublished: false,
        isModelTestPublished: false,
      };
    }
    const rawExamKey = normalizeExamKey(examTypeOrKey);
    const termKey = rawExamKey === "modelTest" ? "term1" : rawExamKey;

    const hasExplicitSemesterFlag = marksDocs.some(
      (m) => m?.[termKey] && typeof m[termKey].isPublished === "boolean",
    );
    const isPublished = hasExplicitSemesterFlag
      ? marksDocs.some((m) => m?.[termKey]?.isPublished === true)
      : marksDocs.some((m) => Boolean(m?.isPublished));

    const isCTPublished = marksDocs.some(
      (m) => m?.[termKey]?.isCTPublished === true,
    );

    const isModelTestPublished = marksDocs.some(
      (m) => m?.modelTest?.isPublished === true,
    );

    return { isPublished, isCTPublished, isModelTestPublished };
  };

  const deduplicateSubjectMarks = (marksArray = [], preferredClass = "") => {
    if (!Array.isArray(marksArray) || marksArray.length === 0) return [];
    const filtered = marksArray.filter(
      (item) => !isExcludedSubjectForClass(item, preferredClass || item?.class),
    );
    if (filtered.length <= 1) return filtered;

    const sorted = [...filtered].sort((a, b) => {
      const score = (item) => {
        let s = 0;
        if (preferredClass && preferredClass !== "N/A" && item.class === preferredClass)
          s += 100;
        if (
          item.isPublished ||
          item.term1?.isPublished ||
          item.term2?.isPublished ||
          item.annual?.isPublished
        ) {
          s += 50;
        }
        return s;
      };
      const diff = score(a) - score(b);
      if (diff !== 0) return diff;
      const ta = new Date(a.updatedAt || a.createdAt || 0).getTime() || 0;
      const tb = new Date(b.updatedAt || b.createdAt || 0).getTime() || 0;
      return ta - tb;
    });

    return Array.from(
      new Map(
        sorted.map((item) => [
          String(
            item.subjectCode ||
              item.subjectId ||
              item.subjectName ||
              item.subject ||
              "",
          ).trim(),
          item,
        ]),
      ).values(),
    );
  };

  /**
   * 1. অনুমোদিত শিক্ষার্থীদের তালিকা (শুধুমাত্র লগইনকৃত ইউজারের লিংকড শিক্ষার্থী)
   * Endpoints: GET /api/portal/children, GET /api/parent/children
   */
  const handleGetChildren = async (req, res) => {
    try {
      const { students } = await resolveAuthorizedStudents(
        req.authUser,
        req.query.studentId,
      );

      res.json({
        success: true,
        children: students.map(formatStudentBrief),
      });
    } catch (err) {
      console.error("GET /api/portal/children error:", err);
      res.status(500).json({
        success: false,
        message: "শিক্ষার্থীর তথ্য লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/children", portalGuard, handleGetChildren);
  router.get("/api/parent/children", portalGuard, handleGetChildren);

  /**
   * 2. ইউনিফাইড শিক্ষার্থী ও অভিভাবক পোর্টাল ওভারভিউ (১০০% লাইভ ডাটা, জিরো মক)
   * Endpoints: GET /api/portal/me, GET /api/parent/overview
   */
  const handleGetOverview = async (req, res) => {
    try {
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        req.query.studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি। অনুগ্রহ করে মাদরাসা অফিসে যোগাযোগ করুন।",
          children: [],
          student: null,
          attendance: null,
          finance: null,
          noticesSummary: { total: 0, recent: [] },
          examSummary: { upcomingCount: 0, latestExamTitle: null },
        });
      }

      const profile = extractStudentProfile(activeStudent);
      const studentIdStr = bnToEnDigits(String(activeStudent.studentId || "").trim());
      const strippedId = studentIdStr.replace(/^0+/, "");
      const attendanceIdValues = [studentIdStr];
      if (strippedId && strippedId !== studentIdStr) {
        attendanceIdValues.push(strippedId);
      }

      const [attendanceSessions, ledger, matchedNotices, allRoutines] =
        await Promise.all([
          studentAttendanceCollection
            .find({
              $or: [
                { "records.studentId": { $in: attendanceIdValues } },
                { "records.studentId": Number(strippedId) || -1 },
              ],
            })
            .sort({ date: -1 })
            .toArray()
            .catch(() => []),
          getStudentLiveLedger(collections, activeStudent),
          noticesCollection
            .find({
              isActive: { $ne: false },
              $or: [
                { audienceType: "all_students" },
                {
                  audienceType: "class_students",
                  targetClass: profile.className,
                },
                {
                  audienceType: "specific_student",
                  targetStudentId: { $in: attendanceIdValues },
                },
                { audienceType: "public" },
                { audienceType: { $exists: false } },
              ],
            })
            .sort({ publishDate: -1, createdAt: -1 })
            .limit(5)
            .toArray()
            .catch(() => []),
          routinesCollection
            .find({})
            .sort({ updatedAt: -1, _id: -1 })
            .toArray()
            .catch(() => []),
        ]);

      let totalDays = 0;
      let presentDays = 0;
      let absentDays = 0;
      let lateDays = 0;
      let lastStatus = null;
      let lastDate = null;

      for (const session of attendanceSessions) {
        const rec = Array.isArray(session.records)
          ? session.records.find((r) => {
              const rid = bnToEnDigits(String(r?.studentId || "").trim());
              return rid === studentIdStr || (strippedId && rid.replace(/^0+/, "") === strippedId);
            })
          : null;
        if (!rec) continue;
        totalDays++;
        const st = String(rec.status || "").toLowerCase();
        if (!lastStatus) {
          lastStatus = st || "present";
          lastDate = session.date || null;
        }
        if (st === "present") presentDays++;
        else if (st === "absent") absentDays++;
        else if (st === "late") lateDays++;
      }

      const attendancePercentage =
        totalDays > 0
          ? Math.round(((presentDays + lateDays) / totalDays) * 100)
          : null;

      const targetClassNorm = normalizeClassStr(profile.className);
      const matchedExamRoutines = allRoutines.filter((rt) => {
        if (!Array.isArray(rt.routineData)) return false;
        const divisionMatch =
          !rt.division ||
          rt.division === "all" ||
          rt.division === profile.divisionKey;
        if (!divisionMatch) return false;
        return rt.routineData.some(
          (row) => normalizeClassStr(row?.class) === targetClassNorm,
        );
      });

      const lastPayment = ledger?.paidVouchers?.[0] || null;
      const financeSummary = {
        totalDue: ledger?.summary?.netPayable ?? 0,
        currentDue: ledger?.summary?.currentDue ?? 0,
        monthlyDueTotal: ledger?.summary?.monthlyDueTotal ?? 0,
        sessionFeeDue: ledger?.summary?.sessionFeeDue ?? 0,
        lateFee: ledger?.summary?.lateFee ?? 0,
        discountAmount: ledger?.summary?.discountAmount ?? 0,
        dueMonthsCount: ledger?.summary?.dueMonthsCount ?? 0,
        totalPaid: ledger?.summary?.totalPaid ?? 0,
        totalExpected: ledger?.summary?.totalExpected ?? 0,
        paidVouchersCount: ledger?.paidVouchers?.length ?? 0,
        hasDue: (ledger?.summary?.netPayable ?? 0) > 0,
        status: (ledger?.summary?.netPayable ?? 0) > 0 ? "due" : "paid",
        lastPaymentAmount: lastPayment ? lastPayment.totalIncome : 0,
        lastPaymentDate: lastPayment ? lastPayment.date : null,
        lastReceiptNo: lastPayment ? lastPayment.receiptNo : null,
      };

      res.json({
        success: true,
        unlinked: false,
        children: students.map(formatStudentBrief),
        student: formatStudentBrief(activeStudent),
        attendance: {
          totalDays,
          presentDays,
          absentDays,
          lateDays,
          percentage: attendancePercentage,
          lastStatus,
          lastDate,
        },
        finance: financeSummary,
        examSummary: {
          upcomingCount: matchedExamRoutines.length,
          latestExamTitle: matchedExamRoutines[0]?.examTitle || null,
        },
        noticesSummary: {
          total: matchedNotices.length,
          recent: matchedNotices.map((n) => ({
            _id: String(n._id),
            title: n.title || "",
            category: n.category || "general",
            audienceType: n.audienceType || "public",
            senderRole: n.senderRole || "admin",
            senderName: n.senderName || n.createdBy || "প্রশাসন",
            publishDate: n.publishDate || n.createdAt || null,
          })),
        },
      });
    } catch (err) {
      console.error("GET /api/portal/me error:", err);
      res.status(500).json({
        success: false,
        message: "পোর্টাল তথ্য লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/me", portalGuard, handleGetOverview);
  router.get("/api/parent/overview", portalGuard, handleGetOverview);

  /**
   * 3. শিক্ষার্থীর প্রকৃত ডিজিটাল হাজিরা রিপোর্ট
   * Endpoints: GET /api/portal/attendance, GET /api/parent/attendance
   */
  const handleGetAttendance = async (req, res) => {
    try {
      const { studentId, month } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
          stats: { totalDays: 0, presentCount: 0, absentCount: 0, lateCount: 0, rate: null },
          availableMonths: [],
          records: [],
        });
      }

      const studentIdStr = bnToEnDigits(String(activeStudent.studentId || "").trim());
      const strippedId = studentIdStr.replace(/^0+/, "");
      const attendanceIdValues = [studentIdStr];
      if (strippedId && strippedId !== studentIdStr) {
        attendanceIdValues.push(strippedId);
      }

      const allSessions = await studentAttendanceCollection
        .find({
          $or: [
            { "records.studentId": { $in: attendanceIdValues } },
            { "records.studentId": Number(strippedId) || -1 },
          ],
        })
        .sort({ date: -1 })
        .toArray();

      const monthSet = new Set();
      const matchedSessions = [];

      for (const s of allSessions) {
        const studentRec = Array.isArray(s.records)
          ? s.records.find((r) => {
              const rid = bnToEnDigits(String(r?.studentId || "").trim());
              return (
                rid === studentIdStr ||
                (strippedId && rid.replace(/^0+/, "") === strippedId)
              );
            })
          : null;
        if (!studentRec) continue;

        const dateStr = String(s.date || "");
        if (/^\d{4}-\d{2}/.test(dateStr)) {
          monthSet.add(dateStr.slice(0, 7));
        }

        if (month && month !== "all" && !dateStr.startsWith(String(month))) {
          continue;
        }
        matchedSessions.push({ session: s, rec: studentRec });
      }

      const daysBn = [
        "রবিবার",
        "সোমবার",
        "মঙ্গলবার",
        "বুধবার",
        "বৃহস্পতিবার",
        "শুক্রবার",
        "শনিবার",
      ];

      let presentCount = 0;
      let absentCount = 0;
      let lateCount = 0;

      const dailyRecords = matchedSessions.map(({ session, rec }) => {
        const status = String(rec.status || "present").toLowerCase();
        if (status === "present") presentCount++;
        else if (status === "absent") absentCount++;
        else if (status === "late") lateCount++;

        const dateObj = session.date ? new Date(session.date) : null;
        const dayName =
          dateObj && !Number.isNaN(dateObj.getTime())
            ? daysBn[dateObj.getDay()] || ""
            : "";

        return {
          date: session.date || "",
          day: dayName,
          status,
          remarks: rec.remarks || "",
          className: session.className || extractStudentProfile(activeStudent).className,
        };
      });

      const totalDays = dailyRecords.length;
      const rate =
        totalDays > 0
          ? Math.round(((presentCount + lateCount) / totalDays) * 100)
          : null;

      const availableMonths = Array.from(monthSet)
        .sort((a, b) => b.localeCompare(a))
        .map((ym) => ({ id: ym, label: formatMonthBn(ym) }));

      res.json({
        success: true,
        unlinked: false,
        children: students.map(formatStudentBrief),
        student: formatStudentBrief(activeStudent),
        stats: {
          totalDays,
          presentCount,
          absentCount,
          lateCount,
          rate,
        },
        availableMonths,
        records: dailyRecords,
      });
    } catch (err) {
      console.error("GET /api/portal/attendance error:", err);
      res.status(500).json({
        success: false,
        message: "হাজিরা তথ্য লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/attendance", portalGuard, handleGetAttendance);
  router.get("/api/parent/attendance", portalGuard, handleGetAttendance);

  /**
   * 4. লাইভ ফিন্যান্স ওভারভিউ, সকল পরিশোধিত ভাউচার এবং ডাইনামিক বকেয়া ভাউচার
   * Endpoints: GET /api/portal/finance, GET /api/parent/payments
   */
  const handleGetFinance = async (req, res) => {
    try {
      const { studentId } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
          summary: null,
          unpaidMonths: [],
          paidVouchers: [],
          printableDueVoucher: null,
        });
      }

      const ledger = await getStudentLiveLedger(collections, activeStudent);

      res.json({
        success: true,
        unlinked: false,
        children: students.map(formatStudentBrief),
        student: formatStudentBrief(activeStudent),
        referenceDate: ledger.referenceDate,
        activeSessionYear: ledger.activeSessionYear,
        rates: ledger.rates,
        summary: ledger.summary,
        unpaidMonths: ledger.unpaidMonths,
        paidVouchers: ledger.paidVouchers,
        activeDueVoucher: ledger.activeDueVoucher,
        printableDueVoucher: ledger.printableDueVoucher,
      });
    } catch (err) {
      console.error("GET /api/portal/finance error:", err);
      res.status(500).json({
        success: false,
        message: "আর্থিক হিসাব ও ভাউচার লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/finance", portalGuard, handleGetFinance);
  router.get("/api/parent/payments", portalGuard, handleGetFinance);

  /**
   * 5. বকেয়া-নিয়ন্ত্রিত (Due-Gated) ও প্রকাশিত ফলাফল পত্র API
   * Endpoint: GET /api/portal/results
   */
  router.get("/api/portal/results", portalGuard, async (req, res) => {
    try {
      const { studentId, year, examType, term, tab } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
        });
      }

      const studentBrief = formatStudentBrief(activeStudent);
      const ledger = await getStudentLiveLedger(collections, activeStudent);
      const dueAmount = ledger?.summary?.netPayable ?? 0;

      // STRICT BACKEND DUE GATE: বকেয়া > ০ হলে ফলাফল ব্লক
      if (dueAmount > 0) {
        return res.status(403).json({
          success: false,
          blockedByDue: true,
          dueAmount,
          dueMonthsCount: ledger?.summary?.dueMonthsCount ?? 0,
          sessionFeeDue: ledger?.summary?.sessionFeeDue ?? 0,
          lateFee: ledger?.summary?.lateFee ?? 0,
          dueVoucherPath: `/dashboard/parent/payments?studentId=${encodeURIComponent(studentBrief.studentId)}#due-voucher`,
          student: studentBrief,
          children: students.map(formatStudentBrief),
          message: `আপনার মোট ৳ ${dueAmount.toLocaleString("bn-BD")} বকেয়া রয়েছে। ফলাফল পত্র দেখার ও প্রিন্ট করার জন্য সম্পূর্ণ বকেয়া পরিশোধ করুন।`,
        });
      }

      const currentExam = examType || term || "term1";
      const examKeyForPublish = normalizeExamKey(currentExam);
      const rawScope = String(tab || "term").trim().toLowerCase();
      const requestedScope =
        rawScope === "modeltest" ||
        rawScope === "model_test" ||
        rawScope === "model-test" ||
        examKeyForPublish === "modelTest"
          ? "modelTest"
          : rawScope === "ct"
            ? "ct"
            : "term";

      const targetYear = sanitizeYear(
        year || activeStudent.sessionYear,
        institutionConfig.academics.currentSessionBn,
      );
      const canonicalStudentId = String(activeStudent.studentId || "").trim();
      const studentClass = studentBrief.className;

      const allStudentMarksForYear = await marksCollection
        .find({
          studentId: canonicalStudentId,
          year: { $regex: new RegExp(`^${targetYear}`) },
        })
        .toArray();

      const classMatchedMarks =
        studentClass && studentClass !== "N/A"
          ? allStudentMarksForYear.filter((m) => m.class === studentClass)
          : allStudentMarksForYear;
      const rawMarksList =
        classMatchedMarks.length > 0 ? classMatchedMarks : allStudentMarksForYear;

      let syllabusMap = null;
      if (studentClass && studentClass !== "N/A" && syllabusCollection) {
        const doc = await syllabusCollection
          .findOne({ class: studentClass })
          .catch(() => null);
        if (doc && Array.isArray(doc.subjects) && doc.subjects.length > 0) {
          syllabusMap = { [studentClass]: doc.subjects };
        }
      }

      const marksList = sortSubjectsByClassOrder(
        deduplicateSubjectMarks(rawMarksList, studentClass),
        studentClass,
        syllabusMap,
        (item) => item?.subject,
      );

      const { isPublished, isCTPublished, isModelTestPublished } =
        resolvePublishFlags(marksList, examKeyForPublish);

      const isScopePublished =
        requestedScope === "modelTest"
          ? isModelTestPublished
          : requestedScope === "ct"
            ? isCTPublished
            : isPublished;

      if (!isScopePublished) {
        return res.status(200).json({
          success: true,
          blockedByDue: false,
          dueAmount: 0,
          isPublished,
          isCTPublished,
          isModelTestPublished,
          isScopePublished: false,
          year: targetYear,
          student: studentBrief,
          children: students.map(formatStudentBrief),
          results: [],
          summary: null,
          message:
            requestedScope === "modelTest"
              ? "এই শিক্ষাবর্ষের মডেল টেস্ট ফলাফল এখনো প্রকাশিত হয়নি।"
              : requestedScope === "ct"
                ? "এই পরীক্ষার সিটি (Class Test) ফলাফল এখনো প্রকাশিত হয়নি।"
                : "এই পরীক্ষার ফলাফল এখনো প্রকাশিত হয়নি। প্রকাশিত হলে এখানে দেখা যাবে।",
        });
      }

      const results = marksList.map((item) => ({
        subject: item.subject,
        term1: item.term1 || {},
        term2: item.term2 || {},
        annual: item.annual || {},
        modelTest: item.modelTest || {},
        isPublished: item.isPublished,
      }));

      // মেধাস্থান (Merit Position) হিসাব
      let meritPosition = "-";
      let modelTestMeritPosition = "-";
      try {
        if (studentClass && studentClass !== "N/A") {
          const classStudentQuery = {
            $or: [
              { "divisionAcademy.class": studentClass },
              { "divisionHifz.class": studentClass },
              { "divisionPreHifz.class": studentClass },
              { "officeUse.recommendedClass": studentClass },
              { class: studentClass },
            ],
            status: { $regex: /^approved$/i },
            activity: "active",
          };
          const [allClassStudents, allClassMarks] = await Promise.all([
            studentsCollection.find(classStudentQuery).toArray(),
            marksCollection
              .find({
                class: studentClass,
                year: { $regex: new RegExp(`^${targetYear}`) },
              })
              .toArray(),
          ]);

          const marksByStudent = {};
          allClassMarks.forEach((m) => {
            const sid = String(m.studentId);
            if (!marksByStudent[sid]) marksByStudent[sid] = [];
            marksByStudent[sid].push(m);
          });

          const studentCalculations = [];
          allClassStudents.forEach((cs) => {
            const sid = String(cs.studentId);
            const subMarks = deduplicateSubjectMarks(
              marksByStudent[sid] || [],
              studentClass,
            );
            if (subMarks.length === 0) return;
            const evalRes = evaluateStudentForMerit(subMarks, examKeyForPublish);
            if (evalRes.totalSubs === 0) return;
            studentCalculations.push({
              studentId: sid,
              roll: cs.roll || "999999",
              totalMarks: evalRes.totalMarks,
              gpa: evalRes.gpa,
              isPassed: evalRes.isPassed,
            });
          });

          const passedStudents = studentCalculations
            .filter((sc) => sc.isPassed)
            .sort((a, b) => {
              if (b.totalMarks !== a.totalMarks) return b.totalMarks - a.totalMarks;
              if (Math.abs(b.gpa - a.gpa) > 0.001) return b.gpa - a.gpa;
              return (parseInt(a.roll, 10) || 999999) - (parseInt(b.roll, 10) || 999999);
            });

          const meritRankMap = new Map();
          passedStudents.forEach((st, idx) => {
            if (idx > 0 && st.totalMarks === passedStudents[idx - 1].totalMarks) {
              meritRankMap.set(st.studentId, meritRankMap.get(passedStudents[idx - 1].studentId));
            } else {
              meritRankMap.set(st.studentId, idx + 1);
            }
          });
          if (meritRankMap.has(canonicalStudentId)) {
            meritPosition = meritRankMap.get(canonicalStudentId);
          }

          const mtCalcs = [];
          allClassStudents.forEach((cs) => {
            const sid = String(cs.studentId);
            const subMarks = deduplicateSubjectMarks(
              marksByStudent[sid] || [],
              studentClass,
            );
            const mtEval = evaluateStudentForModelTestMerit(subMarks);
            if (!mtEval.isAbsentAll && !mtEval.isPartialAbsent && mtEval.totalMarks > 0) {
              mtCalcs.push({
                studentId: sid,
                roll: cs.roll || "999999",
                totalMarks: mtEval.totalMarks,
              });
            }
          });
          mtCalcs.sort((a, b) => {
            if (b.totalMarks !== a.totalMarks) return b.totalMarks - a.totalMarks;
            return (parseInt(a.roll, 10) || 999999) - (parseInt(b.roll, 10) || 999999);
          });
          const mtRankMap = new Map();
          mtCalcs.forEach((st, idx) => {
            if (idx > 0 && st.totalMarks === mtCalcs[idx - 1].totalMarks) {
              mtRankMap.set(st.studentId, mtRankMap.get(mtCalcs[idx - 1].studentId));
            } else {
              mtRankMap.set(st.studentId, idx + 1);
            }
          });
          if (mtRankMap.has(canonicalStudentId)) {
            modelTestMeritPosition = mtRankMap.get(canonicalStudentId);
          }
        }
      } catch (meritErr) {
        console.error("Portal merit calc error:", meritErr);
      }

      const examKey = examKeyForPublish === "modelTest" ? "term1" : examKeyForPublish;
      let sumMarks = 0;
      let sumPoints = 0;
      let absCount = 0;
      let failCount = 0;

      const filteredResultsForSummary = results.filter(
        (r) =>
          !isModelTestOnlyRecord(r) &&
          !shouldExcludeSpokenEnglishForTerm(r, examKey),
      );

      const subjectRows = filteredResultsForSummary.map((r) => {
        const td = r[examKey] || {};
        const state = getSemesterMarkState(td);
        const isAbs = state.status === "absent" || state.status === "empty";
        const ct = isAbs ? 0 : state.ct;
        const exam = isAbs ? 0 : state.exam;
        const total = isAbs ? 0 : state.total;
        const { grade, point } = getInstitutionalSubjectGrade(total, isAbs);

        if (isAbs) {
          absCount++;
        } else {
          sumMarks += total;
          sumPoints += point;
          if (total < 40) failCount++;
        }

        return {
          subject: r.subject,
          ct: isAbs ? "অনুপস্থিত" : ct,
          exam: isAbs ? "অনুপস্থিত" : exam,
          total: isAbs ? "অনুপস্থিত" : total,
          grade,
          point: isAbs ? "-" : point,
          isAbsent: isAbs,
        };
      });

      const subCount = subjectRows.length;
      const isAbsentAll = subCount === 0 || absCount === subCount;
      const hasFailed = failCount > 0;
      const isPassed = subCount > 0 && !hasFailed && absCount === 0;
      const gpa =
        isPassed && subCount > 0
          ? Number(Math.min(5.0, sumPoints / subCount).toFixed(2))
          : hasFailed
            ? 0.0
            : "-";
      const summaryGrade = isPassed
        ? getInstitutionalOverallGrade(gpa, true)
        : hasFailed
          ? "F"
          : isAbsentAll
            ? "অনুঃ"
            : "অসম্পূর্ণ";
      const summaryStatus = isPassed
        ? "উত্তীর্ণ"
        : hasFailed
          ? "অকৃতকার্য"
          : isAbsentAll
            ? "অনুপস্থিত"
            : "অসম্পূর্ণ";

      res.status(200).json({
        success: true,
        blockedByDue: false,
        dueAmount: 0,
        isPublished,
        isCTPublished,
        isModelTestPublished,
        isScopePublished: true,
        year: targetYear,
        meritPosition,
        modelTestMeritPosition,
        student: studentBrief,
        children: students.map(formatStudentBrief),
        summary: {
          examKey,
          subjectCount: subCount,
          totalMarks: sumMarks,
          maxTotalMarks: subCount * 100,
          percentage:
            subCount > 0
              ? Number(((sumMarks / (subCount * 100)) * 100).toFixed(2))
              : 0,
          gpa,
          grade: summaryGrade,
          status: summaryStatus,
          isPassed,
          hasFailed,
          isAbsentAll,
          absentCount: absCount,
          failedCount: failCount,
          subjectRows,
        },
        results,
      });
    } catch (err) {
      console.error("GET /api/portal/results error:", err);
      res.status(500).json({
        success: false,
        message: "ফলাফল লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * 6. বকেয়া-নিয়ন্ত্রিত (Due-Gated) প্রবেশপত্র (Admit Card) API
   * Endpoint: GET /api/portal/admit-card
   */
  router.get("/api/portal/admit-card", portalGuard, async (req, res) => {
    try {
      const { studentId, examName: requestedExamName } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
          exams: [],
          admitCard: null,
        });
      }

      const studentBrief = formatStudentBrief(activeStudent);
      const examTitlesRaw = await routinesCollection
        .distinct("examTitle")
        .catch(() => []);
      const exams = examTitlesRaw.filter(Boolean);

      const ledger = await getStudentLiveLedger(collections, activeStudent);
      const dueAmount = ledger?.summary?.netPayable ?? 0;

      // STRICT BACKEND DUE GATE: বকেয়া > ০ হলে প্রবেশপত্র ব্লক
      if (dueAmount > 0) {
        return res.status(403).json({
          success: false,
          blockedByDue: true,
          dueAmount,
          dueMonthsCount: ledger?.summary?.dueMonthsCount ?? 0,
          sessionFeeDue: ledger?.summary?.sessionFeeDue ?? 0,
          lateFee: ledger?.summary?.lateFee ?? 0,
          dueVoucherPath: `/dashboard/parent/payments?studentId=${encodeURIComponent(studentBrief.studentId)}#due-voucher`,
          student: studentBrief,
          children: students.map(formatStudentBrief),
          exams,
          admitCard: null,
          message: `আপনার মোট ৳ ${dueAmount.toLocaleString("bn-BD")} বকেয়া রয়েছে। প্রবেশপত্র (Admit Card) দেখার ও প্রিন্ট করার জন্য সম্পূর্ণ বকেয়া পরিশোধ করুন।`,
        });
      }

      const activeExamName =
        (requestedExamName && String(requestedExamName).trim()) ||
        exams[0] ||
        "";

      if (!activeExamName) {
        return res.status(200).json({
          success: true,
          blockedByDue: false,
          dueAmount: 0,
          student: studentBrief,
          children: students.map(formatStudentBrief),
          exams: [],
          admitCard: null,
          message: "বর্তমানে কোনো পরীক্ষার রুটিন প্রকাশিত হয়নি।",
        });
      }

      const [routines, seatPlan, admitCardSettingsDoc] = await Promise.all([
        routinesCollection.find({ examTitle: activeExamName }).toArray(),
        seatPlansCollection.findOne({
          $or: [
            { studentId: activeStudent.studentId },
            { studentId: String(activeStudent._id) },
          ],
        }),
        settingsCollection.findOne({ type: "admit_card_settings" }),
      ]);

      const admitCardSettings = admitCardSettingsDoc || {
        examCenter: `${institutionConfig.name.bn}, ${institutionConfig.address.shortBn}`,
        instructions: [
          "পরীক্ষা শুরু হওয়ার ২০ মিনিট পূর্বে পরীক্ষা কক্ষে প্রবেশ করে নিজ আসনে বসতে হবে",
          "এডমিট কার্ড, আইডি কার্ড সাথে নিয়ে আসতে হবে",
          "মাদরাসার ড্রেস পরে আসতে হবে",
          "কলম/পেন্সিল, রাবারসহ প্রয়োজনীয় জিনিস সাথে আনতে হবে",
        ],
        signatures: {
          principal: institutionConfig.assets.principalSignature,
          controller: institutionConfig.assets.controllerSignature,
        },
      };

      const routine =
        routines.find(
          (r) => r.division === studentBrief.divisionKey || r.division === "all",
        ) || routines[0];

      let routineList = [];
      if (
        routine &&
        Array.isArray(routine.dates) &&
        Array.isArray(routine.routineData)
      ) {
        const classRoutine = routine.routineData.find(
          (r) =>
            normalizeClassStr(r?.class) ===
            normalizeClassStr(studentBrief.className),
        );
        if (classRoutine && classRoutine.subjects) {
          routineList = routine.dates
            .map((d) => ({
              date: d.gregorian,
              day: d.day,
              subject: classRoutine.subjects[d.id] || "",
            }))
            .filter(
              (row) =>
                row.subject &&
                row.subject.trim() !== "" &&
                row.subject !== "—",
            );
        }
      }

      const admitCard = {
        _id: String(activeStudent._id),
        studentId: activeStudent.studentId,
        roll:
          activeStudent.officeUse?.rollNumber ||
          activeStudent.roll ||
          seatPlan?.roll ||
          "N/A",
        studentNameBangla:
          activeStudent.studentNameBangla ||
          activeStudent.studentNameEnglish ||
          "N/A",
        studentNameEnglish: activeStudent.studentNameEnglish || "N/A",
        fatherNameBangla:
          activeStudent.fatherNameBangla ||
          activeStudent.fatherNameEnglish ||
          "N/A",
        fatherNameEnglish: activeStudent.fatherNameEnglish || "N/A",
        studentImage:
          activeStudent.studentImage || activeStudent.photoUrl || "",
        sessionYear: sanitizeYear(
          activeStudent.sessionYear,
          institutionConfig.academics.currentSessionBn,
        ),
        divisionName: studentBrief.division,
        divisionKey: studentBrief.divisionKey,
        className: studentBrief.className,
        academyType: studentBrief.academyType,
        upazila:
          activeStudent.currentAddress?.thana ||
          activeStudent.permanentAddress?.thana ||
          institutionConfig.address.campusAddressBn,
        district:
          activeStudent.currentAddress?.district ||
          activeStudent.permanentAddress?.district ||
          institutionConfig.address.shortBn,
        hallNo:
          seatPlan?.room ||
          seatPlan?.building ||
          activeStudent.seatPlan?.hallNo ||
          activeStudent.hallNo ||
          "—",
        seatNo:
          seatPlan?.seatNo ||
          activeStudent.seatPlan?.seatNo ||
          activeStudent.seatNo ||
          "—",
        examName: activeExamName,
        examTime:
          routine?.note || "সকাল ৯:০০ টা হইতে দুপুর ১২:০০ টা পর্যন্ত",
        examCenter: admitCardSettings.examCenter,
        routine: routineList.length > 0 ? routineList : null,
        instructions: admitCardSettings.instructions || [],
        signatures: admitCardSettings.signatures || {},
      };

      res.status(200).json({
        success: true,
        blockedByDue: false,
        dueAmount: 0,
        student: studentBrief,
        children: students.map(formatStudentBrief),
        exams,
        selectedExam: activeExamName,
        admitCard,
      });
    } catch (err) {
      console.error("GET /api/portal/admit-card error:", err);
      res.status(500).json({
        success: false,
        message: "প্রবেশপত্র লোড করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * 7. শিক্ষার্থী-নির্দিষ্ট পরীক্ষার রুটিন (শুধুমাত্র নিজস্ব শ্রেণি ও বিভাগের)
   * Endpoints: GET /api/portal/exam-routine, GET /api/parent/routines
   */
  const handleGetExamRoutine = async (req, res) => {
    try {
      const { studentId } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
          examRoutines: [],
        });
      }

      const studentBrief = formatStudentBrief(activeStudent);
      const targetClassNorm = normalizeClassStr(studentBrief.className);

      const [dbRoutines, seatPlan] = await Promise.all([
        routinesCollection
          .find({})
          .sort({ updatedAt: -1, _id: -1 })
          .toArray()
          .catch(() => []),
        seatPlansCollection
          .findOne({
            $or: [
              { studentId: activeStudent.studentId },
              { studentId: String(activeStudent._id) },
            ],
          })
          .catch(() => null),
      ]);

      const examRoutines = [];

      for (const ex of dbRoutines) {
        if (!Array.isArray(ex.routineData) || !Array.isArray(ex.dates)) continue;

        const divisionMatch =
          !ex.division ||
          ex.division === "all" ||
          ex.division === studentBrief.divisionKey;
        if (!divisionMatch) continue;

        const classRow = ex.routineData.find(
          (row) => normalizeClassStr(row?.class) === targetClassNorm,
        );
        if (!classRow || !classRow.subjects) continue;

        const schedule = ex.dates
          .map((d) => {
            const rawSubject = classRow.subjects[d.id];
            const cleanSub = String(rawSubject || "").trim();
            return {
              id: d.id,
              date: d.gregorian || "",
              hijri: d.hijri || "",
              day: d.day || "",
              subject: cleanSub,
            };
          })
          .filter(
            (row) =>
              row.subject !== "" &&
              row.subject !== "—" &&
              row.subject !== "-" &&
              row.subject !== "N/A",
          );

        if (schedule.length === 0) continue;

        examRoutines.push({
          _id: String(ex._id),
          examTitle: ex.examTitle || "পরীক্ষা",
          hijriYear: ex.hijriYear || "",
          gregorianYear: ex.gregorianYear || "",
          note: ex.note || "",
          division: ex.division || "all",
          className: classRow.class || studentBrief.className,
          updatedAt: ex.updatedAt || ex.createdAt || null,
          schedule,
        });
      }

      res.json({
        success: true,
        unlinked: false,
        children: students.map(formatStudentBrief),
        student: {
          ...studentBrief,
          hallNo:
            seatPlan?.room ||
            seatPlan?.building ||
            activeStudent.seatPlan?.hallNo ||
            activeStudent.hallNo ||
            "",
          seatNo:
            seatPlan?.seatNo ||
            activeStudent.seatPlan?.seatNo ||
            activeStudent.seatNo ||
            "",
        },
        examRoutines,
      });
    } catch (err) {
      console.error("GET /api/portal/exam-routine error:", err);
      res.status(500).json({
        success: false,
        message: "পরীক্ষার রুটিন লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/exam-routine", portalGuard, handleGetExamRoutine);
  router.get("/api/parent/routines", portalGuard, handleGetExamRoutine);

  /**
   * 8. লাইভ রিড-অনলি ভর্তি প্রোফাইল (ভর্তি ফরমের সকল ফিল্ড, জিরো হার্ডকোডেড ফলব্যাক)
   * Endpoints: GET /api/portal/profile, GET /api/parent/child-profile
   */
  const handleGetProfile = async (req, res) => {
    try {
      const { studentId } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
        });
      }

      const [admissionDoc, seatPlan] = await Promise.all([
        admissionCollection && activeStudent.studentId
          ? admissionCollection
              .findOne({ studentId: activeStudent.studentId })
              .catch(() => null)
          : Promise.resolve(null),
        seatPlansCollection
          .findOne({
            $or: [
              { studentId: activeStudent.studentId },
              { studentId: String(activeStudent._id) },
            ],
          })
          .catch(() => null),
      ]);

      // Merge admission doc underneath live student doc so live student edits always take priority
      const merged = {
        ...(admissionDoc || {}),
        ...activeStudent,
        currentAddress: {
          ...(admissionDoc?.currentAddress || {}),
          ...(typeof activeStudent.currentAddress === "object"
            ? activeStudent.currentAddress
            : {}),
        },
        permanentAddress: {
          ...(admissionDoc?.permanentAddress || {}),
          ...(typeof activeStudent.permanentAddress === "object"
            ? activeStudent.permanentAddress
            : {}),
        },
        attachments: {
          ...(admissionDoc?.attachments || {}),
          ...(activeStudent.attachments || {}),
        },
        officeUse: {
          ...(admissionDoc?.officeUse || {}),
          ...(activeStudent.officeUse || {}),
        },
      };

      const brief = formatStudentBrief(merged);

      res.json({
        success: true,
        unlinked: false,
        children: students.map(formatStudentBrief),
        student: {
          _id: String(activeStudent._id),
          studentId: brief.studentId,
          roll: brief.roll || "",
          sessionYear: brief.sessionYear || "",
          status: merged.status || "",
          activity: merged.activity || "active",
          className: brief.className,
          division: brief.division,
          divisionKey: brief.divisionKey,
          academyType: brief.academyType,
          residentialType: brief.residentialType,
          section: merged.section || "",
          shift: merged.shift || "",
          updatedAt: merged.updatedAt || merged.createdAt || null,

          // ১. ব্যক্তিগত ও জন্ম তথ্য
          studentImage: merged.studentImage || merged.photoUrl || "",
          studentNameBangla: merged.studentNameBangla || "",
          studentNameEnglish: merged.studentNameEnglish || "",
          studentNameArabic: merged.studentNameArabic || "",
          dateOfBirth: merged.dateOfBirth || "",
          age: merged.age || "",
          gender: merged.gender || "",
          birthCertificateNo: merged.birthCertificateNo || "",
          bloodGroup: merged.bloodGroup || "",
          weight: merged.weight || "",
          height: merged.height || "",
          nationality: merged.nationality || "",

          // ২. ঠিকানা ও রেফারেন্স
          currentAddress:
            typeof merged.currentAddress === "string"
              ? merged.currentAddress
              : merged.currentAddress || {},
          permanentAddress:
            typeof merged.permanentAddress === "string"
              ? merged.permanentAddress
              : merged.permanentAddress || {},
          referenceName: merged.referenceName || "",
          referenceMobile: merged.referenceMobile || "",

          // ৩. বিভাগ ও একাডেমিক তথ্য
          divisionPreHifz: merged.divisionPreHifz || { active: false },
          divisionHifz: merged.divisionHifz || { active: false },
          divisionAcademy: merged.divisionAcademy || { active: false },
          teacherName: merged.teacherName || "",
          hallNo:
            seatPlan?.room ||
            seatPlan?.building ||
            merged.seatPlan?.hallNo ||
            merged.hallNo ||
            "",
          seatNo:
            seatPlan?.seatNo ||
            merged.seatPlan?.seatNo ||
            merged.seatNo ||
            "",

          // ৪. পূর্ববর্তী শিক্ষাপ্রতিষ্ঠান
          previousInstitutionName: merged.previousInstitutionName || "",
          previousInstitutionAddress: merged.previousInstitutionAddress || "",
          previousInstitutionPrincipalMobile:
            merged.previousInstitutionPrincipalMobile || "",
          reasonForLeaving: merged.reasonForLeaving || "",
          previousClass: merged.previousClass || "",
          transferCertificateNo: merged.transferCertificateNo || "",
          leavingDate: merged.leavingDate || "",

          // ৫. স্বাস্থ্য, অভ্যাস ও তারবিয়াত
          tarbiyah: {
            physicalProblem: merged.physicalProblem || "",
            physicalProblemDetails: merged.physicalProblemDetails || "",
            cleanlinessLover: merged.cleanlinessLover || "",
            foodReluctance: merged.foodReluctance || "",
            favFoodType: merged.favFoodType || "",
            prayerHabit: merged.prayerHabit || "",
            sleepTime: merged.sleepTime || "",
            wakeUpTime: merged.wakeUpTime || "",
            favThing: merged.favThing || "",
            anxietyReason: merged.anxietyReason || "",
          },

          // ৬. পিতামাতা ও অভিভাবকের তথ্য
          guardianImage: merged.guardianImage || "",
          father: {
            nameBangla: merged.fatherNameBangla || "",
            nameEnglish: merged.fatherNameEnglish || "",
            nid: merged.fatherNid || "",
            mobile: merged.fatherMobile || "",
            status: merged.fatherStatus || "",
            profession: merged.fatherProfession || merged.fatherOccupation || "",
            email: merged.fatherEmail || "",
          },
          mother: {
            nameBangla: merged.motherNameBangla || "",
            nameEnglish: merged.motherNameEnglish || "",
            nid: merged.motherNid || "",
            mobile: merged.motherMobile || "",
            status: merged.motherStatus || "",
            profession: merged.motherProfession || "",
            email: merged.motherEmail || "",
          },
          guardian: {
            name: merged.guardianNameAbsentParents || merged.guardianName || "",
            relation: merged.guardianRelation || "",
            nid: merged.guardianNid || "",
            profession: merged.guardianProfession || "",
            email: merged.guardianEmail || "",
            mobile: merged.guardianMobile || "",
            annualIncome: merged.guardianAnnualIncome || "",
            annualIncomeWords: merged.guardianAnnualIncomeWords || "",
          },

          // ৭. ভর্তির অতিরিক্ত তথ্য ও সংযুক্ত কাগজপত্র
          admissionReason: merged.admissionReason || "",
          primaryContactMethod: merged.primaryContactMethod || "",
          infoSource: merged.infoSource || "",
          applicantSignatureDate: merged.applicantSignatureDate || "",
          attachments: merged.attachments || {},
          officeUse: {
            recommendedClass: merged.officeUse?.recommendedClass || "",
            rollNumber: merged.officeUse?.rollNumber || "",
          },
        },
      });
    } catch (err) {
      console.error("GET /api/portal/profile error:", err);
      res.status(500).json({
        success: false,
        message: "ভর্তি প্রোফাইল লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/profile", portalGuard, handleGetProfile);
  router.get("/api/parent/child-profile", portalGuard, handleGetProfile);

  /**
   * 9. শিক্ষার্থী ও অভিভাবক অফিসিয়াল নোটিশ ইনবক্স (অ্যাডমিন ও শ্রেণি শিক্ষকের টার্গেটেড নোটিশ)
   * Endpoints: GET /api/portal/notices, GET /api/parent/notices
   */
  const handleGetPortalNotices = async (req, res) => {
    try {
      const { studentId, audience = "all" } = req.query;
      const { students, activeStudent } = await resolveAuthorizedStudents(
        req.authUser,
        studentId,
      );

      if (!activeStudent) {
        return res.json({
          success: true,
          unlinked: true,
          message:
            "আপনার অ্যাকাউন্টের সাথে এখনো কোনো শিক্ষার্থী আইডি যুক্ত করা হয়নি।",
          children: [],
          student: null,
          notices: [],
          counts: { all: 0, personal: 0, classNotices: 0, officialAll: 0, public: 0 },
        });
      }

      const studentBrief = formatStudentBrief(activeStudent);
      const studentIdStr = bnToEnDigits(String(activeStudent.studentId || "").trim());
      const strippedId = studentIdStr.replace(/^0+/, "");
      const idValues = [studentIdStr];
      if (strippedId && strippedId !== studentIdStr) idValues.push(strippedId);

      // শিক্ষার্থীর জন্য প্রযোজ্য সকল সক্রিয় নোটিশ
      const rawNotices = await noticesCollection
        .find({
          isActive: { $ne: false },
          $or: [
            { audienceType: "specific_student", targetStudentId: { $in: idValues } },
            { audienceType: "class_students" },
            { audienceType: "all_students" },
            { audienceType: "public" },
            { audienceType: { $exists: false } },
            { audienceType: null },
            { audienceType: "" },
          ],
        })
        .sort({ publishDate: -1, createdAt: -1 })
        .limit(150)
        .toArray();

      const studentClassNorm = normalizeClassStr(studentBrief.className);

      // class_students নোটিশগুলো শুধুমাত্র এই শিক্ষার্থীর শ্রেণির সাথে ম্যাচ হলে রাখা
      const matchedNotices = rawNotices
        .filter((n) => {
          if (n.audienceType === "class_students") {
            return normalizeClassStr(n.targetClass) === studentClassNorm;
          }
          return true;
        })
        .map((n) => {
          const aud = n.audienceType || "public";
          return {
            _id: String(n._id),
            title: n.title || "",
            description: n.description || "",
            category: n.category || "general",
            priority: n.priority || "normal",
            audienceType: aud,
            targetClass: n.targetClass || null,
            targetStudentId: n.targetStudentId || null,
            senderRole: n.senderRole || "admin",
            senderName: n.senderName || n.createdBy || "প্রশাসন",
            publishDate: n.publishDate || n.createdAt || null,
            expiryDate: n.expiryDate || null,
            attachmentUrl: n.attachmentUrl || "",
          };
        });

      const counts = {
        all: matchedNotices.length,
        personal: matchedNotices.filter((n) => n.audienceType === "specific_student").length,
        classNotices: matchedNotices.filter((n) => n.audienceType === "class_students").length,
        officialAll: matchedNotices.filter((n) => n.audienceType === "all_students").length,
        public: matchedNotices.filter((n) => n.audienceType === "public").length,
      };

      const filteredNotices =
        audience && audience !== "all"
          ? matchedNotices.filter((n) => n.audienceType === audience)
          : matchedNotices;

      res.json({
        success: true,
        unlinked: false,
        children: students.map(formatStudentBrief),
        student: studentBrief,
        counts,
        notices: filteredNotices,
      });
    } catch (err) {
      console.error("GET /api/portal/notices error:", err);
      res.status(500).json({
        success: false,
        message: "নোটিশ লোড করতে সমস্যা হয়েছে।",
      });
    }
  };

  router.get("/api/portal/notices", portalGuard, handleGetPortalNotices);
  router.get("/api/parent/notices", portalGuard, handleGetPortalNotices);

  return router;
}

module.exports = portalRoutes;
