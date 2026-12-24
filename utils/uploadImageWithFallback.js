const {
  configureCloudinary,
  isCloudinaryConfigured,
} = require("../config/cloudinary");
const institutionConfig = require("../config/institutionConfig");

const IMGBB_UPLOAD_ENDPOINT = "https://api.imgbb.com/1/upload";
const DEFAULT_IMGBB_TIMEOUT_MS = 10_000;
const DEFAULT_FOLDER =
  institutionConfig.uploads?.cloudinaryRootFolder || "uploads";

/**
 * Sanitizes a Cloudinary folder path and nests module names under `uploads/`.
 */
function normalizeUploadFolder(folder) {
  const cleaned = String(folder || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/\.\.+/g, "")
    .replace(/[^a-zA-Z0-9/_-]/g, "")
    .replace(/^\/+|\/+$/g, "");

  if (!cleaned || cleaned === DEFAULT_FOLDER) {
    return DEFAULT_FOLDER;
  }

  return cleaned.startsWith(`${DEFAULT_FOLDER}/`)
    ? cleaned
    : `${DEFAULT_FOLDER}/${cleaned}`;
}

function isValidHttpsUrl(value) {
  return typeof value === "string" && /^https:\/\/[^\s]+$/i.test(value.trim());
}

function formatErrorMessage(err) {
  if (!err) return "Unknown error";
  if (err.name === "TimeoutError" || err.name === "AbortError") {
    return `Request timed out after ${DEFAULT_IMGBB_TIMEOUT_MS}ms`;
  }
  return err.message || String(err);
}

/**
 * Primary provider: ImgBB upload with strict timeout.
 */
async function uploadToImgBB({
  buffer,
  originalname = "image.jpg",
  mimetype = "image/jpeg",
  timeoutMs = DEFAULT_IMGBB_TIMEOUT_MS,
}) {
  const apiKey = String(process.env.IMGBB_API_KEY || "").trim();
  if (!apiKey) {
    throw new Error("IMGBB_API_KEY is not configured on the server");
  }

  const formData = new FormData();
  const blob = new Blob([buffer], { type: mimetype || "image/jpeg" });
  formData.append("image", blob, originalname || "image.jpg");

  const response = await fetch(
    `${IMGBB_UPLOAD_ENDPOINT}?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      body: formData,
      signal: AbortSignal.timeout(timeoutMs),
    },
  );

  let payload = null;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`ImgBB returned invalid JSON (HTTP ${response.status})`);
  }

  if (!response.ok) {
    const apiMsg =
      payload?.error?.message ||
      payload?.status_txt ||
      `HTTP ${response.status}`;
    throw new Error(`ImgBB upload failed (${response.status}): ${apiMsg}`);
  }

  const uploadedUrl = payload?.data?.url || payload?.data?.display_url || "";
  if (payload?.success === false || !isValidHttpsUrl(uploadedUrl)) {
    const apiMsg =
      payload?.error?.message || "ImgBB response missing a valid https:// URL";
    throw new Error(apiMsg);
  }

  return {
    url: uploadedUrl.trim(),
    provider: "imgbb",
  };
}

/**
 * Fallback provider: Cloudinary upload stream (always returns secure https:// URL).
 */
async function uploadToCloudinary({ buffer, folder = DEFAULT_FOLDER }) {
  if (!isCloudinaryConfigured()) {
    throw new Error(
      "Cloudinary is not configured (missing CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, or CLOUDINARY_API_SECRET)",
    );
  }

  const cloudinary = configureCloudinary();
  const targetFolder = normalizeUploadFolder(folder);

  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        resource_type: "image",
        folder: targetFolder,
        unique_filename: true,
        overwrite: false,
      },
      (error, result) => {
        if (error) {
          return reject(
            new Error(error.message || "Cloudinary upload stream failed"),
          );
        }

        const secureUrl = result?.secure_url || "";
        if (!isValidHttpsUrl(secureUrl)) {
          return reject(
            new Error("Cloudinary response missing a valid https:// secure_url"),
          );
        }

        return resolve({
          url: secureUrl.trim(),
          provider: "cloudinary",
        });
      },
    );

    uploadStream.end(buffer);
  });
}

/**
 * Dual-provider image upload helper:
 * 1. Tries ImgBB first (with 10s timeout so maintenance/outages don't hang).
 * 2. Logs a warning and automatically retries via Cloudinary on any failure.
 * 3. Throws a structured 502 error containing both failure details if both fail.
 *
 * @returns {Promise<{ url: string, provider: "imgbb" | "cloudinary" }>}
 */
async function uploadImageWithFallback({
  buffer,
  originalname = "image.jpg",
  mimetype = "image/jpeg",
  folder = DEFAULT_FOLDER,
  timeoutMs = DEFAULT_IMGBB_TIMEOUT_MS,
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    const err = new Error("No valid image file buffer was provided");
    err.status = 400;
    throw err;
  }

  const safeFolder = normalizeUploadFolder(folder);

  try {
    return await uploadToImgBB({ buffer, originalname, mimetype, timeoutMs });
  } catch (imgbbError) {
    const imgbbReason = formatErrorMessage(imgbbError);
    console.warn(
      `[uploadImageWithFallback] Primary ImgBB upload failed (${imgbbReason}). Falling back to Cloudinary (folder: "${safeFolder}")...`,
    );

    try {
      const fallbackResult = await uploadToCloudinary({
        buffer,
        folder: safeFolder,
      });
      console.info(
        `[uploadImageWithFallback] Cloudinary fallback succeeded (folder: "${safeFolder}").`,
      );
      return fallbackResult;
    } catch (cloudinaryError) {
      const cloudinaryReason = formatErrorMessage(cloudinaryError);
      console.error(
        `[uploadImageWithFallback] Both providers failed. ImgBB: ${imgbbReason} | Cloudinary: ${cloudinaryReason}`,
      );

      const combinedError = new Error(
        "Image upload failed on both primary (ImgBB) and fallback (Cloudinary) providers.",
      );
      combinedError.status = 502;
      combinedError.code = "ALL_UPLOAD_PROVIDERS_FAILED";
      combinedError.details = {
        imgbb: imgbbReason,
        cloudinary: cloudinaryReason,
      };
      throw combinedError;
    }
  }
}

module.exports = {
  uploadImageWithFallback,
  uploadToImgBB,
  uploadToCloudinary,
  normalizeUploadFolder,
  DEFAULT_IMGBB_TIMEOUT_MS,
};
