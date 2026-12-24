/**
 * Centralized canonical syllabus and subject ordering utility for the backend server.
 * Exact subject sequence matches Result Input (`input/ClientPage.jsx`) and
 * frontend `src/lib/subjectConfig.js`.
 */

const DEFAULT_SYLLABUS = [
  {
    department: "প্রি-হিফজ",
    class: "কায়দা/আমপারা",
    order: 1,
    subjects: [
      "কুরআন",
      "তাজভীদ ও দোয়া",
      "আরবি",
      "ইংরেজি",
      "বাংলা",
      "গণিত",
    ],
  },
  {
    department: "প্রি-হিফজ",
    class: "নাজেরা",
    order: 2,
    subjects: [
      "কুরআন",
      "তাজভীদ ও দোয়া",
      "আরবি",
      "ইংরেজি",
      "বাংলা",
      "গণিত",
    ],
  },
  {
    department: "হিফজ",
    class: "সবক",
    order: 3,
    subjects: ["কুরআন", "তাজভীদ ও দোয়া"],
  },
  {
    department: "হিফজ",
    class: "শুনানি",
    order: 4,
    subjects: ["কুরআন", "তাজভীদ ও দোয়া"],
  },
  {
    department: "প্রাক-প্রাথমিক",
    class: "প্লে",
    order: 5,
    subjects: ["আরবি-০১", "ইংরেজি", "বাংলা", "গণিত"],
  },
  {
    department: "প্রাক-প্রাথমিক",
    class: "নার্সারি",
    order: 6,
    subjects: ["আরবি-০২", "ইংরেজি", "বাংলা", "গণিত"],
  },
  {
    department: "প্রাথমিক",
    class: "প্রথম",
    order: 7,
    subjects: [
      "কুরআন ও তাজভীদ-০১",
      "আরবি",
      "তাওহীদ ও ফিকহ-১",
      "ইংরেজি",
      "স্পোকেন ইংলিশ",
      "বাংলা",
      "গণিত",
      "সাধারণ জ্ঞান",
    ],
  },
  {
    department: "প্রাথমিক",
    class: "দ্বিতীয়",
    order: 8,
    subjects: [
      "কুরআন ও তাজভীদ-০২",
      "আরবি",
      "তাওহীদ ও ফিকহ-২",
      "ইংরেজি",
      "স্পোকেন ইংলিশ",
      "বাংলা",
      "গণিত",
      "সাধারণ জ্ঞান",
    ],
  },
  {
    department: "প্রাথমিক",
    class: "তৃতীয়",
    order: 9,
    subjects: [
      "কুরআন ও তাজভীদ-০৩",
      "আরবি",
      "আদব ও দোয়া",
      "তাওহীদ ও ফিকহ-৩",
      "ইংরেজি",
      "স্পোকেন ইংলিশ",
      "বাংলা",
      "গণিত",
      "বাংলাদেশ ও বিশ্বপরিচয়",
      "বিজ্ঞান",
      "হাতের লেখা",
    ],
  },
  {
    department: "প্রাথমিক",
    class: "চতুর্থ",
    order: 10,
    subjects: [
      "কুরআন ও তাজভীদ-০৪",
      "এসো আরবি শিখি",
      "এসো তামরিন শিখি",
      "আদাব ও দোয়া",
      "তাওহীদ ও ফিকহ-৪",
      "ইংরেজি",
      "স্পোকেন ইংলিশ",
      "বাংলা",
      "গণিত",
      "বিজ্ঞান",
    ],
  },
  {
    department: "প্রাথমিক",
    class: "পঞ্চম",
    order: 11,
    subjects: [
      "কুরআন ও তাজভীদ-০৫",
      "এসো আরবি শিখি",
      "এসো তামরিন শিখি",
      "সরফ",
      "তাওহীদ ও ফিকহ-৫",
      "ইংরেজি",
      "স্পোকেন ইংলিশ",
      "বাংলা",
      "গণিত",
      "বিজ্ঞান",
    ],
  },
  {
    department: "মাধ্যমিক",
    class: "ষষ্ঠ",
    order: 12,
    subjects: [
      "হিফজুল কুরআন ও তাজভীদ-০১",
      "কুরআন অনুবাদ-০১",
      "হাদিস আরবাঈন",
      "আরবি",
      "সরফ",
      "নাহু",
      "তাওহীদ ও ফিকহ-৫",
      "ইংরেজি ১ম ও ২য়",
      "স্পোকেন ইংলিশ",
      "বাংলা ১ম ও ২য়",
      "গণিত",
      "বিজ্ঞান",
    ],
  },
  {
    department: "মাধ্যমিক",
    class: "সপ্তম",
    order: 13,
    subjects: [
      "হিফজুল কুরআন ও তাজভীদ-০২",
      "কুরআন অনুবাদ-০২",
      "হাদিস",
      "আরবি",
      "সরফ",
      "নাহু",
      "তাওহীদ",
      "ফিকহ",
      "ইংরেজি ১ম ও ২য়",
      "স্পোকেন ইংলিশ",
      "বাংলা ১ম ও ২য়",
      "গণিত",
      "বিজ্ঞান",
    ],
  },
  {
    department: "মাধ্যমিক",
    class: "অষ্টম",
    order: 14,
    subjects: [
      "হিফজুল কুরআন ও তাজভীদ-০৩",
      "কুরআন অনুবাদ-০৩",
      "হাদিস",
      "উসুলুল হাদিস",
      "আরবি",
      "সরফ",
      "নাহু",
      "তাওহীদ",
      "ফিকহ",
      "ইংরেজি ১ম ও ২য়",
      "স্পোকেন ইংলিশ",
      "বাংলা ১ম ও ২য়",
      "গণিত",
      "বিজ্ঞান",
    ],
  },
  {
    department: "মাধ্যমিক",
    class: "নবম",
    order: 15,
    subjects: [
      "বাংলা ১ম ও ২য়",
      "ইংরেজি ১ম ও ২য়",
      "গণিত",
      "বিজ্ঞান",
      "বাংলাদেশ ও বিশ্বপরিচয়",
      "ইসলাম ও নৈতিক শিক্ষা",
      "আরবি",
      "ফিকহ",
    ],
  },
  {
    department: "মাধ্যমিক",
    class: "দশম",
    order: 16,
    subjects: [
      "বাংলা ১ম ও ২য়",
      "ইংরেজি ১ম ও ২য়",
      "গণিত",
      "বিজ্ঞান",
      "বাংলাদেশ ও বিশ্বপরিচয়",
      "ইসলাম ও নৈতিক শিক্ষা",
      "আরবি",
      "ফিকহ",
    ],
  },
];

const DEFAULT_CLASS_SUBJECTS = DEFAULT_SYLLABUS.reduce((acc, item) => {
  acc[item.class] = item.subjects;
  return acc;
}, {});

const BENGALI_TO_ENGLISH_DIGITS = {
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

function toEnglishDigits(str = "") {
  return String(str).replace(
    /[০-৯]/g,
    (d) => BENGALI_TO_ENGLISH_DIGITS[d] || d,
  );
}

function extractSubjectName(entry) {
  if (typeof entry === "string") return entry.trim();
  if (entry && typeof entry === "object") {
    return String(
      entry.subject || entry.subjectName || entry.name || "",
    ).trim();
  }
  return "";
}

function formatSubjectDisplayKey(name) {
  if (!name || typeof name !== "string") return "";
  const trimmed = name.trim();
  if (
    trimmed === "বাংলাদেশ ও বিশ্ব পরিচয়" ||
    trimmed === "বাংলাদেশ ও বিশ্বপরিচয়" ||
    /^বাংলাদেশ\s*ও\s*বিশ্ব\s*পরিচয়$/u.test(trimmed)
  ) {
    return "বাউবি";
  }
  if (
    trimmed.includes("হিফজুল কুরআন ও তাজভীদ") ||
    /হিফজুল\s*কুরআন\s*ও\s*তাজভীদ/u.test(trimmed)
  ) {
    return "হি. কু. ও তাজভীদ";
  }
  return trimmed;
}

function normalizeSubjectKey(name) {
  if (!name || typeof name !== "string") return "";
  return toEnglishDigits(name)
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/[\s\-–—_]+/g, "")
    .toLowerCase()
    .trim();
}

const CLASS_FOUR_EXCLUDED_BGS_NAMES = [
  "বাংলাদেশ ও বিশ্বপরিচয়",
  "বাংলাদেশ ও বিশ্ব পরিচয়",
  "বাউবি",
];

function isClassFour(className) {
  if (!className) return false;
  const norm = toEnglishDigits(String(className))
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .toLowerCase();
  return (
    norm === "চতুর্থ" ||
    norm === "৪র্থ" ||
    norm === "4" ||
    norm === "four" ||
    norm === "class 4" ||
    norm === "class four" ||
    norm === "grade 4" ||
    norm === "grade four" ||
    norm === "4th"
  );
}

function isBgsSubject(subjectOrItem) {
  const raw = extractSubjectName(subjectOrItem);
  if (!raw) return false;
  const trimmed = raw
    .normalize("NFC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (
    trimmed === "বাউবি" ||
    trimmed === "বাংলাদেশ ও বিশ্বপরিচয়" ||
    trimmed === "বাংলাদেশ ও বিশ্ব পরিচয়" ||
    /^বাংলাদেশ\s*ও\s*বিশ্ব\s*পরিচয়$/u.test(trimmed)
  );
}

function isExcludedSubjectForClass(subjectOrItem, className) {
  return isClassFour(className) && isBgsSubject(subjectOrItem);
}

function getOrderedSubjectsForClass(className, syllabusMap = null) {
  const key = typeof className === "string" ? className.trim() : "";
  if (!key) return [];

  const dynamicList =
    syllabusMap && Array.isArray(syllabusMap[key]) && syllabusMap[key].length > 0
      ? syllabusMap[key]
      : null;

  const sourceList = dynamicList || DEFAULT_CLASS_SUBJECTS[key] || [];
  return sourceList
    .map(extractSubjectName)
    .filter((subj) => Boolean(subj) && !isExcludedSubjectForClass(subj, key));
}

function sortSubjectsByClassOrder(
  items = [],
  className = "",
  syllabusMap = null,
  getSubjectName = (item) => extractSubjectName(item),
) {
  if (!Array.isArray(items)) return [];

  const filteredItems = className
    ? items.filter((item) => !isExcludedSubjectForClass(getSubjectName(item), className))
    : [...items];

  if (filteredItems.length <= 1) {
    return filteredItems;
  }

  const orderedSubjects = getOrderedSubjectsForClass(className, syllabusMap);
  if (orderedSubjects.length === 0) {
    return filteredItems;
  }

  const exactIndexMap = new Map();
  const normalizedIndexMap = new Map();
  const formattedIndexMap = new Map();

  orderedSubjects.forEach((subj, idx) => {
    const trimmed = subj.trim();
    if (!exactIndexMap.has(trimmed)) exactIndexMap.set(trimmed, idx);

    const norm = normalizeSubjectKey(trimmed);
    if (norm && !normalizedIndexMap.has(norm)) {
      normalizedIndexMap.set(norm, idx);
    }

    const formatted = normalizeSubjectKey(formatSubjectDisplayKey(trimmed));
    if (formatted && !formattedIndexMap.has(formatted)) {
      formattedIndexMap.set(formatted, idx);
    }
  });

  const getRank = (item) => {
    const rawName = String(getSubjectName(item) || "").trim();
    if (!rawName) return Number.MAX_SAFE_INTEGER;

    if (exactIndexMap.has(rawName)) {
      return exactIndexMap.get(rawName);
    }

    const norm = normalizeSubjectKey(rawName);
    if (norm && normalizedIndexMap.has(norm)) {
      return normalizedIndexMap.get(norm);
    }

    const formatted = normalizeSubjectKey(formatSubjectDisplayKey(rawName));
    if (formatted && formattedIndexMap.has(formatted)) {
      return formattedIndexMap.get(formatted);
    }

    return Number.MAX_SAFE_INTEGER;
  };

  return filteredItems
    .map((item, originalIndex) => ({
      item,
      rank: getRank(item),
      originalIndex,
    }))
    .sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return a.originalIndex - b.originalIndex;
    })
    .map((entry) => entry.item);
}

module.exports = {
  DEFAULT_SYLLABUS,
  DEFAULT_CLASS_SUBJECTS,
  CLASS_FOUR_EXCLUDED_BGS_NAMES,
  extractSubjectName,
  normalizeSubjectKey,
  isClassFour,
  isBgsSubject,
  isExcludedSubjectForClass,
  getOrderedSubjectsForClass,
  sortSubjectsByClassOrder,
};
