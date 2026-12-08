require("dotenv").config();
const { MongoClient, ServerApiVersion } = require("mongodb");
const dns = require("node:dns");
const institutionConfig = require("./institutionConfig");

try {
  dns.setDefaultResultOrder("ipv4first");
} catch (_) {}

const uri = process.env.MONGODB_URI;

// MongoDB Client Setup
const client = new MongoClient(uri, {
  serverApi: {
    version: ServerApiVersion.v1,
    strict: false,
    deprecationErrors: true,
  },
});

let database = null;
let collections = {};

async function connectDB() {
  // ডাটাবেজ কানেকশন (স্বয়ংক্রিয় রিট্রাই সহ)
  let connected = false;
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await client.connect();
      connected = true;
      console.log("MongoDB-র সাথে সফলভাবে কানেক্টেড হয়েছে! 🚀");
      break;
    } catch (connErr) {
      console.warn(
        `MongoDB কানেকশন প্রচেষ্টা ${attempt} ব্যর্থ: ${connErr.message}. ৩ সেকেন্ড পর পুনরায় চেষ্টা করা হচ্ছে...`,
      );
      if (attempt === 5) throw connErr;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  database = client.db(institutionConfig.dbName);

  // কালেকশনসমূহ
  collections = {
    admissionCollection: database.collection("admissions"),
    countersCollection: database.collection("counters"),
    studentsCollection: database.collection("students"),
    deletedIdsCollection: database.collection("deleted_student_ids"),
    galleryCollection: database.collection("gallery"),
    settingsCollection: database.collection("settings"),
    fundsCollection: database.collection("finance_funds"),
    feeStructuresCollection: database.collection("fee_structures"),
    receiptsCollection: database.collection("finance_receipts"),
    marksCollection: database.collection("marks"),
    examsCollection: database.collection("exams"),
    feesCollection: database.collection("fees"),
    routinesCollection: database.collection("routine"),
    seatPlansCollection: database.collection("seat_plan"),
    financeIncomesCollection: database.collection("finance_incomes"),
    financeExpensesCollection: database.collection("finance_expenses"),
    financeCategoriesCollection: database.collection("finance_categories"),
    teachersCollection: database.collection("teachers"),
    usersCollection: database.collection("user"),
    accountsCollection: database.collection("account"),
    verificationTokensCollection: database.collection(
      "verification_tokens",
    ),
    syllabusCollection: database.collection("syllabus"),
    studentAttendanceCollection: database.collection(
      "students_attendance",
    ),
    staffCollection: database.collection("staff"),
    staffAttendanceCollection: database.collection("staffattendance"),
    teacherAttendanceCollection: database.collection("teacherattendance"),
    offDaysCollection: database.collection("attendance_off_days"),
    teacherLeavesCollection: database.collection("teacher_leaves"),
    parentFeedbacksCollection: database.collection("parent_feedbacks"),
  };

  // ডুপ্লিকেট মার্কস রোধে ইউনিক কম্পাউন্ড ইনডেক্স নিশ্চিত করা
  collections.marksCollection
    .createIndex(
      { studentId: 1, year: 1, subject: 1 },
      { unique: true, name: "unique_student_year_subject" },
    )
    .catch((idxErr) => {
      console.warn(
        "Marks unique index warning:",
        idxErr?.message || idxErr,
      );
    });

  // শিক্ষক হাজিরা, ছুটি ও বাৎসরিক বন্ধের দিনের ইনডেক্স
  collections.offDaysCollection
    .createIndex({ dates: 1 }, { name: "idx_off_days_dates" })
    .catch(() => {});
  collections.offDaysCollection
    .createIndex({ year: 1, startDate: 1 }, { name: "idx_off_days_year_start" })
    .catch(() => {});
  collections.teacherLeavesCollection
    .createIndex(
      { teacherEmail: 1, dates: 1 },
      { name: "idx_teacher_leaves_email_dates" },
    )
    .catch(() => {});
  collections.teacherAttendanceCollection
    .createIndex(
      { teacherEmail: 1, date: 1 },
      { name: "idx_teacher_attendance_email_date" },
    )
    .catch(() => {});

  // ড্যাশবোর্ড ও প্রোফাইল কুয়েরি দ্রুততর করতে অতিরিক্ত পারফরম্যান্স ইনডেক্স
  collections.usersCollection
    .createIndex({ email: 1 }, { name: "idx_users_email" })
    .catch(() => {});
  collections.usersCollection
    .createIndex({ role: 1 }, { name: "idx_users_role" })
    .catch(() => {});
  collections.teachersCollection
    .createIndex({ email: 1 }, { name: "idx_teachers_email" })
    .catch(() => {});
  collections.staffCollection
    .createIndex({ email: 1 }, { name: "idx_staff_email" })
    .catch(() => {});
  collections.studentsCollection
    .createIndex(
      { status: 1, activity: 1 },
      { name: "idx_students_status_activity" },
    )
    .catch(() => {});
  collections.studentsCollection
    .createIndex(
      { sessionYear: 1, status: 1, activity: 1 },
      { name: "idx_students_session_status_activity" },
    )
    .catch(() => {});
  collections.admissionCollection
    .createIndex(
      { status: 1, createdAt: -1 },
      { name: "idx_admissions_status_created" },
    )
    .catch(() => {});
  collections.financeIncomesCollection
    .createIndex({ date: -1 }, { name: "idx_finance_incomes_date" })
    .catch(() => {});
  collections.financeIncomesCollection
    .createIndex(
      { status: 1, date: -1 },
      { name: "idx_finance_incomes_status_date" },
    )
    .catch(() => {});
  collections.financeExpensesCollection
    .createIndex({ date: -1 }, { name: "idx_finance_expenses_date" })
    .catch(() => {});
  collections.financeExpensesCollection
    .createIndex(
      { status: 1, date: -1 },
      { name: "idx_finance_expenses_status_date" },
    )
    .catch(() => {});

  return { client, database, collections };
}

const getDatabase = () => database;
const getCollections = () => collections;

module.exports = {
  client,
  connectDB,
  getDatabase,
  getCollections,
};
