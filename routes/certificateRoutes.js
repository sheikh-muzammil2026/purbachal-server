const express = require("express");
const institutionConfig = require("../config/institutionConfig");
const { requireRolesOrPermissions } = require("../middleware/authMiddleware");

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

function toEnglishDigits(val) {
  return String(val ?? "")
    .replace(/[০-৯]/g, (d) => BN_TO_EN[d] ?? d)
    .replace(/[٠-٩]/g, (d) => AR_TO_EN[d] ?? d);
}

/**
 * Extracts { yy, mm, isoDate } strictly from an issueDate string (YYYY-MM-DD),
 * falling back to current Asia/Dhaka date.
 */
function parseIssueYearMonth(rawDate) {
  const clean = toEnglishDigits(String(rawDate || "").trim());
  const isoMatch = clean.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const [, yyyy, mm, dd] = isoMatch;
    return {
      yy: yyyy.slice(-2),
      mm,
      isoDate: `${yyyy}-${mm}-${dd}`,
    };
  }

  // Fallback to current Dhaka time (UTC+6)
  const now = new Date();
  const dhaka = new Date(now.getTime() + 6 * 60 * 60 * 1000);
  const yyyy = String(dhaka.getUTCFullYear());
  const mm = String(dhaka.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dhaka.getUTCDate()).padStart(2, "0");
  return {
    yy: yyyy.slice(-2),
    mm,
    isoDate: `${yyyy}-${mm}-${dd}`,
  };
}

function normalizeSessionYear(rawSession) {
  const en = toEnglishDigits(String(rawSession || "").trim());
  const firstPart = en.split(/[-–/]/)[0]?.trim();
  return firstPart || "";
}

/**
 * Atomically generates the next sequential certificate code for {YY}{MM}:
 * Format: {CODE}-{YY}{MM}01{SERIAL}
 */
async function generateNextCertificateCode({
  countersCollection,
  certificatesCollection,
  yy,
  mm,
  prefix = institutionConfig.name?.short || "",
}) {
  const safePrefix = String(prefix || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  const counterId = `certificate_${yy}${mm}`;

  for (let attempt = 0; attempt < 25; attempt++) {
    const updated = await countersCollection.findOneAndUpdate(
      { _id: counterId },
      {
        $inc: { seq: 1 },
        $set: { updatedAt: new Date() },
        $setOnInsert: { createdAt: new Date() },
      },
      { upsert: true, returnDocument: "after" },
    );

    const counterDoc = updated?.value ?? updated;
    const seqNum = Number(counterDoc?.seq) || 1;
    const serial = String(seqNum).padStart(2, "0");
    const candidateCode = `${safePrefix ? `${safePrefix}-` : ""}${yy}${mm}01${serial}`;

    const exists = await certificatesCollection.findOne(
      { certificateCode: candidateCode },
      { projection: { _id: 1 } },
    );
    if (!exists) {
      return candidateCode;
    }
  }

  throw new Error("Failed to allocate a unique sequential certificate code.");
}

function createCertificateRoutes(collections, authHelpers = {}, database) {
  const router = express.Router();
  const certificatesCollection =
    collections.certificatesCollection ||
    (database ? database.collection("certificates") : null);
  const countersCollection =
    collections.countersCollection ||
    (database ? database.collection("counters") : null);
  const getAuthUser = authHelpers?.getAuthUser;

  const requireCertificateAccess = getAuthUser
    ? requireRolesOrPermissions(getAuthUser, {
        roles: ["admin", "superadmin"],
        permissions: ["manage_students", "manage_academics"],
      })
    : (req, res) =>
        res.status(401).json({
          success: false,
          message: "Unauthorized request.",
        });

  /**
   * Look up an existing issued certificate for a student + session (+ optional certType).
   * Endpoint: GET /api/certificates/lookup?studentId=...&sessionYear=...&certType=...
   */
  router.get(
    "/api/certificates/lookup",
    requireCertificateAccess,
    async (req, res) => {
      try {
        if (!certificatesCollection) {
          return res.status(503).json({
            success: false,
            message: "Certificates collection is unavailable.",
          });
        }

        const studentId = toEnglishDigits(
          String(req.query.studentId || "").trim(),
        );
        const sessionYear = normalizeSessionYear(req.query.sessionYear);
        const certType = String(req.query.certType || "").trim().toLowerCase();

        if (!studentId) {
          return res.status(400).json({
            success: false,
            message: "studentId is required.",
          });
        }

        const filter = { studentId, sessionYear };
        if (certType) {
          filter.certType = certType;
        }

        let existing = await certificatesCollection.findOne(filter, {
          sort: { issuedAt: -1 },
        });

        // Fallback: if a certificate for the same student + session already exists
        // without certType filter match, return null so distinct types remain clean;
        // if certType matches, return it.
        return res.status(200).json({
          success: true,
          issued: Boolean(existing),
          data: existing || null,
        });
      } catch (error) {
        console.error("Certificate lookup error:", error);
        return res.status(500).json({
          success: false,
          message: "Failed to check existing certificate record.",
        });
      }
    },
  );

  /**
   * Issue / Save a student certificate and atomically allocate `{CODE}-{YY}{MM}01{SERIAL}`.
   * If a certificate for the same student + session + certType already exists,
   * reuses its saved certificateCode instead of creating a duplicate.
   * Endpoint: POST /api/certificates/issue
   */
  router.post(
    "/api/certificates/issue",
    requireCertificateAccess,
    async (req, res) => {
      try {
        if (!certificatesCollection || !countersCollection) {
          return res.status(503).json({
            success: false,
            message: "Certificates database storage is unavailable.",
          });
        }

        const body = req.body || {};
        const studentId = toEnglishDigits(
          String(body.studentId || "").trim(),
        );
        const sessionYear = normalizeSessionYear(body.sessionYear);
        const certType = String(body.certType || "")
          .trim()
          .toLowerCase();

        if (!studentId) {
          return res.status(400).json({
            success: false,
            message: "Valid studentId is required to issue a certificate.",
          });
        }

        const { yy, mm, isoDate } = parseIssueYearMonth(body.issueDate);

        // 1. Reuse existing certificate if already issued for this student + session + certType
        const existing = await certificatesCollection.findOne({
          studentId,
          sessionYear,
          certType,
        });

        if (existing) {
          const updatedFields = {
            certificateType:
              String(body.certificateType || existing.certificateType || "").trim(),
            certificateTypeAr:
              String(body.certificateTypeAr || existing.certificateTypeAr || "").trim(),
            refNumber:
              String(body.refNumber || existing.refNumber || "").trim(),
            studentName:
              String(body.studentName || existing.studentName || "").trim(),
            className:
              String(body.className || existing.className || "").trim(),
            divisionName:
              String(body.divisionName || existing.divisionName || "").trim(),
            course:
              String(body.courseEn || body.course || existing.course || "").trim(),
            courseEn:
              String(body.courseEn || existing.courseEn || "").trim(),
            courseAr:
              String(body.courseAr || existing.courseAr || "").trim(),
            grade: String(body.grade ?? existing.grade ?? "").trim(),
            score: String(body.score ?? existing.score ?? "").trim(),
            customRemarksEn: String(
              body.customRemarksEn ?? existing.customRemarksEn ?? "",
            ).trim(),
            customRemarksAr: String(
              body.customRemarksAr ?? existing.customRemarksAr ?? "",
            ).trim(),
            issueDate: isoDate || existing.issueDate,
            updatedAt: new Date(),
          };

          await certificatesCollection.updateOne(
            { _id: existing._id },
            { $set: updatedFields },
          );

          return res.status(200).json({
            success: true,
            alreadyIssued: true,
            message: `Certificate already issued: ${existing.certificateCode}`,
            data: {
              ...existing,
              ...updatedFields,
              certificateCode: existing.certificateCode,
            },
          });
        }

        // 2. Atomically allocate next monthly sequential code: {CODE}-{YY}{MM}01{SERIAL}
        const certificateCode = await generateNextCertificateCode({
          countersCollection,
          certificatesCollection,
          yy,
          mm,
          prefix: institutionConfig.name?.short || "",
        });

        const now = new Date();
        const newDoc = {
          certificateCode,
          refNumber: String(body.refNumber || "").trim(),
          certType,
          certificateType: String(body.certificateType || "").trim(),
          certificateTypeAr: String(body.certificateTypeAr || "").trim(),
          studentId,
          studentMongoId: body.studentMongoId
            ? String(body.studentMongoId)
            : "",
          studentName: String(body.studentName || "").trim(),
          className: String(body.className || "").trim(),
          divisionName: String(body.divisionName || "").trim(),
          course: String(body.courseEn || body.course || "").trim(),
          courseEn: String(body.courseEn || "").trim(),
          courseAr: String(body.courseAr || "").trim(),
          sessionYear,
          grade: String(body.grade || "").trim(),
          score: String(body.score || "").trim(),
          customRemarksEn: String(body.customRemarksEn || "").trim(),
          customRemarksAr: String(body.customRemarksAr || "").trim(),
          issueDate: isoDate,
          status: "Valid",
          issuedBy: req.authUser?.email || "",
          issuedAt: now,
          createdAt: now,
          updatedAt: now,
        };

        const insertResult = await certificatesCollection.insertOne(newDoc);

        return res.status(201).json({
          success: true,
          alreadyIssued: false,
          message: `Issued: ${certificateCode}`,
          data: {
            _id: insertResult.insertedId,
            ...newDoc,
          },
        });
      } catch (error) {
        console.error("Issue certificate error:", error);
        return res.status(500).json({
          success: false,
          message: "Failed to issue certificate. Please try again.",
          error: error.message,
        });
      }
    },
  );

  return router;
}

module.exports = createCertificateRoutes;
module.exports.parseIssueYearMonth = parseIssueYearMonth;
module.exports.generateNextCertificateCode = generateNextCertificateCode;
