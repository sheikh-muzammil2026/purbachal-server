const express = require("express");
const multer = require("multer");
const { requireAuth } = require("../middleware/authMiddleware");
const { uploadImageWithFallback } = require("../utils/uploadImageWithFallback");

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

const ALLOWED_AUTHENTICATED_FOLDERS = new Set([
  "uploads",
  "profiles",
  "admissions",
  "gallery",
  "teachers",
  "staff",
  "students",
  "notices",
]);

const AUTH_MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const ADMISSION_MAX_FILE_SIZE = 2 * 1024 * 1024; // 2 MB

const ADMISSION_RATE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const ADMISSION_RATE_MAX_REQUESTS = 25; // Enough for all admission form uploads + retries

/**
 * Validates file magic bytes so spoofed non-image files cannot bypass MIME checks.
 */
function hasValidImageSignature(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return true;
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return true;
  }
  // GIF: GIF87a or GIF89a
  if (
    buffer[0] === 0x47 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x38 &&
    (buffer[4] === 0x37 || buffer[4] === 0x39) &&
    buffer[5] === 0x61
  ) {
    return true;
  }
  // WebP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return true;
  }

  return false;
}

function createImageMulter(maxFileSizeBytes) {
  return multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: maxFileSizeBytes,
      files: 1,
    },
    fileFilter: (req, file, cb) => {
      const mime = String(file?.mimetype || "").toLowerCase();
      if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
        const err = new Error(
          "শুধুমাত্র JPG, PNG, WebP বা GIF ইমেজ ফাইল আপলোড করা যাবে।",
        );
        err.code = "INVALID_IMAGE_TYPE";
        err.status = 400;
        return cb(err);
      }
      return cb(null, true);
    },
  });
}

function runMulterSingle(uploader, fieldName, maxSizeLabel) {
  const middleware = uploader.single(fieldName);
  return (req, res, next) => {
    middleware(req, res, (err) => {
      if (!err) return next();

      if (err instanceof multer.MulterError) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({
            success: false,
            message: `ফাইলের সাইজ সর্বোচ্চ ${maxSizeLabel}-এর কম হতে হবে।`,
            error: err.message,
          });
        }
        return res.status(400).json({
          success: false,
          message: "ফাইল আপলোড অনুরোধটি সঠিক নয়।",
          error: err.message,
        });
      }

      return res.status(err.status || 400).json({
        success: false,
        message: err.message || "অবৈধ ইমেজ ফাইল।",
      });
    });
  };
}

/**
 * Lightweight in-memory IP rate limiter for the public admission upload endpoint.
 */
function createRateLimiter({
  windowMs = ADMISSION_RATE_WINDOW_MS,
  maxRequests = ADMISSION_RATE_MAX_REQUESTS,
} = {}) {
  const hits = new Map();

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.min(windowMs, 5 * 60 * 1000));

  if (typeof cleanupTimer.unref === "function") {
    cleanupTimer.unref();
  }

  return function admissionUploadRateLimiter(req, res, next) {
    const forwarded = String(req.headers["x-forwarded-for"] || "")
      .split(",")[0]
      .trim();
    const clientIp =
      forwarded || req.ip || req.socket?.remoteAddress || "unknown";

    const now = Date.now();
    const existing = hits.get(clientIp);

    if (!existing || now >= existing.resetAt) {
      hits.set(clientIp, { count: 1, resetAt: now + windowMs });
      res.setHeader("X-RateLimit-Limit", String(maxRequests));
      res.setHeader("X-RateLimit-Remaining", String(maxRequests - 1));
      return next();
    }

    existing.count += 1;
    const remaining = Math.max(0, maxRequests - existing.count);
    res.setHeader("X-RateLimit-Limit", String(maxRequests));
    res.setHeader("X-RateLimit-Remaining", String(remaining));

    if (existing.count > maxRequests) {
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((existing.resetAt - now) / 1000),
      );
      res.setHeader("Retry-After", String(retryAfterSeconds));
      return res.status(429).json({
        success: false,
        message:
          "অতিরিক্ত ছবি আপলোডের অনুরোধ পাঠানো হয়েছে। অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন।",
        retryAfterSeconds,
      });
    }

    return next();
  };
}

async function handleImageUpload(req, res, folder) {
  if (!req.file || !req.file.buffer) {
    return res.status(400).json({
      success: false,
      message: "কোনো ইমেজ ফাইল পাওয়া যায়নি। অনুগ্রহ করে 'image' ফিল্ডে ফাইল পাঠান।",
    });
  }

  if (!hasValidImageSignature(req.file.buffer)) {
    return res.status(400).json({
      success: false,
      message:
        "ফাইলটি বৈধ ইমেজ ফরম্যাট নয়। শুধুমাত্র JPG, PNG, WebP বা GIF ছবি আপলোড করুন।",
    });
  }

  try {
    const result = await uploadImageWithFallback({
      buffer: req.file.buffer,
      originalname: req.file.originalname,
      mimetype: req.file.mimetype,
      folder,
    });

    return res.status(200).json({
      success: true,
      url: result.url,
      provider: result.provider,
    });
  } catch (err) {
    const statusCode =
      err.code === "ALL_UPLOAD_PROVIDERS_FAILED"
        ? 502
        : err.status && err.status >= 400 && err.status < 600
          ? err.status
          : 503;

    return res.status(statusCode).json({
      success: false,
      message:
        "ছবি আপলোড করতে সার্ভারে সমস্যা হয়েছে। অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন।",
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
    });
  }
}

module.exports = function createUploadRoutes(collections, authHelpers) {
  const router = express.Router();
  const { getAuthUser } = authHelpers;

  const authenticatedMulter = createImageMulter(AUTH_MAX_FILE_SIZE);
  const admissionMulter = createImageMulter(ADMISSION_MAX_FILE_SIZE);
  const admissionRateLimiter = createRateLimiter();

  /**
   * 1. Authenticated upload endpoint for dashboard/admin/teacher/staff/student users.
   *    Accepts multipart/form-data with field `image` and optional `folder`.
   */
  router.post(
    "/api/upload",
    requireAuth(getAuthUser),
    runMulterSingle(authenticatedMulter, "image", "১০ MB"),
    async (req, res) => {
      const requestedFolder = String(
        req.body?.folder || req.query?.folder || "uploads",
      )
        .trim()
        .toLowerCase();
      const safeFolder = ALLOWED_AUTHENTICATED_FOLDERS.has(requestedFolder)
        ? requestedFolder
        : "uploads";

      return handleImageUpload(req, res, safeFolder);
    },
  );

  /**
   * 2. Public upload endpoint strictly for AdmissionFormPage1/2/3.
   *    Locked to `admissions` folder, 2MB max size, strict image MIME + magic-byte check,
   *    and per-IP rate limiting.
   */
  router.post(
    "/api/upload/admission",
    admissionRateLimiter,
    runMulterSingle(admissionMulter, "image", "২ MB"),
    async (req, res) => {
      return handleImageUpload(req, res, "admissions");
    },
  );

  return router;
};
