const express = require("express");
const {
  DEFAULT_SYLLABUS,
  CLASS_FOUR_EXCLUDED_BGS_NAMES,
  isExcludedSubjectForClass,
} = require("../utils/subjectConfig");

function syllabusRoutes(collectionsOrApp, helpers, database) {
  let app = null;
  let collections = collectionsOrApp;
  let authHelpers = helpers;

  if (
    collectionsOrApp &&
    typeof collectionsOrApp.use === "function" &&
    helpers &&
    helpers.syllabusCollection
  ) {
    app = collectionsOrApp;
    collections = helpers;
    authHelpers = database;
  }

  const router = express.Router();
  const { syllabusCollection } = collections;
  const { getAuthUser, isAdminUser } = authHelpers;

  // সিলেবাস কালেকশন অটো-সিড ফাংশন
  const ensureSyllabusData = async () => {
    try {
      const count = await syllabusCollection.countDocuments();
      if (count === 0) {
        await syllabusCollection.insertMany(DEFAULT_SYLLABUS);
        console.log("Initial syllabus collection seeded successfully.");
      } else {
        for (const item of DEFAULT_SYLLABUS) {
          await syllabusCollection.updateOne(
            { class: item.class },
            { $setOnInsert: item },
            { upsert: true },
          );
        }
      }
      // চতুর্থ শ্রেণির সিলেবাস থেকে "বাংলাদেশ ও বিশ্বপরিচয়" / "বাউবি" স্বয়ংক্রিয়ভাবে অপসারণ
      await syllabusCollection.updateMany(
        { class: "চতুর্থ" },
        { $pull: { subjects: { $in: CLASS_FOUR_EXCLUDED_BGS_NAMES } } },
      );
    } catch (err) {
      console.error("Error ensuring syllabus data:", err);
    }
  };

  ensureSyllabusData();

  /**
   * শ্রেণি ও বিষয় সম্পর্কিত সিলেবাস পাওয়ার API
   * Endpoint: GET /api/syllabus
   * Query Params: ?class=... (ঐচ্ছিক)
   */
  router.get("/api/syllabus", async (req, res) => {
    try {
      await ensureSyllabusData();
      const { class: className } = req.query;

      if (className) {
        const item = await syllabusCollection.findOne({ class: className });
        if (item) {
          const cleanSubjects = (item.subjects || []).filter(
            (sub) => !isExcludedSubjectForClass(sub, item.class || className),
          );
          return res.status(200).json({
            success: true,
            data: { ...item, subjects: cleanSubjects },
            subjects: cleanSubjects,
          });
        }
        return res.status(404).json({
          success: false,
          message: `শ্রেণি "${className}"-এর জন্য কোনো সিলেবাস পাওয়া যায়নি।`,
          subjects: [],
        });
      }

      const allSyllabus = await syllabusCollection
        .find({})
        .sort({ order: 1 })
        .toArray();

      // সহজ ব্যবহারের জন্য classSubjects অবজেক্ট তৈরি
      const classSubjects = {};
      const categories = {};
      const sanitizedSyllabus = allSyllabus.map((item) => {
        const cleanSubjects = (item.subjects || []).filter(
          (sub) => !isExcludedSubjectForClass(sub, item.class),
        );
        classSubjects[item.class] = cleanSubjects;
        const dept = item.department || "অন্যান্য";
        if (!categories[dept]) categories[dept] = [];
        categories[dept].push(item.class);
        return { ...item, subjects: cleanSubjects };
      });

      res.status(200).json({
        success: true,
        data: sanitizedSyllabus,
        classSubjects: classSubjects,
        categories: categories,
      });
    } catch (error) {
      console.error("Get syllabus error:", error);
      res.status(500).json({
        success: false,
        message: "সিলেবাস লোড করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * নির্দিষ্ট শ্রেণির সিলেবাস ও বিষয় আপডেট করার API
   * Endpoint: POST /api/syllabus
   */
  router.post("/api/syllabus", async (req, res) => {
    try {
      const { class: className, department, subjects, order } = req.body;
      if (!className || !Array.isArray(subjects)) {
        return res.status(400).json({
          success: false,
          message: "Class এবং Subjects অ্যারে আবশ্যক।",
        });
      }

      const authUser = await getAuthUser(req);
      if (!isAdminUser(authUser)) {
        return res.status(403).json({
          success: false,
          message: "শুধুমাত্র অ্যাডমিন সিলেবাস পরিবর্তন করতে পারেন।",
        });
      }

      const sanitizedSubjects = subjects.filter(
        (sub) => !isExcludedSubjectForClass(sub, className),
      );

      const updateDoc = {
        $set: {
          class: className,
          department: department || "অন্যান্য",
          subjects: sanitizedSubjects,
          order: order !== undefined ? Number(order) : 99,
          updatedAt: new Date(),
        },
      };

      const result = await syllabusCollection.updateOne(
        { class: className },
        updateDoc,
        { upsert: true },
      );

      res.status(200).json({
        success: true,
        message: "সিলেবাস সফলভাবে সংরক্ষিত হয়েছে।",
        result: result,
      });
    } catch (error) {
      console.error("Save syllabus error:", error);
      res.status(500).json({
        success: false,
        message: "সিলেবাস সংরক্ষণে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  if (app) {
    app.use(router);
  }

  return router;
}

module.exports = syllabusRoutes;
