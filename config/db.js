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
    financeAdvancesCollection: database.collection("finance_advances"),
    financeCategoriesCollection: database.collection("finance_categories"),
    financeDueVouchersCollection: database.collection("finance_due_vouchers"),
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
    noticesCollection: database.collection("notices"),
    classTeacherAssignmentsCollection: database.collection(
      "class_teacher_assignments",
    ),
    auditLogsCollection: database.collection("audit_logs"),
    certificatesCollection: database.collection("certificates"),
    leaveApplicationsCollection: database.collection("leave_applications"),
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

  // শিক্ষক ছুটির আবেদন (leave_applications) ইউনিক ও সার্চ ইনডেক্স
  collections.leaveApplicationsCollection
    .createIndex(
      { application_no: 1 },
      { unique: true, sparse: true, name: "unique_leave_application_no" },
    )
    .catch((idxErr) => {
      console.warn(
        "Leave application_no unique index warning:",
        idxErr?.message || idxErr,
      );
    });
  collections.leaveApplicationsCollection
    .createIndex(
      { teacherEmail: 1, year: 1, status: 1 },
      { name: "idx_leave_apps_teacher_year_status" },
    )
    .catch(() => {});
  collections.leaveApplicationsCollection
    .createIndex(
      { status: 1, createdAt: -1 },
      { name: "idx_leave_apps_status_created" },
    )
    .catch(() => {});

  // অগ্রিম ভাউচার ইউনিক ইনডেক্স (ADB-ddmmyy001)
  collections.financeAdvancesCollection
    .createIndex(
      { advanceNo: 1 },
      { unique: true, name: "unique_advance_no" },
    )
    .catch((idxErr) => {
      console.warn(
        "Finance advance unique index warning:",
        idxErr?.message || idxErr,
      );
    });

  // বকেয়া ভাউচার ইনডেক্স (DUE-YYMMDD-StudentId)
  collections.financeDueVouchersCollection
    .createIndex(
      { voucherNo: 1 },
      { unique: true, name: "unique_due_voucher_no" },
    )
    .catch((idxErr) => {
      console.warn(
        "Finance due voucher unique index warning:",
        idxErr?.message || idxErr,
      );
    });
  collections.financeDueVouchersCollection
    .createIndex(
      { studentId: 1, status: 1, createdAt: -1 },
      { name: "idx_due_vouchers_student_status" },
    )
    .catch(() => {});

  // স্টুডেন্ট আইডি দিয়ে লগইন ও পোর্টাল ইউজার লিংকিং ইনডেক্স
  collections.usersCollection
    .createIndex(
      { studentId: 1 },
      { sparse: true, name: "idx_users_student_id" },
    )
    .catch(() => {});

  // শ্রেণি শিক্ষক অ্যাসাইনমেন্ট ও টার্গেটেড নোটিশ ইনডেক্স
  collections.classTeacherAssignmentsCollection
    .createIndex(
      { teacherEmail: 1, isActive: 1 },
      { name: "idx_class_teachers_email_active" },
    )
    .catch(() => {});
  collections.classTeacherAssignmentsCollection
    .createIndex(
      { className: 1, division: 1, isActive: 1 },
      { name: "idx_class_teachers_class_div" },
    )
    .catch(() => {});
  collections.noticesCollection
    .createIndex(
      { audienceType: 1, isActive: 1, createdAt: -1 },
      { name: "idx_notices_audience_active" },
    )
    .catch(() => {});
  collections.noticesCollection
    .createIndex(
      { targetClass: 1, isActive: 1 },
      { sparse: true, name: "idx_notices_target_class" },
    )
    .catch(() => {});
  collections.noticesCollection
    .createIndex(
      { targetStudentId: 1, isActive: 1 },
      { sparse: true, name: "idx_notices_target_student" },
    )
    .catch(() => {});

  // সুপার অ্যাডমিন গ্লোবাল CRUD অডিট লগ ইনডেক্স
  collections.auditLogsCollection
    .createIndex({ timestamp: -1 }, { name: "idx_audit_logs_timestamp" })
    .catch(() => {});
  collections.auditLogsCollection
    .createIndex(
      { "actor.role": 1, timestamp: -1 },
      { name: "idx_audit_logs_actor_role" },
    )
    .catch(() => {});
  collections.auditLogsCollection
    .createIndex(
      { action: 1, timestamp: -1 },
      { name: "idx_audit_logs_action" },
    )
    .catch(() => {});
  collections.auditLogsCollection
    .createIndex(
      { module: 1, timestamp: -1 },
      { name: "idx_audit_logs_module" },
    )
    .catch(() => {});

  // Certificate auto-code unique index & student+session+type lookup index
  collections.certificatesCollection
    .createIndex(
      { certificateCode: 1 },
      { unique: true, sparse: true, name: "unique_certificate_code" },
    )
    .catch(() => {});
  collections.certificatesCollection
    .createIndex(
      { studentId: 1, sessionYear: 1, certType: 1 },
      { name: "idx_certificates_student_session_type" },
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
