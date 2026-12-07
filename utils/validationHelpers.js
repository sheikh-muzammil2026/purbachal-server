const { ObjectId } = require("mongodb");

function cleanString(value, fallback = "") {
  if (value === null || value === undefined) return fallback;
  return String(value).replace(/[\u0000-\u001F\u007F]/g, "").trim();
}

function sanitizeEmail(value) {
  const s = cleanString(value).toLowerCase();
  if (!s) return "";
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : "";
}

function sanitizePhone(value) {
  return cleanString(value).replace(/[^\d+\-\s০-৯]/g, "");
}

function parsePositiveAmount(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function isValidObjectId(id) {
  return Boolean(id && ObjectId.isValid(String(id)));
}

function validateRequiredFields(payload, fields = []) {
  const missing = [];
  for (const field of fields) {
    const val = payload?.[field];
    if (
      val === undefined ||
      val === null ||
      (typeof val === "string" && val.trim() === "") ||
      (Array.isArray(val) && val.length === 0)
    ) {
      missing.push(field);
    }
  }
  return {
    valid: missing.length === 0,
    missing,
  };
}

function stripDangerousFields(payload = {}, extraBlocked = []) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return {};
  }
  const blocked = new Set([
    "_id",
    "__proto__",
    "constructor",
    "prototype",
    ...extraBlocked,
  ]);
  const sanitized = {};
  for (const [key, val] of Object.entries(payload)) {
    if (!blocked.has(key) && !key.startsWith("$")) {
      sanitized[key] = val;
    }
  }
  return sanitized;
}

module.exports = {
  cleanString,
  sanitizeEmail,
  sanitizePhone,
  parsePositiveAmount,
  isValidObjectId,
  validateRequiredFields,
  stripDangerousFields,
};
