const { ObjectId } = require("mongodb");
const institutionConfig = require("./config/institutionConfig");

function parentRoutes(app, db) {
  const studentsCol = db.collection("students");
  const attendanceCol = db.collection("students_attendance");
  const feesCol = db.collection("fees");
  const admissionsCol = db.collection("admissions");
  const financeIncomesCol = db.collection("finance_incomes");
  const routinesCol = db.collection("routine");
  const noticesCol = db.collection("notices");
  const feedbacksCol = db.collection("teacher_feedbacks");

  // Note: /api/parent/children, /api/parent/overview, /api/parent/attendance,
  // /api/parent/payments, /api/parent/routines, /api/parent/child-profile, and
  // /api/parent/notices are now handled by routes/portalRoutes.js with strict
  // session scoping and 100% live data.

  // 10. POST /api/teacher/feedback - Submit new teacher remark for student
  app.post("/api/teacher/feedback", async (req, res) => {
    try {
      const {
        studentId,
        teacherName,
        designation,
        subject,
        rating,
        remark,
        advice,
        category,
      } = req.body;

      if (!studentId || !remark) {
        return res.status(400).json({
          success: false,
          message: "studentId এবং মন্তব্য প্রদান করা আবশ্যক।",
        });
      }

      const student = await studentsCol.findOne({
        $or: [{ studentId: String(studentId) }, { studentId: parseInt(studentId) || "" }],
      });

      const todayDate = new Date().toISOString().split("T")[0];

      const newFeedback = {
        studentId: String(studentId),
        studentName: student?.studentNameBangla || "শিক্ষার্থী",
        teacherName: teacherName || "দায়িত্বপ্রাপ্ত শিক্ষক",
        designation: designation || "সহকারী শিক্ষক",
        subject: subject || "দ্বীনিয়্যাত ও সাধারণ পাঠ",
        date: todayDate,
        rating: rating || "উত্তম (ممتاز)",
        ratingLevel: rating?.includes("ممتاز") ? "excellent" : "good",
        remark: remark.trim(),
        advice: advice ? advice.trim() : "পড়াশোনায় নিয়মিত তদারকি বজায় রাখুন।",
        category: category || "general",
        isAcknowledged: false,
        createdAt: new Date(),
      };

      const result = await feedbacksCol.insertOne(newFeedback);

      res.status(201).json({
        success: true,
        message: "শিক্ষক মন্তব্য সফলভাবে সংরক্ষিত হয়েছে!",
        feedback: { ...newFeedback, _id: result.insertedId },
      });
    } catch (err) {
      console.error("POST /api/teacher/feedback error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });

  // 11. PATCH /api/parent/notices/feedback/:id/read - Mark teacher remark as acknowledged
  app.patch("/api/parent/notices/feedback/:id/read", async (req, res) => {
    try {
      const { id } = req.params;
      let filter = {};
      if (ObjectId.isValid(id)) {
        filter = { _id: new ObjectId(id) };
      } else {
        filter = { _id: id };
      }

      await feedbacksCol.updateOne(filter, {
        $set: {
          isAcknowledged: true,
          acknowledgedAt: new Date(),
        },
      });

      res.json({
        success: true,
        message: "মন্তব্য অবগত হয়েছেন হিসেবে চিহ্নিত করা হয়েছে।",
      });
    } catch (err) {
      console.error("PATCH feedback read error:", err);
      res.status(500).json({ success: false, message: err.message });
    }
  });
}

module.exports = parentRoutes;
