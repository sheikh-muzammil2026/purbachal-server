const express = require("express");
const institutionConfig = require("../config/institutionConfig");
const { getStudentLiveLedger } = require("../utils/studentFinanceLedger");
const {
  CLASS_FOUR_EXCLUDED_BGS_NAMES,
  isExcludedSubjectForClass,
  sortSubjectsByClassOrder,
} = require("../utils/subjectConfig");
const {
  evaluateStudentForMerit,
  evaluateStudentForModelTestMerit,
  getInstitutionalOverallGrade,
  getInstitutionalSubjectGrade,
  getSemesterMarkState,
  isAbsentToken,
  isModelTestOnlyRecord,
  normalizeExamKey,
  roundMark,
  shouldExcludeSpokenEnglishForTerm,
  validateMarkEntry,
} = require("../utils/resultCalculations");

function resultRoutes(collectionsOrApp, helpers, database) {
  let app = null;
  let collections = collectionsOrApp;
  let authHelpers = helpers;

  if (
    collectionsOrApp &&
    typeof collectionsOrApp.use === "function" &&
    helpers &&
    helpers.marksCollection
  ) {
    app = collectionsOrApp;
    collections = helpers;
    authHelpers = database;
  }

  const router = express.Router();
  const {
    marksCollection,
    studentsCollection,
    admissionCollection,
    syllabusCollection,
    classTeacherAssignmentsCollection,
  } = collections;
  const { getAuthUser, isAdminUser, sanitizeYear, escapeRegex } = authHelpers;

  const normalizeClassForTeacher = (val = "") => {
    const s = String(val || "").trim().toLowerCase().replace(/\s+/g, " ");
    if (s === "আমপারা/কায়দা" || s === "কায়দা/আমপারা" || s === "কায়দা / আমপারা") {
      return "কায়দা/আমপারা";
    }
    if (s === "নাযেরা" || s === "নাজেরা") return "নাজেরা";
    if (s === "অষ্টম" || s === "৮ম শ্রেণি" || s === "৮ম") return "অষ্টম";
    return s;
  };

  const isAssignedClassTeacher = async (authUser, targetClass) => {
    if (!authUser || !authUser.email || !targetClass) return false;
    if (!classTeacherAssignmentsCollection) return false;
    const cleanEmail = String(authUser.email).trim().toLowerCase();
    const safeRegex = escapeRegex
      ? new RegExp(`^${escapeRegex(cleanEmail)}$`, "i")
      : new RegExp(`^${cleanEmail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    const assignments = await classTeacherAssignmentsCollection
      .find({ teacherEmail: { $regex: safeRegex }, isActive: { $ne: false } })
      .toArray()
      .catch(() => []);
    const targetNorm = normalizeClassForTeacher(targetClass);
    return assignments.some(
      (a) => normalizeClassForTeacher(a.className) === targetNorm,
    );
  };

  const getSyllabusMapForClass = async (className) => {
    if (!className || className === "N/A" || !syllabusCollection) return null;
    try {
      const doc = await syllabusCollection.findOne({ class: className });
      if (doc && Array.isArray(doc.subjects) && doc.subjects.length > 0) {
        return { [className]: doc.subjects };
      }
    } catch (err) {
      console.error("Failed to fetch class syllabus for subject ordering:", err);
    }
    return null;
  };

  /**
   * Resolves independent Semester (`isPublished`), CT (`isCTPublished`), and
   * standalone Model Test (`isModelTestPublished`) publish states.
   * - CT publish strictly reads `m[examKey].isCTPublished === true`.
   * - Model Test publish strictly reads `m.modelTest.isPublished === true`.
   * - Semester publish reads `m[examKey].isPublished` (falling back to legacy
   *   top-level `m.isPublished` only when no doc has an explicit boolean on
   *   `m[examKey].isPublished`).
   */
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

  const getStudentClass = (s) => {
    if (!s) return "N/A";
    if (s.divisionAcademy?.active && s.divisionAcademy?.class)
      return s.divisionAcademy.class;
    if (s.divisionHifz?.active && s.divisionHifz?.class)
      return s.divisionHifz.class;
    if (s.divisionPreHifz?.active && s.divisionPreHifz?.class)
      return s.divisionPreHifz.class;
    return (
      s.divisionHifz?.class ||
      s.divisionPreHifz?.class ||
      s.divisionAcademy?.class ||
      s.officeUse?.recommendedClass ||
      s.class ||
      "N/A"
    );
  };

  /**
   * ডুপ্লিকেট সাবজেক্ট মার্কস রিমুভ করার হেল্পার।
   * একই বিষয়ে একাধিক রেকর্ড থাকলে বর্তমান ক্লাস, পাবলিশড স্ট্যাটাস এবং সর্বশেষ আপডেটকৃত এন্ট্রিটি রাখা হয়।
   */
  const deduplicateSubjectMarks = (marksArray = [], preferredClass = "") => {
    if (!Array.isArray(marksArray) || marksArray.length === 0) {
      return [];
    }

    const filteredArray = marksArray.filter(
      (item) => !isExcludedSubjectForClass(item, preferredClass || item?.class),
    );
    if (filteredArray.length <= 1) {
      return filteredArray;
    }

    const getScore = (item) => {
      let score = 0;
      if (
        preferredClass &&
        preferredClass !== "N/A" &&
        item.class === preferredClass
      ) {
        score += 100;
      }
      if (
        item.isPublished ||
        item.term1?.isPublished ||
        item.term2?.isPublished ||
        item.annual?.isPublished
      ) {
        score += 50;
      }
      return score;
    };

    const getTimestamp = (item) => {
      const t = new Date(item.updatedAt || item.createdAt || 0).getTime();
      return Number.isFinite(t) ? t : 0;
    };

    const sorted = [...filteredArray].sort((a, b) => {
      const scoreDiff = getScore(a) - getScore(b);
      if (scoreDiff !== 0) return scoreDiff;
      return getTimestamp(a) - getTimestamp(b);
    });

    const uniqueSubjects = Array.from(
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

    return uniqueSubjects;
  };

  /**
   * অ্যাডমিন ওয়ান-টাইম রেজাল্ট পাবলিশ ফিল্ড মাইগ্রেশন API
   * Endpoint: POST /api/admin/results/migrate-publish-status
   */
  router.post("/api/admin/results/migrate-publish-status", async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!isAdminUser(authUser)) {
        return res.status(403).json({
          success: false,
          message:
            "অননুমোদিত অনুরোধ। শুধুমাত্র অ্যাডমিন মাইগ্রেশন প্রক্রিয়া সম্পন্ন করতে পারেন।",
        });
      }

      const filter = {
        $or: [{ isPublished: { $exists: false } }, { isPublished: null }],
      };

      const updateDoc = {
        $set: {
          isPublished: false,
          "term1.isPublished": false,
          "term1.isCTPublished": false,
          "term2.isPublished": false,
          "term2.isCTPublished": false,
          "annual.isPublished": false,
          "annual.isCTPublished": false,
          updatedAt: new Date(),
        },
      };

      const result = await marksCollection.updateMany(filter, updateDoc);

      res.status(200).json({
        success: true,
        message:
          "রেজাল্ট ডকুমেন্টে isPublished সফলভাবে মাইগ্রেট ও সেট করা হয়েছে।",
        matchedCount: result.matchedCount,
        modifiedCount: result.modifiedCount,
      });
    } catch (error) {
      console.error("Migration endpoint error:", error);
      res.status(500).json({
        success: false,
        message: "মাইগ্রেশন প্রক্রিয়া সম্পন্ন করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * রেজাল্ট প্রকাশ / অপ্রকাশিত (Publish / Unpublish) করার API (শুধুমাত্র অ্যাডমিন)
   * Endpoint: PATCH /api/results/publish or POST /api/results/publish
   */
  const handlePublishToggle = async (req, res) => {
    try {
      const authUser = await getAuthUser(req);
      if (!isAdminUser(authUser)) {
        return res.status(403).json({
          success: false,
          message:
            "অননুমোদিত অ্যাক্সেস। শুধুমাত্র অ্যাডমিন ফলাফল প্রকাশ বা অপ্রকাশিত করতে পারেন।",
        });
      }

      const {
        class: studentClass,
        examType,
        year,
        isPublished,
        publishTarget,
        resultType,
        scope,
      } = req.body;

      if (isPublished === undefined) {
        return res.status(400).json({
          success: false,
          message: "isPublished মান প্রদান করা আবশ্যক।",
        });
      }

      const rawTarget = String(
        publishTarget || resultType || scope || (normalizeExamKey(examType) === "modelTest" ? "modeltest" : "semester"),
      )
        .trim()
        .toLowerCase();
      const isCTTarget = rawTarget === "ct";
      const isModelTestTarget =
        rawTarget === "modeltest" ||
        rawTarget === "model_test" ||
        rawTarget === "model-test" ||
        normalizeExamKey(examType) === "modelTest";
      const examKey = normalizeExamKey(examType);

      const targetPublished = Boolean(isPublished);
      const academicYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);

      const filter = {
        year: { $regex: new RegExp(`^${academicYear}`) },
      };

      if (
        studentClass &&
        studentClass !== "all" &&
        studentClass !== "সকল" &&
        studentClass !== "সকল শ্রেণি"
      ) {
        filter.class = studentClass;
      }

      const now = new Date();
      let updateSet;

      if (isModelTestTarget) {
        // Standalone Model Test publish toggle: STRICTLY updates ONLY modelTest.isPublished; NEVER touches Semester, CT, or rolls
        updateSet = {
          "modelTest.isPublished": targetPublished,
          "modelTest.publishedBy": authUser?.email || "admin",
          "modelTest.publishedAt": targetPublished ? now : null,
          updatedAt: now,
        };
      } else if (isCTTarget) {
        // CT publish toggle: STRICTLY updates only CT publish flag; NEVER touches Semester, Model Test, or rolls
        const ctTermKey = examKey === "modelTest" ? "term1" : examKey;
        updateSet = {
          [`${ctTermKey}.isCTPublished`]: targetPublished,
          [`${ctTermKey}.ctPublishedBy`]: authUser?.email || "admin",
          [`${ctTermKey}.ctPublishedAt`]: targetPublished ? now : null,
          updatedAt: now,
        };
      } else {
        // Semester publish toggle: updates strictly `${termKey}.isPublished`; NEVER touches CT, Model Test, or other terms
        const semesterTermKey = examKey === "modelTest" ? "term1" : examKey;
        updateSet = {
          [`${semesterTermKey}.isPublished`]: targetPublished,
          [`${semesterTermKey}.publishedBy`]: authUser?.email || "admin",
          [`${semesterTermKey}.publishedAt`]: targetPublished ? now : null,
          publishedBy: authUser?.email || "admin",
          publishedAt: targetPublished ? now : null,
          updatedAt: now,
        };
      }

      const updateDoc = {
        $set: updateSet,
      };

      const result = await marksCollection.updateMany(filter, updateDoc);

      if (!result || result.matchedCount === 0) {
        return res.status(404).json({
          success: false,
          message:
            "এই শ্রেণি ও শিক্ষাবর্ষের কোনো ফলাফল রেকর্ড পাওয়া যায়নি। অনুগ্রহ করে আগে নম্বর এন্ট্রি করুন।",
        });
      }

      // ২. শুধুমাত্র সাময়িক (Semester) ফলাফল প্রকাশ হলে শিক্ষার্থীদের রোল নম্বর মেধাভিত্তিক আপডেট করা (CT বা Model Test-এ রোল পরিবর্তন হবে না)
      let rollsUpdatedCount = 0;
      if (
        !isCTTarget &&
        !isModelTestTarget &&
        targetPublished &&
        Array.isArray(req.body.rollUpdates) &&
        req.body.rollUpdates.length > 0
      ) {
        const validRollUpdates = req.body.rollUpdates
          .map((u) => ({
            studentId:
              u && u.studentId !== undefined && u.studentId !== null
                ? String(u.studentId).trim()
                : "",
            roll:
              u && u.roll !== undefined && u.roll !== null
                ? String(u.roll).trim()
                : "",
          }))
          .filter((u) => u.studentId !== "" && u.roll !== "");

        if (validRollUpdates.length > 0) {
          const rollUpdateTime = new Date();
          const buildRollOps = () =>
            validRollUpdates.map(({ studentId, roll }) => ({
              updateOne: {
                filter: { studentId },
                update: {
                  $set: {
                    roll,
                    "officeUse.rollNumber": roll,
                    updatedAt: rollUpdateTime,
                  },
                },
              },
            }));

          const studentBulkPromise = studentsCollection
            ? studentsCollection
                .bulkWrite(buildRollOps(), { ordered: false })
                .catch((err) => {
                  console.error(
                    "Student bulkWrite error during result publish:",
                    err,
                  );
                  return { modifiedCount: 0 };
                })
            : Promise.resolve({ modifiedCount: 0 });

          const admissionBulkPromise = admissionCollection
            ? admissionCollection
                .bulkWrite(buildRollOps(), { ordered: false })
                .catch((err) => {
                  console.error(
                    "Admission bulkWrite error during result publish:",
                    err,
                  );
                  return { modifiedCount: 0 };
                })
            : Promise.resolve({ modifiedCount: 0 });

          const [studentBulkRes] = await Promise.all([
            studentBulkPromise,
            admissionBulkPromise,
          ]);

          rollsUpdatedCount = studentBulkRes?.modifiedCount || 0;
        }
      }

      const updatedDocs = await marksCollection.find(filter).toArray();
      const flags = resolvePublishFlags(updatedDocs, examKey);

      res.status(200).json({
        success: true,
        publishTarget: isModelTestTarget
          ? "modelTest"
          : isCTTarget
            ? "ct"
            : "semester",
        message: isModelTestTarget
          ? `মডেল টেস্ট ফলাফল সফলভাবে ${
              targetPublished ? "প্রকাশ" : "অপ্রকাশিত"
            } করা হয়েছে।`
          : isCTTarget
            ? `সিটি (Class Test) ফলাফল সফলভাবে ${
                targetPublished ? "প্রকাশ" : "অপ্রকাশিত"
              } করা হয়েছে।`
            : `সাময়িক ফলাফল সফলভাবে ${
                targetPublished ? "প্রকাশ" : "অপ্রকাশিত"
              } করা হয়েছে।${
                rollsUpdatedCount > 0
                  ? ` এবং ${rollsUpdatedCount} জন শিক্ষার্থীর রোল মেধাস্থান অনুযায়ী আপডেট করা হয়েছে।`
                  : ""
              }`,
        isPublished: flags.isPublished,
        isCTPublished: flags.isCTPublished,
        isModelTestPublished: flags.isModelTestPublished,
        matchedCount: result.matchedCount,
        modifiedCount: result.modifiedCount,
        rollsUpdatedCount,
      });
    } catch (error) {
      console.error("Result publish toggle error:", error);
      res.status(500).json({
        success: false,
        message: "ফলাফল স্ট্যাটাস পরিবর্তন করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  };

  router.patch("/api/results/publish", handlePublishToggle);
  router.post("/api/results/publish", handlePublishToggle);

  /**
   * নির্দিষ্ট শ্রেণি ও পরীক্ষার পাবলিশ স্ট্যাটাস চেক API
   * Endpoint: GET /api/results/status?class=...&examType=...&year=...
   */
  router.get("/api/results/status", async (req, res) => {
    try {
      const { class: studentClass, examType, term, year } = req.query;
      const currentExam = examType || term;
      if (isExcludedSubjectForClass(subject, studentClass)) {
        return res.status(400).json({
          success: false,
          message: "চতুর্থ শ্রেণির জন্য এই বিষয়টি প্রযোজ্য নয়।",
        });
      }

      const academicYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);

      const filter = {
        year: { $regex: new RegExp(`^${academicYear}`) },
      };

      if (
        studentClass &&
        studentClass !== "all" &&
        studentClass !== "সকল" &&
        studentClass !== "সকল শ্রেণি"
      ) {
        filter.class = studentClass;
      }

      const docs = await marksCollection.find(filter).toArray();
      const { isPublished, isCTPublished, isModelTestPublished } =
        resolvePublishFlags(docs, currentExam);

      res.status(200).json({
        success: true,
        isPublished: isPublished,
        isSemesterPublished: isPublished,
        isCTPublished: isCTPublished,
        isModelTestPublished: isModelTestPublished,
      });
    } catch (error) {
      console.error("Status check error:", error);
      res.status(500).json({
        success: false,
        isPublished: false,
        error: error.message,
      });
    }
  });

  /**
   * ২. নির্দিষ্ট শ্রেণি ও বিষয়ের ইনপুট করা মার্কস চেক/লোড করার API
   * Endpoint: GET /api/marks/get
   * Query Params: ?class=...&subject=...&year=...&examType=...
   */
  router.get("/api/marks/get", async (req, res) => {
    try {
      const {
        class: studentClass,
        subject,
        year,
        examType,
        term,
      } = req.query;
      const currentExam = examType || term;

      if (!studentClass || !subject) {
        return res.status(400).json({
          success: false,
          message: "শ্রেণি (Class) এবং বিষয় (Subject) প্রয়োজনীয়।",
        });
      }

      const cleanYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);

      if (isExcludedSubjectForClass(subject, studentClass)) {
        return res.status(200).json({
          success: true,
          isPublished: false,
          isCTPublished: false,
          isModelTestPublished: false,
          data: [],
        });
      }

      const query = {
        class: studentClass,
        subject: subject,
        year: { $regex: new RegExp(`^${cleanYear}`) },
      };

      const marks = await marksCollection.find(query).toArray();

      // এই শ্রেণি ও বিষয়ের জন্য সাময়িক, সিটি ও মডেল টেস্ট পাবলিশ স্ট্যাটাস আলাদাভাবে যাচাই
      const examKey = normalizeExamKey(currentExam);
      let isPublished = false;
      let isCTPublished = false;
      let isModelTestPublished = false;
      if (marks.length > 0) {
        const flags = resolvePublishFlags(marks, examKey);
        isPublished = flags.isPublished;
        isCTPublished = flags.isCTPublished;
        isModelTestPublished = flags.isModelTestPublished;
      } else {
        // যদি এই বিষয়ের মার্কস এখনো এন্ট্রি না হয়ে থাকে, তবে ক্লাসের অন্য বিষয়ের পাবলিশ স্ট্যাটাস চেক
        const classDocs = await marksCollection
          .find({
            class: studentClass,
            year: { $regex: new RegExp(`^${cleanYear}`) },
          })
          .toArray();
        const flags = resolvePublishFlags(classDocs, examKey);
        isPublished = flags.isPublished;
        isCTPublished = flags.isCTPublished;
        isModelTestPublished = flags.isModelTestPublished;
      }

      res.status(200).json({
        success: true,
        isPublished: isPublished,
        isCTPublished: isCTPublished,
        isModelTestPublished: isModelTestPublished,
        data: marks,
      });
    } catch (error) {
      console.error("Get Marks Error:", error);
      res.status(500).json({
        success: false,
        message: "মার্কস লোড করতে সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৩. নির্দিষ্ট ক্লাসের সকল শিক্ষার্থীর রেজাল্ট / মেরিট লিস্ট দেখার API (পেজিনেটেড)
   * Endpoint: GET /api/results/class
   * Query Params: ?class=...&year=...&term=...&page=1&limit=20
   */
  router.get("/api/results/class", async (req, res) => {
    try {
      const {
        class: className,
        year,
        term,
        examType,
        tab,
        resultType,
        page,
        limit,
      } = req.query;
      const currentExam = examType || term;
      const examKey = normalizeExamKey(currentExam);
      const rawScope = String(tab || resultType || "term")
        .trim()
        .toLowerCase();
      const activeScope =
        rawScope === "modeltest" ||
        rawScope === "model_test" ||
        rawScope === "model-test" ||
        examKey === "modelTest"
          ? "modelTest"
          : rawScope === "ct"
            ? "ct"
            : "term";

      if (!className) {
        return res.status(400).json({
          success: false,
          message: "শ্রেণি (Class) প্রয়োজনীয়।",
        });
      }

      const targetYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);

      // ১. ডায়নামিক ফিল্টার অবজেক্ট দিয়ে ওই ক্লাসের Approved এবং Active শিক্ষার্থীদের খুঁজে বের করা
      const studentQuery = {
        $or: [
          { "divisionAcademy.class": className },
          { "divisionHifz.class": className },
          { "divisionPreHifz.class": className },
        ],
        status: { $regex: /^approved$/i },
        activity: "active",
      };

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 20);
      const skip = (pageNum - 1) * limitNum;

      const total = await studentsCollection.countDocuments(studentQuery);
      const totalPages = Math.ceil(total / limitNum) || 1;

      const students = await studentsCollection
        .find(studentQuery)
        .sort({ roll: 1, studentId: 1 })
        .collation({ locale: "en", numericOrdering: true })
        .skip(skip)
        .limit(limitNum)
        .toArray();

      // ২. marksCollection থেকে ওই ক্লাসের ও সেশনের সকল শিক্ষার্থীর মার্কস নিয়ে আসা
      const marksList = await marksCollection
        .find({
          class: className,
          year: { $regex: new RegExp(`^${targetYear}`) },
        })
        .toArray();

      // ৩. সাময়িক (Semester), সিটি (CT) এবং মডেল টেস্ট পাবলিশ স্ট্যাটাস আলাদাভাবে যাচাই
      const { isPublished, isCTPublished, isModelTestPublished } =
        resolvePublishFlags(marksList, examKey);

      // ৪. Access Control: শ্রেণি শিক্ষক অ্যাসাইনমেন্ট + পাবলিশ অ্যাক্সেস চেক
      const authUser = await getAuthUser(req);
      const isAdmin = isAdminUser(authUser);

      if (!isAdmin) {
        const assigned = await isAssignedClassTeacher(authUser, className);
        if (!assigned) {
          return res.status(403).json({
            success: false,
            notAssignedClassTeacher: true,
            isPublished: false,
            isCTPublished: false,
            isModelTestPublished: false,
            message:
              "আপনি এই শ্রেণির নির্ধারিত শ্রেণি শিক্ষক নন। শুধুমাত্র নির্ধারিত শ্রেণি শিক্ষক তাঁর অ্যাসাইনকৃত শ্রেণির প্রকাশিত ফলাফল দেখতে ও প্রিন্ট করতে পারবেন।",
            data: [],
            total: 0,
            page: pageNum,
            limit: limitNum,
            totalPages: 1,
          });
        }
      }

      const isScopePublished =
        activeScope === "modelTest"
          ? isModelTestPublished
          : activeScope === "ct"
            ? isCTPublished
            : isPublished;

      if (!isScopePublished && !isAdmin) {
        return res.status(403).json({
          success: false,
          isPublished: isPublished,
          isCTPublished: isCTPublished,
          isModelTestPublished: isModelTestPublished,
          message:
            activeScope === "modelTest"
              ? "মডেল টেস্ট ফলাফল এখনো প্রকাশ করা হয়নি। অ্যাডমিন প্রকাশ করলে দেখতে পারবেন।"
              : activeScope === "ct"
                ? "সিটি (Class Test) ফলাফল এখনো প্রকাশ করা হয়নি। অ্যাডমিন প্রকাশ করলে দেখতে পারবেন।"
                : "সাময়িক ফলাফল এখনো প্রকাশ করা হয়নি। অ্যাডমিন ফলাফল প্রকাশ করলে শ্রেণিভিত্তিক ফলাফল দেখতে ও প্রিন্ট করতে পারবেন।",
          data: [],
          total: total,
          page: pageNum,
          limit: limitNum,
          totalPages: totalPages,
        });
      }

      // studentId দিয়ে মার্কস গ্রুপ করা
      const marksByStudent = {};
      marksList.forEach((mark) => {
        const sId = String(mark.studentId);
        if (!marksByStudent[sId]) {
          marksByStudent[sId] = [];
        }
        marksByStudent[sId].push(mark);
      });

      const syllabusMap = await getSyllabusMapForClass(className);

      // ৫. শিক্ষার্থীদের লিস্ট ও মার্কস মার্জ করে মেরিট শিট তৈরি করা
      const results = students.map((student) => {
        const sId = String(student.studentId);
        const studentMarks = sortSubjectsByClassOrder(
          deduplicateSubjectMarks(marksByStudent[sId] || [], className),
          className,
          syllabusMap,
          (item) => item?.subject,
        );

        const allSubjects = studentMarks.map((item) => ({
          subject: item.subject,
          term1: item.term1 || {},
          term2: item.term2 || {},
          annual: item.annual || {},
          modelTest: item.modelTest || {},
          isPublished: item.isPublished,
        }));

        return {
          studentId: sId,
          studentName:
            student.studentNameBangla || student.studentNameEnglish || "N/A",
          roll: student.roll || "N/A",
          allSubjects: allSubjects,
          isPublished: studentMarks[0]?.isPublished ?? isPublished,
        };
      });

      // রোল নম্বর অনুযায়ী সর্ট করা
      results.sort((a, b) => {
        const rollA = parseInt(a.roll) || Infinity;
        const rollB = parseInt(b.roll) || Infinity;
        return rollA - rollB;
      });

      res.status(200).json({
        success: true,
        data: results,
        total: total,
        page: pageNum,
        limit: limitNum,
        totalPages: totalPages,
        isPublished: isPublished,
        isCTPublished: isCTPublished,
        isModelTestPublished: isModelTestPublished,
        totalCount: total,
        count: results.length,
        currentPage: pageNum,
      });
    } catch (error) {
      console.error("Get Class Results Error:", error);
      res.status(500).json({
        success: false,
        message: "শ্রেণিভিত্তিক ফলাফল লোড করতে সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ফলাফল তালিকা এবং অনুসন্ধানের সাধারণ API (পেজিনেটেড)
   * Endpoint: GET /api/results?class=...&year=...&term=...&subject=...&search=...&page=1&limit=20
   */
  router.get("/api/results", async (req, res) => {
    try {
      const {
        class: className,
        year,
        term,
        examType,
        subject,
        studentId,
        search,
        page,
        limit,
      } = req.query;

      const andClauses = [];

      if (className && className !== "all") {
        andClauses.push({ class: className });
      }

      if (year && year !== "all") {
        const cleanYear = sanitizeYear(year);
        andClauses.push({ year: { $regex: new RegExp(`^${cleanYear}`) } });
      }

      if (subject && subject !== "all") {
        andClauses.push({ subject: subject });
      }

      if (studentId) {
        andClauses.push({ studentId: studentId });
      }

      if (search) {
        andClauses.push({
          $or: [
            { studentId: { $regex: search, $options: "i" } },
            { subject: { $regex: search, $options: "i" } },
            { teacher: { $regex: search, $options: "i" } },
          ],
        });
      }

      andClauses.push({
        $nor: [
          {
            class: "চতুর্থ",
            subject: { $in: CLASS_FOUR_EXCLUDED_BGS_NAMES },
          },
        ],
      });

      const filter = andClauses.length > 0 ? { $and: andClauses } : {};

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 20);
      const skip = (pageNum - 1) * limitNum;

      const total = await marksCollection.countDocuments(filter);
      const totalPages = Math.ceil(total / limitNum) || 1;

      const marks = await marksCollection
        .find(filter)
        .sort({ class: 1, studentId: 1, subject: 1 })
        .skip(skip)
        .limit(limitNum)
        .toArray();

      res.status(200).json({
        success: true,
        data: marks,
        total: total,
        page: pageNum,
        limit: limitNum,
        totalPages: totalPages,
        totalCount: total,
        count: marks.length,
        currentPage: pageNum,
      });
    } catch (error) {
      console.error("Fetch Results API Error:", error);
      res.status(500).json({
        success: false,
        message: "ফলাফলের তথ্য লোড করতে ব্যর্থ হয়েছে।",
      });
    }
  });

  /**
   * ৪. নির্দিষ্ট শিক্ষার্থীর রেজাল্ট / মার্কশিট দেখার API
   * Endpoint: GET /api/results/student/:studentId
   * Query Params: ?year=...&term=...
   */
  router.get("/api/results/student/:studentId", async (req, res) => {
    try {
      const { studentId } = req.params;
      const { year, term, examType, tab, mode, resultType } = req.query;
      const currentExam = examType || term;
      const examKeyForPublish = normalizeExamKey(currentExam);
      const rawScope = String(tab || mode || resultType || "term")
        .trim()
        .toLowerCase();
      const requestedScope =
        rawScope === "modeltest" ||
        rawScope === "model_test" ||
        rawScope === "model-test" ||
        examKeyForPublish === "modelTest"
          ? "modelTest"
          : rawScope === "ct"
            ? "ct"
            : "term";

      const targetYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);

      const bnToEnDigits = (str = "") =>
        String(str).replace(/[০-৯]/g, (d) => "০১২৩৪৫৬৭৮৯".indexOf(d));
      const cleanStudentId = bnToEnDigits(String(studentId || "").trim());
      const strippedDigits = cleanStudentId.replace(/^0+/, "");
      const idFallbackRegex =
        strippedDigits && /^\d+$/.test(strippedDigits)
          ? new RegExp(`^0*${strippedDigits}$`)
          : null;

      // studentId দিয়ে শিক্ষার্থী খোঁজা (exact match অগ্রাধিকার, এরপর লিডিং-জিরো ফলব্যাক)
      let student = await studentsCollection.findOne({
        studentId: cleanStudentId,
      });
      if (!student && idFallbackRegex) {
        student = await studentsCollection.findOne({
          studentId: { $regex: idFallbackRegex },
        });
      }

      // যদি studentsCollection-এ না থাকে, তবে admissions-এ approved স্ট্যাটাসসহ খোঁজা
      if (!student) {
        student = await admissionCollection.findOne({
          studentId: cleanStudentId,
          status: { $regex: /^approved$/i },
        });
      }
      if (!student && idFallbackRegex) {
        student = await admissionCollection.findOne({
          studentId: { $regex: idFallbackRegex },
          status: { $regex: /^approved$/i },
        });
      }

      if (!student) {
        return res.status(404).json({
          success: false,
          message: "শিক্ষার্থীর কোনো তথ্য পাওয়া যায়নি।",
        });
      }

      const canonicalStudentId = String(student.studentId || cleanStudentId).trim();
      const studentClass = getStudentClass(student);

      // marksCollection থেকে মার্কস নিয়ে আসা (বর্তমান শ্রেণির মার্কস অগ্রাধিকার, ক্রস-ক্লাস লিকেজ রোধ)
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

      // বিষয়ভিত্তিক ডুপ্লিকেট মার্কস ডিডুপ্লিকেশন ও সিলেবাস অনুযায়ী ক্রমানুসারে সাজানো
      const syllabusMap = await getSyllabusMapForClass(studentClass);
      const marksList = sortSubjectsByClassOrder(
        deduplicateSubjectMarks(rawMarksList, studentClass),
        studentClass,
        syllabusMap,
        (item) => item?.subject,
      );

      // সাময়িক, সিটি ও মডেল টেস্ট পাবলিশ স্ট্যাটাস আলাদাভাবে যাচাই
      const { isPublished, isCTPublished, isModelTestPublished } =
        resolvePublishFlags(marksList, examKeyForPublish);

      const authUser = await getAuthUser(req);
      const isAdmin = isAdminUser(authUser);
      const isStudentOrParent =
        authUser &&
        (String(authUser.role || "").toLowerCase() === "student" ||
          String(authUser.role || "").toLowerCase() === "parent");

      // শিক্ষার্থী/অভিভাবক রোলের জন্য বকেয়া যাচাই (Due-Gate Enforcement on Backend)
      if (isStudentOrParent) {
        const ledger = await getStudentLiveLedger(collections, student);
        const dueAmount = ledger?.summary?.netPayable ?? 0;
        if (dueAmount > 0) {
          return res.status(403).json({
            success: false,
            blockedByDue: true,
            dueAmount,
            dueVoucherPath: `/dashboard/parent/payments?studentId=${encodeURIComponent(canonicalStudentId)}#due-voucher`,
            message: `আপনার মোট ৳ ${dueAmount.toLocaleString("bn-BD")} বকেয়া রয়েছে। ফলাফল দেখার ও প্রিন্ট করার জন্য সম্পূর্ণ বকেয়া পরিশোধ করুন।`,
          });
        }
      }

      const isScopePublished =
        requestedScope === "modelTest"
          ? isModelTestPublished
          : requestedScope === "ct"
            ? isCTPublished
            : isPublished;

      // Access Control: নির্ধারিত স্কোপ (Semester / CT / Model Test) অপ্রকাশিত থাকলে নন-অ্যাডমিন অ্যাক্সেস ব্লক করা
      if (!isScopePublished && !isAdmin) {
        return res.status(403).json({
          success: false,
          isPublished: isPublished,
          isCTPublished: isCTPublished,
          isModelTestPublished: isModelTestPublished,
          message:
            requestedScope === "modelTest"
              ? "এই শিক্ষাবর্ষের মডেল টেস্ট ফলাফল এখনো প্রকাশিত হয়নি।"
              : requestedScope === "ct"
                ? "এই পরীক্ষার সিটি (Class Test) ফলাফল এখনো প্রকাশিত হয়নি।"
                : "এই শিক্ষাবর্ষের ফলাফল এখনো প্রকাশিত হয়নি।",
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

      // মোট নম্বর (Total Marks) এর ভিত্তিতে ক্লাসের মেধাস্থান (Merit Position) হিসাব করা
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

          // মার্কস গ্রুপ করা studentId দিয়ে
          const marksByStudent = {};
          allClassMarks.forEach((m) => {
            const sid = String(m.studentId);
            if (!marksByStudent[sid]) marksByStudent[sid] = [];
            marksByStudent[sid].push(m);
          });

          const meritExamKey = normalizeExamKey(currentExam);
          const studentCalculations = [];

          allClassStudents.forEach((cs) => {
            const sid = String(cs.studentId);
            const studentSubjectMarks = deduplicateSubjectMarks(
              marksByStudent[sid] || [],
              studentClass,
            );
            if (studentSubjectMarks.length === 0) return;

            const evalRes = evaluateStudentForMerit(
              studentSubjectMarks,
              meritExamKey,
            );
            if (evalRes.totalSubs === 0) return;

            studentCalculations.push({
              studentId: sid,
              roll: cs.roll || "999999",
              totalMarks: evalRes.totalMarks,
              gpa: evalRes.gpa,
              isPassed: evalRes.isPassed,
            });
          });

          // ১. শুধুমাত্র উত্তীর্ণ শিক্ষার্থীদের মোট নম্বর (Total Marks) অনুযায়ী সাজানো
          const passedStudents = studentCalculations
            .filter((sc) => sc.isPassed)
            .sort((a, b) => {
              // ১ম ধাপ: মোট নম্বর (অবতরণ ক্রম)
              const markDiff = b.totalMarks - a.totalMarks;
              if (markDiff !== 0) return markDiff;

              // টাই-ব্রেকিং ১: GPA (অবতরণ ক্রম)
              const gpaDiff = b.gpa - a.gpa;
              if (Math.abs(gpaDiff) > 0.001) return gpaDiff;

              // টাই-ব্রেকিং ২: পূর্ববর্তী রোল (আরোহণ ক্রম)
              const rollA = parseInt(a.roll, 10) || 999999;
              const rollB = parseInt(b.roll, 10) || 999999;
              return rollA - rollB;
            });

          // ২. মেধাস্থান নির্ধারণ (টাই হলে একই মোট নম্বরে একই মেধাস্থান)
          const meritRankMap = new Map();
          passedStudents.forEach((st, idx) => {
            if (idx > 0) {
              const prev = passedStudents[idx - 1];
              if (st.totalMarks === prev.totalMarks) {
                meritRankMap.set(
                  st.studentId,
                  meritRankMap.get(prev.studentId),
                );
              } else {
                meritRankMap.set(st.studentId, idx + 1);
              }
            } else {
              meritRankMap.set(st.studentId, 1);
            }
          });

          const currentSid = String(student.studentId);
          if (meritRankMap.has(currentSid)) {
            meritPosition = meritRankMap.get(currentSid);
          }

          // স্বতন্ত্র মডেল টেস্ট মেধাস্থান (Model Test Merit Position — strictly isolated from Semester/CT)
          const mtCalculations = [];
          allClassStudents.forEach((cs) => {
            const sid = String(cs.studentId);
            const studentSubjectMarks = deduplicateSubjectMarks(
              marksByStudent[sid] || [],
              studentClass,
            );
            const mtEval = evaluateStudentForModelTestMerit(studentSubjectMarks);
            if (!mtEval.isAbsentAll && !mtEval.isPartialAbsent && mtEval.totalMarks > 0) {
              mtCalculations.push({
                studentId: sid,
                roll: cs.roll || "999999",
                totalMarks: mtEval.totalMarks,
              });
            }
          });
          mtCalculations.sort((a, b) => {
            const markDiff = b.totalMarks - a.totalMarks;
            if (markDiff !== 0) return markDiff;
            return (parseInt(a.roll, 10) || 999999) - (parseInt(b.roll, 10) || 999999);
          });
          const mtRankMap = new Map();
          mtCalculations.forEach((st, idx) => {
            if (idx > 0 && st.totalMarks === mtCalculations[idx - 1].totalMarks) {
              mtRankMap.set(st.studentId, mtRankMap.get(mtCalculations[idx - 1].studentId));
            } else {
              mtRankMap.set(st.studentId, idx + 1);
            }
          });
          if (mtRankMap.has(currentSid)) {
            modelTestMeritPosition = mtRankMap.get(currentSid);
          }
        }
      } catch (meritErr) {
        console.error("Error calculating student merit position:", meritErr);
      }

      // Pre-computed summary using unified institutional 5-point grading scale (A+:80, A:70, A-:60, B:50, C:40, F:<40)
      const getSubjectGradeAndPoint = (mark, isAbs) =>
        getInstitutionalSubjectGrade(mark, isAbs);
      const getLetterFromGpa = (g, passed) =>
        getInstitutionalOverallGrade(g, passed);

      const rawExamKey = normalizeExamKey(currentExam);
      const examKey = rawExamKey === "modelTest" ? "term1" : rawExamKey;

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
        const { grade, point } = getSubjectGradeAndPoint(total, isAbs);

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
      const isPartialAbsent = absCount > 0 && absCount < subCount;
      const hasFailed = failCount > 0;
      const isPassed = subCount > 0 && !hasFailed && absCount === 0;
      const gpa =
        isPassed && subCount > 0
          ? Number(Math.min(5.0, sumPoints / subCount).toFixed(2))
          : hasFailed
            ? 0.0
            : "-";
      const summaryGrade = isPassed
        ? getLetterFromGpa(gpa, true)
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
        isPublished: isPublished,
        isCTPublished: isCTPublished,
        isModelTestPublished: isModelTestPublished,
        year: targetYear,
        meritPosition: meritPosition,
        modelTestMeritPosition: modelTestMeritPosition,
        summary: {
          examKey,
          subjectCount: subCount,
          totalMarks: sumMarks,
          maxTotalMarks: subCount * 100,
          percentage:
            subCount > 0 ? Number(((sumMarks / (subCount * 100)) * 100).toFixed(2)) : 0,
          gpa,
          grade: summaryGrade,
          status: summaryStatus,
          isPassed,
          hasFailed,
          isAbsentAll,
          isPartialAbsent,
          absentCount: absCount,
          failedCount: failCount,
          subjectRows,
        },
        student: {
          name:
            student.studentNameBangla || student.studentNameEnglish || "N/A",
          studentId: student.studentId,
          class: studentClass,
          roll: student.roll || student.officeUse?.rollNumber || "N/A",
          fatherNameBangla:
            student.fatherNameBangla || student.guardianName || "",
          currentAddress: student.currentAddress || {},
          studentImage: student.studentImage || student.profilePhoto || "",
        },
        results: results,
      });
    } catch (error) {
      console.error("Get Student Results Error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষার্থীর ফলাফল লোড করতে সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫. টিচার প্যানেল থেকে শিক্ষার্থীদের মার্ক ইনপুট বা আপডেট করার API
   * Endpoint: POST /api/marks/input
   */
  router.post("/api/marks/input", async (req, res) => {
    try {
      const {
        class: studentClass,
        subject,
        examType,
        year,
        marksData,
      } = req.body;

      if (
        !studentClass ||
        !subject ||
        !examType ||
        !Array.isArray(marksData) ||
        marksData.length === 0
      ) {
        return res.status(400).json({
          success: false,
          message:
            "প্রয়োজনীয় তথ্য (Class, Subject, Exam Type এবং Marks Data) সঠিকভাবে দেওয়া হয়নি।",
        });
      }

      if (isExcludedSubjectForClass(subject, studentClass)) {
        return res.status(400).json({
          success: false,
          message: "চতুর্থ শ্রেণির জন্য এই বিষয়টি প্রযোজ্য নয়।",
        });
      }

      const academicYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);

      // অথেনটিকেশন ও টিচার ক্রেডেনশিয়াল নির্ধারণ
      const authUser = await getAuthUser(req);
      const isAdmin = isAdminUser(authUser);
      const teacherEmail =
        authUser?.email ||
        req.body.teacher ||
        req.body.teacherEmail ||
        "unknown";

      // Locking Logic (Separate CT, Semester, and Standalone Model Test locks):
      const examKey = normalizeExamKey(examType);
      const isModelTestInput = examKey === "modelTest";
      const existingClassDocs = await marksCollection
        .find({
          class: studentClass,
          year: { $regex: new RegExp(`^${academicYear}`) },
        })
        .toArray();
      const {
        isPublished: isSemesterPublished,
        isCTPublished,
        isModelTestPublished,
      } = resolvePublishFlags(existingClassDocs, examKey);

      const isModelTestLocked = !isAdmin && isModelTestPublished;
      const isCtLocked = !isAdmin && isCTPublished;
      const isExamLocked = !isAdmin && isSemesterPublished;

      if (isModelTestInput && isModelTestLocked) {
        return res.status(403).json({
          success: false,
          message:
            "মডেল টেস্ট ফলাফল ইতোমধ্যে প্রকাশিত হয়েছে। শুধুমাত্র অ্যাডমিন এটি সম্পাদনা বা আপডেট করতে পারবেন।",
        });
      }

      if (!isModelTestInput && isCtLocked && isExamLocked) {
        return res.status(403).json({
          success: false,
          message:
            "সিটি এবং সাময়িক উভয় ফলাফল ইতোমধ্যে প্রকাশিত হয়েছে। শুধুমাত্র অ্যাডমিন এটি সম্পাদনা বা আপডেট করতে পারবেন।",
        });
      }

      // অনুপস্থিত টোকেন ('A', 'AB', 'ABS', 'ABSENT', 'অনুঃ', 'অনুপস্থিত') হলে 'A' হিসেবে রাখবে, সংখ্যা হলে Float করবে (0 সহ), খালি হলে null করবে
      const parseMark = (mark) => {
        if (mark === "" || mark === null || mark === undefined) return null;

        if (isAbsentToken(mark)) {
          return "A";
        }

        const str = String(mark).trim();
        const parsed = Number(str);
        return Number.isFinite(parsed) ? roundMark(parsed) : NaN;
      };

      // ডাটাবেসে সেভ করার পূর্বে প্রতিটি শিক্ষার্থীর নম্বরের সীমা (CT: 0-20, Model Test: 0-20, Exam: 0-100, CT+Exam <= 100) যাচাই
      const validationErrors = [];
      for (const student of marksData) {
        const sid = String(student.studentId || "").trim();
        if (isModelTestInput) {
          const rawMt =
            student.modelTestMark !== undefined
              ? student.modelTestMark
              : student.ctMark;
          const mtVal = parseMark(rawMt);
          if (Number.isNaN(mtVal)) {
            validationErrors.push(`আইডি ${sid}: অবৈধ মডেল টেস্ট নম্বর (${rawMt})`);
            continue;
          }
          const check = validateMarkEntry({
            modelTestVal: mtVal,
            isModelTestInput: true,
          });
          if (!check.valid) {
            validationErrors.push(`আইডি ${sid}: ${check.reason}`);
          }
        } else {
          const ctVal = isCtLocked ? null : parseMark(student.ctMark);
          const examVal = isExamLocked ? null : parseMark(student.examMark);
          if (Number.isNaN(ctVal) || Number.isNaN(examVal)) {
            validationErrors.push(
              `আইডি ${sid}: অবৈধ নম্বর ইনপুট (CT: ${student.ctMark}, Exam: ${student.examMark})`,
            );
            continue;
          }
          const check = validateMarkEntry({
            ctVal,
            examVal,
            isModelTestInput: false,
          });
          if (!check.valid) {
            validationErrors.push(`আইডি ${sid}: ${check.reason}`);
          }
        }
      }

      if (validationErrors.length > 0) {
        return res.status(400).json({
          success: false,
          message: validationErrors[0],
          errors: validationErrors,
        });
      }

      const operations = marksData.map((student) => {
        const {
          studentId,
          studentName,
          roll,
          ctMark,
          examMark,
          modelTestMark,
        } = student;

        const filter = {
          studentId: String(studentId),
          subject: subject,
          year: academicYear,
        };

        const updateField = {};
        const onInsertFlags = {
          createdAt: new Date(),
          isPublished: false,
        };

        if (isModelTestInput) {
          // STRICTLY writes only `modelTest.mark` — NEVER touches term1/term2/annual or Semester/CT publish flags
          const rawMt =
            modelTestMark !== undefined ? modelTestMark : ctMark;
          updateField["modelTest.mark"] = parseMark(rawMt);
          onInsertFlags["modelTest.isPublished"] = false;
        } else {
          const ctVal = parseMark(ctMark);
          const examVal = parseMark(examMark);
          if (!isCtLocked) {
            updateField[`${examKey}.ct`] = ctVal;
          }
          if (!isExamLocked) {
            updateField[`${examKey}.exam`] = examVal;
          }
          onInsertFlags[`${examKey}.isPublished`] = false;
          onInsertFlags[`${examKey}.isCTPublished`] = false;
        }

        return {
          updateOne: {
            filter: filter,
            update: {
              $set: {
                class: studentClass,
                studentName: studentName || "N/A",
                roll: roll || "N/A",
                teacher: teacherEmail,
                updatedAt: new Date(),
                ...updateField,
              },
              $setOnInsert: onInsertFlags,
            },
            upsert: true,
          },
        };
      });

      const result = await marksCollection.bulkWrite(operations);

      res.status(200).json({
        success: true,
        message: "সকল শিক্ষার্থীর মার্কস সফলভাবে সংরক্ষণ ও আপডেট করা হয়েছে।",
        data: result,
      });
    } catch (error) {
      console.error("Save Marks Error:", error);
      res.status(500).json({
        success: false,
        message: "মার্কস সংরক্ষণ করতে সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫. শ্রেণিভিত্তিক সম্পূর্ণ ফলাফল ও মেধাতালিকা সামারি API (Server-Computed GPA, Grade, Merit Rank)
   * Endpoint: GET /api/results/class-summary?class=...&year=...&examType=term1|term2|annual
   */
  router.get("/api/results/class-summary", async (req, res) => {
    try {
      const { class: studentClass, year, examType = "term1" } = req.query;
      if (!studentClass) {
        return res.status(400).json({
          success: false,
          message: "শ্রেণি (class) প্যারামিটার প্রদান করা আবশ্যক।",
        });
      }

      const targetYear = sanitizeYear(year, institutionConfig.academics.currentSessionBn);
      const examKey = normalizeExamKey(examType);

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

      const [students, rawMarks] = await Promise.all([
        studentsCollection
          .find(classStudentQuery)
          .sort({ roll: 1, studentId: 1 })
          .collation({ locale: "en", numericOrdering: true })
          .toArray(),
        marksCollection
          .find({
            class: studentClass,
            year: { $regex: new RegExp(`^${targetYear}`) },
          })
          .toArray(),
      ]);

      const marksByStudent = {};
      const subjectSet = new Set();

      rawMarks.forEach((m) => {
        if (isExcludedSubjectForClass(m, studentClass)) return;
        const sid = String(m.studentId);
        if (!marksByStudent[sid]) marksByStudent[sid] = [];
        marksByStudent[sid].push(m);
        if (
          m.subject &&
          !isModelTestOnlyRecord(m) &&
          !shouldExcludeSpokenEnglishForTerm(m, examKey)
        ) {
          subjectSet.add(m.subject);
        }
      });

      const { isPublished, isCTPublished } = resolvePublishFlags(
        rawMarks,
        examKey,
      );

      // Access Control for class-summary: Non-admins must be assigned Class Teacher AND result must be published
      const authUserSummary = await getAuthUser(req);
      const isAdminSummary = isAdminUser(authUserSummary);
      if (!isAdminSummary) {
        const assigned = await isAssignedClassTeacher(
          authUserSummary,
          studentClass,
        );
        if (!assigned) {
          return res.status(403).json({
            success: false,
            notAssignedClassTeacher: true,
            isPublished: false,
            isCTPublished: false,
            message: "আপনি এই শ্রেণির নির্ধারিত শ্রেণি শিক্ষক নন।",
            data: [],
          });
        }
        if (!isPublished) {
          return res.status(403).json({
            success: false,
            isPublished: false,
            isCTPublished,
            message: "এই শ্রেণির ফলাফল এখনো প্রকাশ করা হয়নি।",
            data: [],
          });
        }
      }

      const syllabusMap = await getSyllabusMapForClass(studentClass);
      const subjects = sortSubjectsByClassOrder(
        Array.from(subjectSet),
        studentClass,
        syllabusMap,
      );

      const getGradeInfo = (total, isAbs) =>
        getInstitutionalSubjectGrade(total, isAbs);

      const rows = students.map((st) => {
        const sid = String(st.studentId);
        const deduped = deduplicateSubjectMarks(
          marksByStudent[sid] || [],
          studentClass
        );
        const subMap = {};
        deduped.forEach((m) => {
          subMap[m.subject] = m;
        });

        let totalMarks = 0;
        let totalPoints = 0;
        let absentCount = 0;
        let failedCount = 0;
        const subjectResults = {};

        const targetSubs = subjects.length > 0 ? subjects : Object.keys(subMap);
        targetSubs.forEach((sub) => {
          const item = subMap[sub];
          const td = item?.[examKey] || {};
          const state = item ? getSemesterMarkState(td) : { status: "empty" };
          const isAbs =
            !item || state.status === "absent" || state.status === "empty";
          const ct = isAbs ? 0 : state.ct;
          const exam = isAbs ? 0 : state.exam;
          const total = isAbs ? 0 : state.total;
          const { grade, point } = getGradeInfo(total, isAbs);

          if (isAbs) {
            absentCount++;
          } else {
            totalMarks += total;
            totalPoints += point;
            if (total < 40) failedCount++;
          }

          subjectResults[sub] = {
            ct: isAbs ? "অনুপস্থিত" : ct,
            exam: isAbs ? "অনুপস্থিত" : exam,
            total: isAbs ? "অনুপস্থিত" : total,
            grade,
            point: isAbs ? "-" : point,
            isAbsent: isAbs,
          };
        });

        const subCount = targetSubs.length;
        const isAbsentAll = subCount === 0 || absentCount === subCount;
        const isPartialAbsent = absentCount > 0 && absentCount < subCount;
        const hasFailed = failedCount > 0;
        const isPassed = subCount > 0 && !hasFailed && absentCount === 0;
        const gpa =
          isPassed && subCount > 0
            ? Number(Math.min(5.0, totalPoints / subCount).toFixed(2))
            : hasFailed
              ? 0.0
              : "-";
        const overallGrade = !isPassed
          ? hasFailed
            ? "F"
            : isAbsentAll
              ? "অনুঃ"
              : "অসম্পূর্ণ"
          : getInstitutionalOverallGrade(gpa, true);
        const status = isPassed
          ? "উত্তীর্ণ"
          : hasFailed
            ? "অকৃতকার্য"
            : isAbsentAll
              ? "অনুপস্থিত"
              : "অসম্পূর্ণ";

        return {
          _id: st._id,
          studentId: sid,
          roll: st.roll || st.officeUse?.rollNumber || "N/A",
          studentName:
            st.studentNameBangla || st.studentNameEnglish || "N/A",
          fatherName: st.fatherNameBangla || "",
          className: studentClass,
          subjectResults,
          totalMarks,
          maxTotalMarks: subCount * 100,
          percentage:
            subCount > 0
              ? Number(((totalMarks / (subCount * 100)) * 100).toFixed(2))
              : 0,
          gpa,
          grade: overallGrade,
          status,
          isPassed,
          hasFailed,
          isAbsentAll,
          isPartialAbsent,
          absentCount,
          failedCount,
          meritPosition: null,
        };
      });

      // Rank passed students by totalMarks DESC -> gpa DESC -> roll ASC
      const passed = rows
        .filter((r) => r.isPassed)
        .sort((a, b) => {
          if (b.totalMarks !== a.totalMarks) return b.totalMarks - a.totalMarks;
          if (Math.abs(b.gpa - a.gpa) > 0.001) return b.gpa - a.gpa;
          return (parseInt(a.roll, 10) || 999999) - (parseInt(b.roll, 10) || 999999);
        });

      passed.forEach((st, idx) => {
        if (idx > 0 && st.totalMarks === passed[idx - 1].totalMarks) {
          st.meritPosition = passed[idx - 1].meritPosition;
        } else {
          st.meritPosition = idx + 1;
        }
      });

      const totalStudents = rows.length;
      const passedCount = passed.length;
      const absentStudentsCount = rows.filter((r) => r.isAbsentAll).length;
      const failedStudentsCount = rows.filter(
        (r) => !r.isAbsentAll && r.hasFailed,
      ).length;
      const incompleteStudentsCount = rows.filter(
        (r) => !r.isAbsentAll && !r.hasFailed && r.isPartialAbsent,
      ).length;
      const gpa5Count = passed.filter((r) => r.gpa >= 5.0).length;
      const highestMarks = passed[0]?.totalMarks || 0;

      res.status(200).json({
        success: true,
        meta: {
          className: studentClass,
          year: targetYear,
          examType: examKey,
          isPublished,
          isCTPublished,
          subjects,
        },
        stats: {
          totalStudents,
          passedCount,
          failedCount: failedStudentsCount,
          absentCount: absentStudentsCount,
          incompleteCount: incompleteStudentsCount,
          passRate:
            totalStudents - absentStudentsCount > 0
              ? Number(
                  (
                    (passedCount / (totalStudents - absentStudentsCount)) *
                    100
                  ).toFixed(2),
                )
              : 0,
          gpa5Count,
          highestMarks,
        },
        data: rows,
      });
    } catch (error) {
      console.error("Class Result Summary Error:", error);
      res.status(500).json({
        success: false,
        message: "শ্রেণিভিত্তিক ফলাফল সামারি প্রস্তুত করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  if (app) {
    app.use(router);
  }

  return router;
}

module.exports = resultRoutes;
