/**
 * ==============================================================================
 * CENTRALIZED BACKEND INSTITUTION CONFIGURATION (White-Label Template)
 * ==============================================================================
 * Single source of truth for all non-secret backend institution settings.
 * Only environment-specific secrets and runtime URLs live in `.env`.
 * ==============================================================================
 */

const parseCsv = (raw, fallback = []) => {
  if (!raw || typeof raw !== "string") return fallback;
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
};

const dbName = process.env.MONGODB_DB_NAME || "aimpurbachal";

const institutionConfig = {
  dbName,

  name: {
    bn: "আস সালাম আইডিয়াল মাদরাসা (এইম) পূর্বাচল",
    en: "As-Salam Ideal Madrasah (AIM) Purbachal",
    ar: "مدرسة السلام المثالية (إيم) بورباتشال",
    short: "AIM Purbachal",
    shortBn: "এইম পূর্বাচল",
    fullBn: "আস সালাম আইডিয়াল মাদরাসা (এইম) পূর্বাচল",
    fullEn: "As-Salam Ideal Madrasah (AIM) Purbachal",
  },

  address: {
    bn: "কাজিরবাগ (পূর্বাচল সংলগ্ন), রূপগঞ্জ, নারায়ণগঞ্জ, ঢাকা, বাংলাদেশ।",
    en: "Kazirbag (Adjacent to Purbachal), Rupganj, Narayanganj, Dhaka, Bangladesh.",
    shortBn: "পূর্বাচল, নারায়ণগঞ্জ, বাংলাদেশ",
    campusAddressBn: "কাজিরবাগ (পূর্বাচল সংলগ্ন), রূপগঞ্জ, নারায়ণগঞ্জ",
  },

  contacts: {
    phone: "01992-757431",
    email: "aimpurbachal@gmail.com",
    noReplyEmail: "no-reply@aimpurbachal.com",
    website: "https://www.aimpurbachal.com",
    portalEmailDomain:
      process.env.PORTAL_EMAIL_DOMAIN || `portal.${dbName}.local`,
  },

  branding: {
    primaryColor: "#00695C",
    primaryDarkColor: "#022C22",
    accentColor: "#10B981",
    surfaceTintColor: "#ECFDF5",
  },

  assets: {
    principalSignature: "/principle's_signature.jpg",
    controllerSignature: "/principle's_signature.jpg",
  },

  uploads: {
    cloudinaryRootFolder: "uploads",
  },

  // TODO: Update with AIM Purbachal's real bank account numbers & opening balances
  finance: {
    openingDate: "2026-10-01",
    openingMonth: "2026-10",
    defaultAccountNumber: "",
    funds: [
      {
        fundKey: "general_fund",
        nameSuffix: "",
        nameBn: "জেনারেল ব্যাংক হিসাব",
        accountNumber: "",
        openingBalance: 0,
        isActive: true,
        isDefault: true,
        headKeywords: ["জেনারেল"],
      },
      {
        fundKey: "future_fund",
        nameSuffix: "(Future Fund)",
        nameBn: "ফিউচার ফান্ড ব্যাংক হিসাব",
        accountNumber: "",
        openingBalance: 0,
        isActive: true,
        isDefault: false,
        headKeywords: ["ফিউচার"],
      },
      {
        fundKey: "donation_fund",
        nameSuffix: "(Donation Fund)",
        nameBn: "ডোনেশন ফান্ড ব্যাংক হিসাব",
        accountNumber: "",
        openingBalance: 0,
        isActive: true,
        isDefault: false,
        headKeywords: ["ডোনেশন", "সাদাকাহ"],
      },
      {
        fundKey: "zakath_fund",
        nameSuffix: "(Zakath Fund)",
        nameBn: "যাকাত ফান্ড ব্যাংক হিসাব",
        accountNumber: "",
        openingBalance: 0,
        isActive: true,
        isDefault: false,
        headKeywords: ["যাকাত"],
      },
      {
        fundKey: "yeatim_fund",
        nameSuffix: "(Yeatim Fund)",
        nameBn: "এয়াতিম ফান্ড ব্যাংক হিসাব",
        accountNumber: "",
        openingBalance: 0,
        isActive: true,
        isDefault: false,
        headKeywords: ["এয়াতিম", "ইয়াতিম", "অরফান"],
      },
    ],
  },

  campus: {
    latitude: 23.8599413,
    longitude: 90.5468155,
    radiusMeters: 200,
    maxAllowedAccuracyMeters: 500,
    accuracyToleranceMeters: 50,
    nameBn: "আস সালাম আইডিয়াল মাদরাসা (AIM) পূর্বাচল ক্যাম্পাস",
    timezone: "Asia/Dhaka",
  },

  academics: {
    currentSessionBn: "২০২৬",
    currentSessionEn: "2026",
    defaultExamNameBn: "২য় সাময়িক পরীক্ষা",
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

  assistant: {
    chatModel: "gemini-2.5-flash",
    featuresBn:
      "ইসলামিক শিক্ষা ও সাধারণ শিক্ষার এক অপূর্ব সমন্বয়। সিসিটিভি ক্যামেরা সমৃদ্ধ ক্লাসরুম, ডিজিটাল আইডি কার্ড, এডমিট কার্ড, অনলাইন রেজাল্ট ও সীট প্ল্যান।",
    departmentsBn: [
      "প্রি-হিফজ বিভাগ: কায়দা/আমপারা, নাজেরা।",
      "হিফজ বিভাগ: সবক, শুনানি।",
      "একাডেমিক বিভাগ: প্রাক-প্রাথমিক (প্লে, নার্সারি), প্রাথমিক (১ম-৫ম), মাধ্যমিক (৬ষ্ঠ-১০ম)।",
    ],
    coCurricularBn:
      "ক্বিরাত, হামদ-নাত, বক্তৃতা ও বিতর্ক প্রশিক্ষণ, শারীরিক ব্যায়াম ও খেলাধুলা।",
    admissionProcessBn:
      "ভর্তি পরীক্ষার মাধ্যমে মেধা মূল্যায়ন করে ভর্তি নেওয়া হয়। অনলাইন ভর্তি ফরম সাইট থেকেই পূরণ করা যায়।",
  },

  cors: {
    allowedOrigins: parseCsv(process.env.CORS_ALLOWED_ORIGINS, [
      "http://localhost:3000",
      "https://aimpurbachal.vercel.app",
      "https://purbachal-server.vercel.app",
      "https://aimpurbachal.com",
      "https://www.aimpurbachal.com",
    ]),
    allowedDomainSuffixes: [".aimpurbachal.com", ".vercel.app"],
  },
};

module.exports = institutionConfig;