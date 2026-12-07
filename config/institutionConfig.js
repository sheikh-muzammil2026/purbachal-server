/**
 * ==============================================================================
 * CENTRALIZED BACKEND INSTITUTION CONFIGURATION (White-Label Template)
 * ==============================================================================
 * Configure per-madrasah backend settings via environment variables or by editing
 * the defaults below. Eliminates hardcoded institution strings across aim-server.
 * ==============================================================================
 */

const parseCsv = (raw, fallback = []) => {
  if (!raw || typeof raw !== "string") return fallback;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
};

const institutionConfig = {
  dbName: process.env.MONGODB_DB_NAME || "aimpurbachal",

  name: {
    bn:
      process.env.INSTITUTION_NAME_BN ||
      "আস সালাম আইডিয়াল মাদরাসা (এইম) পূর্বাচল",
    en:
      process.env.INSTITUTION_NAME_EN ||
      "As-Salam Ideal Madrasah (AIM) Purbachal",
    ar:
      process.env.INSTITUTION_NAME_AR ||
      "مدرسة السلام المثالية (إيم) بورباتشال",
    short: process.env.INSTITUTION_SHORT || "AIM Purbachal",
    shortBn: process.env.INSTITUTION_SHORT_BN || "এইম পূর্বাচল",
    fullBn:
      process.env.INSTITUTION_FULL_BN ||
      "আস সালাম আইডিয়াল মাদরাসা (এইম) পূর্বাচল",
    fullEn:
      process.env.INSTITUTION_FULL_EN ||
      "As-Salam Ideal Madrasah (AIM) Purbachal",
  },

  address: {
    bn:
      process.env.INSTITUTION_ADDRESS_BN ||
      "কাজিরবাগ (পূর্বাচল সংলগ্ন), রূপগঞ্জ, নারায়ণগঞ্জ, ঢাকা, বাংলাদেশ।",
    en:
      process.env.INSTITUTION_ADDRESS_EN ||
      "Kazirbag (Adjacent to Purbachal), Rupganj, Narayanganj, Dhaka, Bangladesh.",
    shortBn:
      process.env.INSTITUTION_SHORT_ADDRESS_BN ||
      "পূর্বাচল, নারায়ণগঞ্জ, বাংলাদেশ",
    campusAddressBn:
      process.env.INSTITUTION_CAMPUS_ADDRESS_BN ||
      "কাজিরবাগ (পূর্বাচল সংলগ্ন), রূপগঞ্জ, নারায়ণগঞ্জ",
  },

  contacts: {
    phone: process.env.INSTITUTION_PHONE || "01992-757431",
    email: process.env.INSTITUTION_EMAIL || "aimpurbachal@gmail.com",
    noReplyEmail: process.env.SMTP_NO_REPLY || "no-reply@aimpurbachal.com",
    website: process.env.INSTITUTION_WEBSITE || "https://www.aimpurbachal.com",
  },

  branding: {
    primaryColor: process.env.BRAND_PRIMARY_COLOR || "#00695C",
    primaryDarkColor: process.env.BRAND_PRIMARY_DARK_COLOR || "#022C22",
    accentColor: process.env.BRAND_ACCENT_COLOR || "#10B981",
    surfaceTintColor: process.env.BRAND_SURFACE_TINT_COLOR || "#ECFDF5",
  },

  campus: {
    latitude: parseFloat(process.env.MADRASA_LAT || "23.860061"),
    longitude: parseFloat(process.env.MADRASA_LNG || "90.546755"),
    radiusMeters: parseFloat(process.env.MADRASA_RADIUS || "15"),
    maxAllowedAccuracyMeters: parseFloat(
      process.env.MADRASA_MAX_ACCURACY || "500",
    ),
    accuracyToleranceMeters: parseFloat(
      process.env.MADRASA_ACCURACY_TOLERANCE || "50",
    ),
    nameBn:
      process.env.INSTITUTION_CAMPUS_NAME_BN ||
      "আস সালাম আইডিয়াল মাদরাসা (এইম) পূর্বাচল ক্যাম্পাস",
    timezone: process.env.INSTITUTION_TIMEZONE || "Asia/Dhaka",
  },

  academics: {
    currentSessionBn: process.env.ACADEMIC_YEAR_BN || "২০২৬",
    currentSessionEn: process.env.ACADEMIC_YEAR_EN || "2026",
    defaultExamNameBn:
      process.env.DEFAULT_EXAM_NAME_BN || "২য় সাময়িক পরীক্ষা",
    strictClassOrder: [
      "প্লে",
      "নার্সারি",
      "প্রথম",
      "দ্বিতীয়",
      "তৃতীয়",
      "চতুর্থ",
      "পঞ্চম",
      "ষষ্ঠ",
      "সপ্তম",
      "অষ্টম",
      "নবম",
      "দশম",
      "কায়দা/আমপারা",
      "নাজেরা",
      "সবক",
      "শুনানি",
      "হিফজ",
    ],
  },

  cors: {
    allowedOrigins: parseCsv(process.env.CORS_ALLOWED_ORIGINS, [
      "http://localhost:3000",
      "https://aimpurbachal.vercel.app",
      "https://purbachal-server.vercel.app",
      "https://aimpurbachal.com",
      "https://www.aimpurbachal.com",
      "https://api.aimpurbachal.com",
    ]),
    allowedDomainSuffixes: parseCsv(process.env.CORS_ALLOWED_SUFFIXES, [
      ".aimpurbachal.com",
      ".vercel.app",
    ]),
  },
};

module.exports = institutionConfig;
