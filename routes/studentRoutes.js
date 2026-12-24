const express = require("express");
const { ObjectId } = require("mongodb");
const { requireAdmin } = require("../middleware/authMiddleware");
const { ensureStudentPortalAccount } = require("../utils/studentAccountHelper");
const institutionConfig = require("../config/institutionConfig");

function studentRoutes(collections, helpers) {
  const router = express.Router();
  const {
    studentsCollection,
    admissionCollection,
    usersCollection,
    accountsCollection,
  } = collections;
  const {
    sanitizeYear,
    getAuthUser,
    hashUserPassword,
    bnToEnDigits,
    escapeRegex,
    buildStudentIdQuery,
  } = helpers;
  const adminOnly = requireAdmin(getAuthUser || (async () => null));

  /**
   * নির্দিষ্ট ক্লাস এবং স্ট্যাটাস অনুযায়ী শিক্ষার্থীদের তালিকা নিয়ে আসার API
   * Endpoint: GET /api/students?class=প্লে&status=approved
   */
  router.get("/api/students", async (req, res) => {
    try {
      const {
        class: className,
        status,
        search,
        sessionYear,
        division,
        academyType,
        type,
        feeCategory,
        activity,
        page,
        limit,
      } = req.query;

      // ১. ডায়নামিক ফিল্টার অবজেক্ট
      const andClauses = [];

      // অ্যাক্টিভিটি ফিল্টার (গ্লোবাল ডিফল্ট: শুধুমাত্র active শিক্ষার্থী)
      if (activity && activity !== "all") {
        if (activity === "inactive") {
          andClauses.push({
            activity: { $in: ["permanent_inactive", "temporary_inactive"] },
          });
        } else {
          andClauses.push({
            activity: { $regex: new RegExp(`^${activity.trim()}$`, "i") },
          });
        }
      } else if (!activity) {
        // STRICT GLOBAL DEFAULT: শুধুমাত্র active শিক্ষার্থীরা আসবে
        andClauses.push({ activity: "active" });
      }

      if (status) {
        andClauses.push({
          status: { $regex: new RegExp(`^${status}$`, "i") },
        });
      }

      if (sessionYear && sessionYear !== "all") {
        const cleanSessionYear = sanitizeYear(sessionYear);
        andClauses.push({
          sessionYear: { $regex: new RegExp(`^${cleanSessionYear}`) },
        });
      }

      if (division && division !== "all") {
        if (division === "preHifz") {
          andClauses.push({ "divisionPreHifz.active": true });
        } else if (division === "hifz") {
          andClauses.push({ "divisionHifz.active": true });
        } else if (division === "academy") {
          andClauses.push({ "divisionAcademy.active": true });
        }
      }

      if (academyType && academyType !== "all") {
        andClauses.push({
          "divisionAcademy.active": true,
          "divisionAcademy.academyType": academyType,
        });
      }

      if (className && className !== "all" && className) {
        andClauses.push({
          $or: [
            { "divisionAcademy.class": className },
            { "divisionHifz.class": className },
            { "divisionPreHifz.class": className },
          ],
        });
      }

      if (type && type !== "all") {
        andClauses.push({
          $or: [
            { "divisionPreHifz.active": true, "divisionPreHifz.type": type },
            { "divisionHifz.active": true, "divisionHifz.type": type },
            { "divisionAcademy.active": true, "divisionAcademy.type": type },
          ],
        });
      }

      if (feeCategory && feeCategory !== "all") {
        andClauses.push({ "officeUse.feeCategory": feeCategory });
      }

      if (search) {
        const searchRegex = { $regex: search, $options: "i" };
        andClauses.push({
          $or: [
            { studentNameBangla: searchRegex },
            { studentNameEnglish: searchRegex },
            { studentId: searchRegex },
          ],
        });
      }

      const filter = andClauses.length > 0 ? { $and: andClauses } : {};

      // ২. ডাটাবেজ থেকে ডাটা খোঁজা এবং রোল নম্বর অনুযায়ী গাণিতিক সর্টিং (numeric ordering)
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, parseInt(limit, 10) || 20);
      const skip = (pageNum - 1) * limitNum;

      const total = await studentsCollection.countDocuments(filter);
      const totalPages = Math.ceil(total / limitNum) || 1;

      // Compute division breakdown counts matching the active filters
      const preHifzHifzFilter = {
        ...filter,
        $or: [{ "divisionPreHifz.active": true }, { "divisionHifz.active": true }],
      };
      const academyFilter = {
        ...filter,
        "divisionAcademy.active": true,
      };

      const [preHifzHifzTotal, academyTotal] = await Promise.all([
        studentsCollection.countDocuments(preHifzHifzFilter),
        studentsCollection.countDocuments(academyFilter),
      ]);

      // Enforce canonical class-wise ordering: Play -> Nursery -> ... -> Class 10 -> Pre-Hifz -> Hifz
      const pipeline = [
        { $match: filter },
        {
          $addFields: {
            extractedClass: {
              $cond: [
                { $eq: ["$divisionAcademy.active", true] },
                { $ifNull: ["$divisionAcademy.class", ""] },
                {
                  $cond: [
                    { $eq: ["$divisionPreHifz.active", true] },
                    { $ifNull: ["$divisionPreHifz.class", ""] },
                    {
                      $cond: [
                        { $eq: ["$divisionHifz.active", true] },
                        { $ifNull: ["$divisionHifz.class", ""] },
                        { $ifNull: ["$officeUse.recommendedClass", ""] },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $addFields: {
            classRank: {
              $switch: {
                branches: [
                  { case: { $regexMatch: { input: "$extractedClass", regex: "প্লে|play", options: "i" } }, then: 10 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "নার্সারি|নার্সারী|nursery", options: "i" } }, then: 20 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "কেজি|kg", options: "i" } }, then: 30 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "প্রথম|১ম|one", options: "i" } }, then: 40 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "দ্বিতীয়|দ্বীতিয়|২য়|two", options: "i" } }, then: 50 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "তৃতীয়|৩য়|three", options: "i" } }, then: 60 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "চতুর্থ|৪র্থ|four", options: "i" } }, then: 70 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "পঞ্চম|৫ম|five", options: "i" } }, then: 80 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "ষষ্ঠ|৬ষ্ঠ|six", options: "i" } }, then: 90 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "সপ্তম|৭ম|seven", options: "i" } }, then: 100 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "অষ্টম|৮ম|eight", options: "i" } }, then: 110 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "নবম|৯ম|nine", options: "i" } }, then: 120 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "দশম|১০ম|ten", options: "i" } }, then: 130 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "১১|একাদশ", options: "i" } }, then: 140 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "১২|দ্বাদশ", options: "i" } }, then: 150 },
                  { case: { $or: [{ $eq: ["$divisionPreHifz.active", true] }, { $regexMatch: { input: "$extractedClass", regex: "কায়দা|আমপারা" } }] }, then: 200 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "নাজেরা|নাযেরা" } }, then: 210 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "সবক" } }, then: 220 },
                  { case: { $regexMatch: { input: "$extractedClass", regex: "শুনানি" } }, then: 230 },
                  { case: { $or: [{ $eq: ["$divisionHifz.active", true] }, { $regexMatch: { input: "$extractedClass", regex: "হিফজ" } }] }, then: 240 },
                ],
                default: 900,
              },
            },
          },
        },
        { $sort: { classRank: 1, roll: 1, studentId: 1 } },
        { $skip: skip },
        { $limit: limitNum },
        { $project: { extractedClass: 0, classRank: 0 } },
      ];

      const students = await studentsCollection
        .aggregate(pipeline, { collation: { locale: "en", numericOrdering: true } })
        .toArray();

      // ৩. ফ্রন্টএন্ডের প্রত্যাশিত ফরম্যাটে রেসপন্স পাঠানো
      res.status(200).json({
        success: true,
        data: students,
        total: total,
        page: pageNum,
        limit: limitNum,
        totalPages: totalPages,
        totalCount: total,
        count: students.length,
        currentPage: pageNum,
        stats: {
          total: total,
          preHifzHifz: preHifzHifzTotal,
          academy: academyTotal,
        },
      });
    } catch (error) {
      console.error("Fetch Students API Error:", error);
      res.status(500).json({
        success: false,
        message: "শিক্ষার্থীদের তথ্য লোড করতে ব্যর্থ হয়েছে।",
      });
    }
  });

  /**
   * সিট প্ল্যান আপডেট করার API
   * Endpoint: PATCH /api/students/:id/seat-plan
   */
  router.patch("/api/students/:id/seat-plan", async (req, res) => {
    try {
      const { id } = req.params;
      const { hallNo, benchNo, seatNo, academicYear, examName, year, semester, sessionYear } = req.body;

      const bnToEn = (str) => {
        if (!str && str !== 0) return "";
        const bnDigits = { "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4", "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9" };
        return String(str).replace(/[০-৯]/g, (d) => bnDigits[d] || d);
      };

      const enToBn = (str) => {
        if (!str && str !== 0) return "";
        const enDigits = { "0": "০", "1": "১", "2": "২", "3": "৩", "4": "৪", "5": "৫", "6": "৬", "7": "৭", "8": "৮", "9": "৯" };
        return String(str).replace(/[0-9]/g, (d) => enDigits[d] || d);
      };

      const extractDigits = (val) => {
        if (!val && val !== 0) return "";
        const enStr = bnToEn(val);
        const match = enStr.match(/\d+/);
        return match ? match[0] : String(val).trim();
      };

      const getStudentClassName = (student) => {
        if (!student) return "N/A";
        if (student.divisionPreHifz?.active && student.divisionPreHifz.class) {
          return student.divisionPreHifz.class;
        }
        if (student.divisionHifz?.active && student.divisionHifz.class) {
          return student.divisionHifz.class;
        }
        if (student.divisionAcademy?.active && student.divisionAcademy.class) {
          return student.divisionAcademy.class;
        }
        return student.officeUse?.recommendedClass || student.class || "N/A";
      };

      const getStudentDisplayName = (student) => {
        if (!student) return "শিক্ষার্থী";
        return (
          student.studentNameBangla ||
          student.studentNameEnglish ||
          student.name ||
          "শিক্ষার্থী"
        );
      };

      const getStudentRoll = (student) => {
        if (!student) return "N/A";
        return (
          student.roll ||
          student.officeUse?.rollNumber ||
          student.studentId ||
          "N/A"
        );
      };

      const cleanHallNo = extractDigits(hallNo);
      const cleanBenchNo = extractDigits(benchNo);
      const cleanSeatNo = extractDigits(seatNo);

      let filter;
      let currentObjectId = null;
      try {
        currentObjectId = new ObjectId(id);
        filter = { _id: currentObjectId };
      } catch (e) {
        filter = { studentId: String(id) };
      }

      const currentStudent = await studentsCollection.findOne(filter);
      if (!currentStudent) {
        return res.status(404).json({
          success: false,
          message: "শিক্ষার্থী পাওয়া যায়নি।",
        });
      }
      if (currentStudent._id) {
        currentObjectId = currentStudent._id;
      }

      const rawAcademicYear = academicYear || year || sessionYear || currentStudent.academicYear || currentStudent.sessionYear || "";
      const cleanYear = extractDigits(rawAcademicYear);
      const bnYear = enToBn(cleanYear);
      const cleanExamName = String(examName || semester || currentStudent.seatPlan?.examName || currentStudent.examName || "").trim();

      // ডুপ্লিকেট সিট বুকিং প্রতিরোধ: { academicYear, examName, hallNo, seatNo }
      if (cleanHallNo && cleanSeatNo) {
        const bnHallNo = enToBn(cleanHallNo);
        const bnSeatNo = enToBn(cleanSeatNo);

        const conflictQuery = {
          status: { $regex: /^approved$/i },
          activity: { $regex: /^active$/i },
          $and: [
            {
              $or: [
                { hallNo: cleanHallNo },
                { hallNo: Number(cleanHallNo) },
                { hallNo: bnHallNo },
                { hallNo: { $regex: new RegExp(`^(?:(হল|hall)\\s*(নং|no\\.?)?\\s*[-—]?)?\\s*(${cleanHallNo}|${bnHallNo})$`, "i") } },
                { "seatPlan.hallNo": cleanHallNo },
                { "seatPlan.hallNo": Number(cleanHallNo) },
                { "seatPlan.hallNo": bnHallNo },
                { "seatPlan.hallNo": { $regex: new RegExp(`^(?:(হল|hall)\\s*(নং|no\\.?)?\\s*[-—]?)?\\s*(${cleanHallNo}|${bnHallNo})$`, "i") } },
              ],
            },
            {
              $or: [
                { seatNo: cleanSeatNo },
                { seatNo: Number(cleanSeatNo) },
                { seatNo: bnSeatNo },
                { "seatPlan.seatNo": cleanSeatNo },
                { "seatPlan.seatNo": Number(cleanSeatNo) },
                { "seatPlan.seatNo": bnSeatNo },
              ],
            },
          ],
        };

        // বর্তমান শিক্ষার্থীর নিজস্ব রেকর্ড বাদ দেয়া
        const excludeConditions = [];
        if (currentObjectId) {
          excludeConditions.push({ _id: { $ne: currentObjectId } });
        }
        if (currentStudent.studentId) {
          excludeConditions.push({ studentId: { $ne: String(currentStudent.studentId) } });
        }
        if (currentStudent.roll) {
          excludeConditions.push({ roll: { $ne: String(currentStudent.roll) } });
        }
        if (excludeConditions.length > 0) {
          conflictQuery.$and.push(...excludeConditions);
        }

        if (cleanYear) {
          conflictQuery.$and.push({
            $or: [
              { sessionYear: cleanYear },
              { sessionYear: bnYear },
              { sessionYear: { $regex: new RegExp(cleanYear, "i") } },
              { academicYear: cleanYear },
              { academicYear: bnYear },
              { "seatPlan.academicYear": cleanYear },
              { "seatPlan.academicYear": bnYear },
              { "seatPlan.sessionYear": cleanYear },
              { "seatPlan.sessionYear": bnYear },
            ],
          });
        }

        const existingOccupant = await studentsCollection.findOne(conflictQuery);
        if (existingOccupant) {
          const occupantName = getStudentDisplayName(existingOccupant);
          const occupantRoll = getStudentRoll(existingOccupant);
          const occupantClass = getStudentClassName(existingOccupant);
          return res.status(409).json({
            success: false,
            message: `Seat No ${cleanSeatNo} in Hall ${cleanHallNo} is already booked for ${occupantName} (Roll: ${occupantRoll}, Class: ${occupantClass}).`,
          });
        }
      }

      const updateDoc = {
        $set: {
          "seatPlan.hallNo": cleanHallNo,
          "seatPlan.benchNo": cleanBenchNo,
          "seatPlan.seatNo": cleanSeatNo,
          "seatPlan.academicYear": rawAcademicYear || cleanYear || institutionConfig.academics.currentSessionBn,
          "seatPlan.examName": cleanExamName,
          hallNo: cleanHallNo,
          benchNo: cleanBenchNo,
          seatNo: cleanSeatNo,
          academicYear: rawAcademicYear || cleanYear || institutionConfig.academics.currentSessionBn,
          examName: cleanExamName,
          updatedAt: new Date(),
        },
      };

      await studentsCollection.updateOne({ _id: currentStudent._id }, updateDoc);

      res.status(200).json({
        success: true,
        message: "সিট প্ল্যান সফলভাবে আপডেট করা হয়েছে।",
        data: {
          hallNo: cleanHallNo,
          benchNo: cleanBenchNo,
          seatNo: cleanSeatNo,
          academicYear: rawAcademicYear || cleanYear || institutionConfig.academics.currentSessionBn,
          examName: cleanExamName,
        },
      });
    } catch (error) {
      console.error("Update Seat Plan Error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে সিট প্ল্যান আপডেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * বাল্ক সিট প্ল্যান আপডেট করার API (Bulk update)
   * Endpoint: POST /api/students/bulk-seat-plan
   */
  router.post("/api/students/bulk-seat-plan", async (req, res) => {
    try {
      const { updates, academicYear, examName } = req.body;
      if (!Array.isArray(updates) || updates.length === 0) {
        return res.status(400).json({ success: false, message: "No updates provided" });
      }

      const bnToEn = (str) => {
        if (!str && str !== 0) return "";
        const bnDigits = { "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4", "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9" };
        return String(str).replace(/[০-৯]/g, (d) => bnDigits[d] || d);
      };

      const enToBn = (str) => {
        if (!str && str !== 0) return "";
        const enDigits = { "0": "০", "1": "১", "2": "২", "3": "৩", "4": "৪", "5": "৫", "6": "৬", "7": "৭", "8": "৮", "9": "৯" };
        return String(str).replace(/[0-9]/g, (d) => enDigits[d] || d);
      };

      const extractDigits = (val) => {
        if (!val && val !== 0) return "";
        const enStr = bnToEn(val);
        const match = enStr.match(/\d+/);
        return match ? match[0] : String(val).trim();
      };

      const getStudentClassName = (student) => {
        if (!student) return "N/A";
        if (student.divisionPreHifz?.active && student.divisionPreHifz.class) {
          return student.divisionPreHifz.class;
        }
        if (student.divisionHifz?.active && student.divisionHifz.class) {
          return student.divisionHifz.class;
        }
        if (student.divisionAcademy?.active && student.divisionAcademy.class) {
          return student.divisionAcademy.class;
        }
        return student.officeUse?.recommendedClass || student.class || "N/A";
      };

      const getStudentDisplayName = (student) => {
        if (!student) return "শিক্ষার্থী";
        return (
          student.studentNameBangla ||
          student.studentNameEnglish ||
          student.name ||
          "শিক্ষার্থী"
        );
      };

      const getStudentRoll = (student) => {
        if (!student) return "N/A";
        return (
          student.roll ||
          student.officeUse?.rollNumber ||
          student.studentId ||
          "N/A"
        );
      };

      // ব্যাচের ভেতরে কোনো অভ্যন্তরীণ সিট ডুপ্লিকেশন আছে কিনা তা পরীক্ষা
      const batchSeen = new Map();
      for (const u of updates) {
        const cleanHallNo = extractDigits(u.hallNo);
        const cleanSeatNo = extractDigits(u.seatNo);
        if (cleanHallNo && cleanSeatNo) {
          const key = `${cleanHallNo}-${cleanSeatNo}`;
          if (batchSeen.has(key)) {
            const prev = batchSeen.get(key);
            if (String(prev.id) !== String(u.id)) {
              return res.status(409).json({
                success: false,
                message: `Seat No ${cleanSeatNo} in Hall ${cleanHallNo} is already assigned multiple times in this batch.`,
              });
            }
          }
          batchSeen.set(key, u);
        }
      }

      // প্রতিটি আপডেটের জন্য ডাটাবেজে কনফ্লিক্ট চেক
      for (const u of updates) {
        const cleanHallNo = extractDigits(u.hallNo);
        const cleanSeatNo = extractDigits(u.seatNo);

        if (cleanHallNo && cleanSeatNo) {
          let studentFilter;
          let currentObjectId = null;
          try {
            currentObjectId = new ObjectId(u.id);
            studentFilter = { _id: currentObjectId };
          } catch (e) {
            studentFilter = { studentId: String(u.id) };
          }

          const currentStudent = await studentsCollection.findOne(studentFilter);
          if (currentStudent?._id) currentObjectId = currentStudent._id;

          const rawYear = u.academicYear || academicYear || u.sessionYear || currentStudent?.academicYear || currentStudent?.sessionYear || "";
          const cleanYear = extractDigits(rawYear);
          const bnYear = enToBn(cleanYear);
          const cleanExam = String(u.examName || examName || currentStudent?.seatPlan?.examName || currentStudent?.examName || "").trim();
          const bnHallNo = enToBn(cleanHallNo);
          const bnSeatNo = enToBn(cleanSeatNo);

          const conflictQuery = {
            status: { $regex: /^approved$/i },
            activity: { $regex: /^active$/i },
            $and: [
              {
                $or: [
                  { hallNo: cleanHallNo },
                  { hallNo: Number(cleanHallNo) },
                  { hallNo: bnHallNo },
                  { hallNo: { $regex: new RegExp(`^(?:(হল|hall)\\s*(নং|no\\.?)?\\s*[-—]?)?\\s*(${cleanHallNo}|${bnHallNo})$`, "i") } },
                  { "seatPlan.hallNo": cleanHallNo },
                  { "seatPlan.hallNo": Number(cleanHallNo) },
                  { "seatPlan.hallNo": bnHallNo },
                  { "seatPlan.hallNo": { $regex: new RegExp(`^(?:(হল|hall)\\s*(নং|no\\.?)?\\s*[-—]?)?\\s*(${cleanHallNo}|${bnHallNo})$`, "i") } },
                ],
              },
              {
                $or: [
                  { seatNo: cleanSeatNo },
                  { seatNo: Number(cleanSeatNo) },
                  { seatNo: bnSeatNo },
                  { "seatPlan.seatNo": cleanSeatNo },
                  { "seatPlan.seatNo": Number(cleanSeatNo) },
                  { "seatPlan.seatNo": bnSeatNo },
                ],
              },
            ],
          };

          const exclude = [];
          if (currentObjectId) exclude.push({ _id: { $ne: currentObjectId } });
          if (currentStudent?.studentId) exclude.push({ studentId: { $ne: String(currentStudent.studentId) } });
          if (currentStudent?.roll) exclude.push({ roll: { $ne: String(currentStudent.roll) } });
          if (exclude.length > 0) conflictQuery.$and.push(...exclude);

          if (cleanYear) {
            conflictQuery.$and.push({
              $or: [
                { sessionYear: cleanYear },
                { sessionYear: bnYear },
                { sessionYear: { $regex: new RegExp(cleanYear, "i") } },
                { academicYear: cleanYear },
                { academicYear: bnYear },
                { "seatPlan.academicYear": cleanYear },
                { "seatPlan.academicYear": bnYear },
                { "seatPlan.sessionYear": cleanYear },
                { "seatPlan.sessionYear": bnYear },
              ],
            });
          }

          const existingOccupant = await studentsCollection.findOne(conflictQuery);
          if (existingOccupant) {
            const occupantName = getStudentDisplayName(existingOccupant);
            const occupantRoll = getStudentRoll(existingOccupant);
            const occupantClass = getStudentClassName(existingOccupant);
            return res.status(409).json({
              success: false,
              message: `Seat No ${cleanSeatNo} in Hall ${cleanHallNo} is already booked for ${occupantName} (Roll: ${occupantRoll}, Class: ${occupantClass}).`,
            });
          }
        }
      }

      const bulkOps = updates.map((u) => {
        let filter;
        try {
          filter = { _id: new ObjectId(u.id) };
        } catch (e) {
          filter = { studentId: String(u.id) };
        }

        const cleanHallNo = extractDigits(u.hallNo);
        const cleanBenchNo = extractDigits(u.benchNo);
        const cleanSeatNo = extractDigits(u.seatNo);
        const rawYear = u.academicYear || academicYear || u.sessionYear || "";
        const cleanExam = String(u.examName || examName || "").trim();

        return {
          updateOne: {
            filter,
            update: {
              $set: {
                "seatPlan.hallNo": cleanHallNo,
                "seatPlan.benchNo": cleanBenchNo,
                "seatPlan.seatNo": cleanSeatNo,
                "seatPlan.academicYear": rawYear || institutionConfig.academics.currentSessionBn,
                "seatPlan.examName": cleanExam,
                hallNo: cleanHallNo,
                benchNo: cleanBenchNo,
                seatNo: cleanSeatNo,
                academicYear: rawYear || institutionConfig.academics.currentSessionBn,
                examName: cleanExam,
                updatedAt: new Date(),
              },
            },
          },
        };
      });

      const bulkResult = await studentsCollection.bulkWrite(bulkOps);

      res.status(200).json({
        success: true,
        message: "সকল সিট প্ল্যান সফলভাবে আপডেট করা হয়েছে।",
        modifiedCount: bulkResult.modifiedCount,
      });
    } catch (error) {
      console.error("Bulk Seat Plan Error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে বাল্ক সিট প্ল্যান আপডেট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ১. স্টুডেন্টের নির্দিষ্ট তথ্য লোড করার জন্য (GET API)
   * Endpoint: GET /api/students/edit/:id
   */
  router.get("/api/students/edit/:id", async (req, res) => {
    try {
      const id = req.params.id;

      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অকার্যকর আইডি ফর্ম্যাট।",
        });
      }

      const student = await studentsCollection.findOne({
        _id: new ObjectId(id),
      });

      if (student) {
        res.json({ success: true, data: student });
      } else {
        res.status(404).json({
          success: false,
          message: "শিক্ষার্থীর কোনো তথ্য পাওয়া যায়নি।",
        });
      }
    } catch (error) {
      console.error("GET Student Error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ২. স্টুডেন্টের আপডেটকৃত তথ্য সেভ করার জন্য (PUT API)
   * Endpoint: PUT /api/students/edit/:id
   */
  router.put("/api/students/edit/:id", async (req, res) => {
    try {
      const id = req.params.id;

      if (!ObjectId.isValid(id)) {
        return res.status(400).json({
          success: false,
          message: "অকার্যকর আইডি ফর্ম্যাট।",
        });
      }

      // ক্লায়েন্ট পেজ থেকে পাঠানো ডেটা
      const updatedData = req.body;

      if (updatedData.sessionYear) {
        updatedData.sessionYear = sanitizeYear(
          updatedData.sessionYear,
          institutionConfig.academics.currentSessionBn,
        );
      }

      // আপডেট করার সময় MongoDB-র ডিফল্ট `_id` ফিল্ডটি বাদ রাখা সুরক্ষিত
      delete updatedData._id;

      const filter = { _id: new ObjectId(id) };
      const updateDoc = {
        $set: {
          ...updatedData,
          updatedAt: new Date(), // আপডেট করার সময় রেকর্ড রাখার জন্য
        },
      };

      const result = await studentsCollection.updateOne(filter, updateDoc);

      if (result.matchedCount === 0) {
        return res.status(404).json({
          success: false,
          message: "আপডেট করার জন্য শিক্ষার্থীর তথ্য পাওয়া যায়নি।",
        });
      }

      // Sync back to admissionCollection if studentId exists
      const updatedStudent = await studentsCollection.findOne(filter);
      if (updatedStudent && updatedStudent.studentId) {
        const admissionFilter = { studentId: updatedStudent.studentId };
        const admissionDoc = { ...updatedStudent };
        delete admissionDoc._id; // Ensure we don't try to change original _id

        await admissionCollection.updateOne(admissionFilter, {
          $set: admissionDoc,
        });
      }

      res.json({
        success: true,
        message: "শিক্ষার্থীর তথ্য সফলভাবে আপডেট করা হয়েছে।",
        modifiedCount: result.modifiedCount,
      });
    } catch (error) {
      console.error("PUT Student Error:", error);
      res.status(500).json({
        success: false,
        message: "তথ্য আপডেট করার সময় সার্ভারে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৩. শিক্ষার্থীর অ্যাক্টিভিটি স্ট্যাটাস (active, permanent_inactive, temporary_inactive) আপডেট করার API
   * Endpoint: PATCH /api/students/:id/activity
   */
  router.patch("/api/students/:id/activity", async (req, res) => {
    try {
      const { id } = req.params;
      const { activity } = req.body;

      const allowedActivities = [
        "active",
        "permanent_inactive",
        "temporary_inactive",
      ];

      if (!activity || !allowedActivities.includes(activity)) {
        return res.status(400).json({
          success: false,
          message: `অকার্যকর অ্যাক্টিভিটি স্ট্যাটাস। গ্রহণযোগ্য মান: ${allowedActivities.join(", ")}`,
        });
      }

      let filter;
      if (ObjectId.isValid(id)) {
        filter = {
          $or: [{ _id: new ObjectId(id) }, { studentId: String(id) }],
        };
      } else {
        filter = { studentId: String(id) };
      }

      const student = await studentsCollection.findOne(filter);
      if (!student) {
        return res.status(404).json({
          success: false,
          message: "শিক্ষার্থী পাওয়া যায়নি।",
        });
      }

      const updateDoc = {
        $set: {
          activity,
          updatedAt: new Date(),
        },
      };

      await studentsCollection.updateOne({ _id: student._id }, updateDoc);

      // Sync to admissionCollection if studentId exists
      if (student.studentId) {
        await admissionCollection.updateOne(
          { studentId: student.studentId },
          { $set: { activity, updatedAt: new Date() } },
        );
      }

      res.status(200).json({
        success: true,
        message: `শিক্ষার্থীর স্ট্যাটাস সফলভাবে '${activity}' করা হয়েছে।`,
        activity,
        studentId: student.studentId,
      });
    } catch (error) {
      console.error("Student Activity Update Error:", error);
      res.status(500).json({
        success: false,
        message: "সার্ভারে স্ট্যাটাস পরিবর্তন করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * অভিভাবক ডিরেক্টরি (Server-Side Filtered, Class-Ordered, Paginated Guardian List)
   * Endpoint: GET /api/students/parents-directory?class=...&division=...&search=...&page=1&limit=30
   */
  router.get("/api/students/parents-directory", async (req, res) => {
    try {
      const {
        class: className,
        division,
        search,
        sessionYear,
        page,
        limit,
      } = req.query;

      const andClauses = [
        { status: { $regex: /^approved$/i } },
        { activity: "active" },
      ];

      if (sessionYear && sessionYear !== "all") {
        const cleanY = sanitizeYear(sessionYear);
        andClauses.push({ sessionYear: { $regex: new RegExp(`^${cleanY}`) } });
      }
      if (division && division !== "all") {
        if (division === "preHifz") andClauses.push({ "divisionPreHifz.active": true });
        else if (division === "hifz") andClauses.push({ "divisionHifz.active": true });
        else if (division === "academy") andClauses.push({ "divisionAcademy.active": true });
      }
      if (className && className !== "all") {
        andClauses.push({
          $or: [
            { "divisionAcademy.class": className },
            { "divisionHifz.class": className },
            { "divisionPreHifz.class": className },
            { "officeUse.recommendedClass": className },
          ],
        });
      }
      if (search && String(search).trim()) {
        const rx = { $regex: String(search).trim(), $options: "i" };
        andClauses.push({
          $or: [
            { studentNameBangla: rx },
            { studentNameEnglish: rx },
            { studentId: rx },
            { fatherNameBangla: rx },
            { fatherNameEnglish: rx },
            { fatherMobile: rx },
            { motherNameBangla: rx },
            { motherMobile: rx },
            { guardianName: rx },
            { guardianMobile: rx },
          ],
        });
      }

      const filter = { $and: andClauses };
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.max(1, Math.min(500, parseInt(limit, 10) || 50));
      const skip = (pageNum - 1) * limitNum;

      const total = await studentsCollection.countDocuments(filter);

      const docs = await studentsCollection
        .find(filter)
        .project({
          studentId: 1,
          roll: 1,
          studentNameBangla: 1,
          studentNameEnglish: 1,
          sessionYear: 1,
          fatherNameBangla: 1,
          fatherNameEnglish: 1,
          fatherMobile: 1,
          fatherOccupation: 1,
          motherNameBangla: 1,
          motherMobile: 1,
          guardianName: 1,
          guardianMobile: 1,
          guardianRelation: 1,
          currentAddress: 1,
          permanentAddress: 1,
          divisionAcademy: 1,
          divisionHifz: 1,
          divisionPreHifz: 1,
          officeUse: 1,
        })
        .sort({ roll: 1, studentId: 1 })
        .collation({ locale: "en", numericOrdering: true })
        .skip(skip)
        .limit(limitNum)
        .toArray();

      const data = docs.map((s) => {
        const resolvedClass =
          (s.divisionAcademy?.active && s.divisionAcademy.class) ||
          (s.divisionPreHifz?.active && s.divisionPreHifz.class) ||
          (s.divisionHifz?.active && s.divisionHifz.class) ||
          s.officeUse?.recommendedClass ||
          "N/A";
        const resolvedDivision = s.divisionAcademy?.active
          ? "একাডেমিক"
          : s.divisionPreHifz?.active
            ? "প্রি-হিফজ"
            : s.divisionHifz?.active
              ? "হিফজ"
              : "সাধারণ";
        return {
          _id: s._id,
          studentId: s.studentId || "",
          roll: s.roll || s.officeUse?.rollNumber || "",
          studentName: s.studentNameBangla || s.studentNameEnglish || "",
          className: resolvedClass,
          division: resolvedDivision,
          sessionYear: s.sessionYear || "",
          fatherName: s.fatherNameBangla || s.fatherNameEnglish || "",
          fatherMobile: s.fatherMobile || "",
          fatherOccupation: s.fatherOccupation || "",
          motherName: s.motherNameBangla || "",
          motherMobile: s.motherMobile || "",
          guardianName:
            s.guardianName || s.fatherNameBangla || s.motherNameBangla || "",
          guardianMobile:
            s.guardianMobile || s.fatherMobile || s.motherMobile || "",
          guardianRelation: s.guardianRelation || "পিতা",
          address: s.currentAddress || s.permanentAddress || {},
        };
      });

      res.status(200).json({
        success: true,
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum) || 1,
        data,
      });
    } catch (error) {
      console.error("Parents Directory API Error:", error);
      res.status(500).json({
        success: false,
        message: "অভিভাবকদের তথ্য লোড করতে ব্যর্থ হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * নির্দিষ্ট শিক্ষার্থীর পোর্টাল লগইন অ্যাকাউন্ট স্ট্যাটাস দেখার API (Admin Only)
   * Endpoint: GET /api/admin/students/:studentId/portal-account
   */
  router.get(
    "/api/admin/students/:studentId/portal-account",
    adminOnly,
    async (req, res) => {
      try {
        const cleanSid = bnToEnDigits(String(req.params.studentId || "").trim());
        if (!cleanSid) {
          return res.status(400).json({
            success: false,
            message: "শিক্ষার্থী আইডি প্রদান করুন।",
          });
        }

        const studentQuery = buildStudentIdQuery(cleanSid);
        const student = studentQuery
          ? await studentsCollection.findOne({
              $and: [{ status: { $ne: "Deleted" } }, studentQuery],
            })
          : null;

        if (!student) {
          return res.status(404).json({
            success: false,
            message: "শিক্ষার্থী পাওয়া যায়নি।",
          });
        }

        const canonicalSid = bnToEnDigits(String(student.studentId || cleanSid).trim());
        const linkedUser = await usersCollection.findOne({
          $or: [
            { studentId: canonicalSid },
            { linkedStudentIds: canonicalSid },
            { studentMongoId: String(student._id) },
          ],
        });

        res.json({
          success: true,
          linked: Boolean(linkedUser),
          student: {
            _id: String(student._id),
            studentId: canonicalSid,
            name: student.studentNameBangla || student.studentNameEnglish || "",
            fatherEmail: student.fatherEmail || "",
            fatherMobile: student.fatherMobile || student.guardianMobile || "",
          },
          account: linkedUser
            ? {
                id: String(linkedUser._id),
                name: linkedUser.name,
                email: linkedUser.email,
                role: linkedUser.role,
                studentId: linkedUser.studentId || canonicalSid,
                isBanned: Boolean(
                  linkedUser.isBanned || linkedUser.status === "banned",
                ),
              }
            : null,
        });
      } catch (error) {
        console.error("GET student portal account error:", error);
        res.status(500).json({
          success: false,
          message: "পোর্টাল অ্যাকাউন্ট তথ্য লোড করতে সমস্যা হয়েছে।",
        });
      }
    },
  );

  /**
   * শিক্ষার্থীর জন্য পোর্টাল লগইন অ্যাকাউন্ট তৈরি / পাসওয়ার্ড সেট বা আপডেট API (Admin Only)
   * Endpoint: POST /api/admin/students/:studentId/portal-account
   */
  router.post(
    "/api/admin/students/:studentId/portal-account",
    adminOnly,
    async (req, res) => {
      try {
        const cleanSid = bnToEnDigits(String(req.params.studentId || "").trim());
        const { password, email, role = "student", name } = req.body || {};

        if (!cleanSid) {
          return res.status(400).json({
            success: false,
            message: "শিক্ষার্থী আইডি আবশ্যক।",
          });
        }

        const studentQuery = buildStudentIdQuery(cleanSid);
        const student = studentQuery
          ? await studentsCollection.findOne({
              $and: [{ status: { $ne: "Deleted" } }, studentQuery],
            })
          : null;

        if (!student) {
          return res.status(404).json({
            success: false,
            message: "শিক্ষার্থী পাওয়া যায়নি।",
          });
        }

        const canonicalSid = bnToEnDigits(String(student.studentId || cleanSid).trim());
        const allowedRole =
          String(role || "student").toLowerCase() === "parent"
            ? "parent"
            : "student";

        let existingUser = await usersCollection.findOne({
          $or: [
            { studentId: canonicalSid },
            { linkedStudentIds: canonicalSid },
            { studentMongoId: String(student._id) },
          ],
        });

        const providedEmail = String(email || "").trim().toLowerCase();
        if (!existingUser && providedEmail) {
          existingUser = await usersCollection.findOne({
            email: { $regex: new RegExp(`^${escapeRegex(providedEmail)}$`, "i") },
          });
        }

        const effectivePassword =
          password !== undefined && String(password).trim() !== ""
            ? String(password)
            : !existingUser
              ? canonicalSid
              : "";

        const isDefaultIdPassword =
          effectivePassword &&
          bnToEnDigits(effectivePassword.trim()) === canonicalSid;

        if (
          effectivePassword &&
          !isDefaultIdPassword &&
          effectivePassword.length < 6
        ) {
          return res.status(400).json({
            success: false,
            message:
              "পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে (অথবা ডিফল্ট শিক্ষার্থী আইডি ব্যবহার করুন)।",
          });
        }

        const now = new Date();
        const displayName =
          String(name || "").trim() ||
          student.studentNameBangla ||
          student.studentNameEnglish ||
          `শিক্ষার্থী ${canonicalSid}`;

        let targetUserId;
        let finalEmail;

        if (existingUser) {
          targetUserId = existingUser._id;
          finalEmail = providedEmail || existingUser.email;

          if (providedEmail && providedEmail !== String(existingUser.email || "").toLowerCase()) {
            const emailConflict = await usersCollection.findOne({
              email: { $regex: new RegExp(`^${escapeRegex(providedEmail)}$`, "i") },
              _id: { $ne: existingUser._id },
            });
            if (emailConflict) {
              return res.status(400).json({
                success: false,
                message: "এই ইমেইলটি ইতোমধ্যে অন্য একটি অ্যাকাউন্টে ব্যবহৃত হচ্ছে।",
              });
            }
          }

          const prevLinked = Array.isArray(existingUser.linkedStudentIds)
            ? existingUser.linkedStudentIds
            : [];
          const nextLinked = prevLinked.includes(canonicalSid)
            ? prevLinked
            : [canonicalSid, ...prevLinked];

          await usersCollection.updateOne(
            { _id: existingUser._id },
            {
              $set: {
                name: displayName,
                email: finalEmail,
                role: allowedRole,
                studentId: canonicalSid,
                studentMongoId: String(student._id),
                linkedStudentIds: nextLinked,
                updatedAt: now,
              },
            },
          );
        } else {
          finalEmail =
            providedEmail ||
            `student.${canonicalSid}@${institutionConfig.contacts.portalEmailDomain}`;

          const emailConflict = await usersCollection.findOne({
            email: { $regex: new RegExp(`^${escapeRegex(finalEmail)}$`, "i") },
          });
          if (emailConflict) {
            return res.status(400).json({
              success: false,
              message: "এই ইমেইলটি ইতোমধ্যে অন্য একটি অ্যাকাউন্টে ব্যবহৃত হচ্ছে।",
            });
          }

          const insertRes = await usersCollection.insertOne({
            name: displayName,
            email: finalEmail,
            emailVerified: true,
            image: student.studentImage || "",
            role: allowedRole,
            permissions: [],
            status: "active",
            isBanned: false,
            studentId: canonicalSid,
            studentMongoId: String(student._id),
            linkedStudentIds: [canonicalSid],
            createdAt: now,
            updatedAt: now,
          });
          targetUserId = insertRes.insertedId;
        }

        // পাসওয়ার্ড প্রদান করা হলে (বা নতুন অ্যাকাউন্ট হলে ডিফল্ট studentId) Better Auth `account` কালেকশনে scrypt হ্যাশ সংরক্ষণ
        if (effectivePassword) {
          const passwordToHash = isDefaultIdPassword
            ? canonicalSid
            : effectivePassword;
          const hashedPassword = await hashUserPassword(passwordToHash);
          const accUpdate = await accountsCollection.updateOne(
            {
              $or: [
                { userId: targetUserId, providerId: "credential" },
                { userId: String(targetUserId), providerId: "credential" },
              ],
            },
            {
              $set: {
                password: hashedPassword,
                updatedAt: now,
              },
            },
          );

          if (accUpdate.matchedCount === 0) {
            await accountsCollection.insertOne({
              userId: targetUserId,
              accountId: String(targetUserId),
              providerId: "credential",
              password: hashedPassword,
              createdAt: now,
              updatedAt: now,
            });
          }

          await usersCollection.updateOne(
            { _id: targetUserId },
            {
              $set: {
                mustChangePassword: Boolean(isDefaultIdPassword),
                updatedAt: now,
              },
            },
          );
        }

        res.status(existingUser ? 200 : 201).json({
          success: true,
          message: existingUser
            ? "শিক্ষার্থীর পোর্টাল লগইন অ্যাকাউন্ট সফলভাবে আপডেট করা হয়েছে।"
            : "শিক্ষার্থীর পোর্টাল লগইন অ্যাকাউন্ট সফলভাবে তৈরি করা হয়েছে।",
          account: {
            id: String(targetUserId),
            studentId: canonicalSid,
            email: finalEmail,
            role: allowedRole,
            name: displayName,
          },
        });
      } catch (error) {
        console.error("POST student portal account error:", error);
        res.status(500).json({
          success: false,
          message: "পোর্টাল অ্যাকাউন্ট সংরক্ষণ করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  /**
   * শিক্ষার্থীর পোর্টাল পাসওয়ার্ড এক ক্লিকে ডিফল্ট শিক্ষার্থী আইডিতে রিসেট API (Admin / Super Admin Only)
   * Endpoint: POST /api/admin/students/:studentId/reset-password
   */
  router.post(
    "/api/admin/students/:studentId/reset-password",
    adminOnly,
    async (req, res) => {
      try {
        const cleanSid = bnToEnDigits(String(req.params.studentId || "").trim());
        if (!cleanSid) {
          return res.status(400).json({
            success: false,
            message: "শিক্ষার্থী আইডি আবশ্যক।",
          });
        }

        const studentQuery = buildStudentIdQuery(cleanSid);
        const student = studentQuery
          ? await studentsCollection.findOne({
              $and: [{ status: { $ne: "Deleted" } }, studentQuery],
            })
          : null;

        if (!student) {
          return res.status(404).json({
            success: false,
            message: "শিক্ষার্থী পাওয়া যায়নি।",
          });
        }

        const provisioned = await ensureStudentPortalAccount({
          student,
          collections,
          helpers,
          role: "student",
          forceResetPasswordToDefault: true,
        });

        if (!provisioned?.user) {
          return res.status(500).json({
            success: false,
            message: "পোর্টাল অ্যাকাউন্ট রিসেট করা সম্ভব হয়নি।",
          });
        }

        return res.json({
          success: true,
          message: `শিক্ষার্থী (${provisioned.defaultPassword}) এর পাসওয়ার্ড সফলভাবে ডিফল্ট শিক্ষার্থী আইডি (${provisioned.defaultPassword})-এ রিসেট করা হয়েছে।`,
          studentId: provisioned.defaultPassword,
          defaultPassword: provisioned.defaultPassword,
          account: {
            id: String(provisioned.user._id),
            name: provisioned.user.name,
            email: provisioned.user.email,
            role: provisioned.user.role,
            studentId: provisioned.defaultPassword,
            mustChangePassword: true,
          },
        });
      } catch (error) {
        console.error("POST student reset password error:", error);
        return res.status(500).json({
          success: false,
          message: "পাসওয়ার্ড রিসেট করতে সমস্যা হয়েছে।",
          error: error.message,
        });
      }
    },
  );

  return router;
}

module.exports = studentRoutes;
