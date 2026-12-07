/**
 * Shared backend result calculation, absenteeism, Spoken English exclusion,
 * and 3rd-Semester combined pass/fail utilities for aim-server.
 */

const ABSENT_TOKENS = new Set([
  "A",
  "ABS",
  "ABSENT",
  "অনুঃ",
  "অনুপস্থিত",
]);

function isAbsentToken(val) {
  if (val === undefined || val === null) return false;
  const trimmed = String(val).trim();
  if (!trimmed) return false;
  return (
    ABSENT_TOKENS.has(trimmed) || ABSENT_TOKENS.has(trimmed.toUpperCase())
  );
}

function hasMarkValue(val) {
  if (val === undefined || val === null) return false;
  const trimmed = String(val).trim();
  return trimmed !== "" && trimmed !== "-";
}

function parseNumericMark(val) {
  if (!hasMarkValue(val) || isAbsentToken(val)) return null;
  const num = typeof val === "number" ? val : parseFloat(String(val).trim());
  return Number.isFinite(num) ? num : null;
}

function isSpokenEnglishSubject(subjectOrItem) {
  const raw =
    typeof subjectOrItem === "string"
      ? subjectOrItem
      : subjectOrItem?.subject ||
        subjectOrItem?.subjectName ||
        subjectOrItem?.name ||
        "";
  const normalized = String(raw).trim().toLowerCase();
  if (!normalized) return false;
  return (
    normalized.includes("স্পোকেন ইংলিশ") ||
    normalized.includes("স্পোকেন ইংরেজি") ||
    normalized.includes("spoken english")
  );
}

function normalizeExamKey(examType) {
  if (!examType) return "term1";
  const normalized = String(examType).replace(/\s+/g, " ").trim();
  const lower = normalized.toLowerCase();
  if (
    lower === "modeltest" ||
    lower === "model_test" ||
    lower === "model-test" ||
    lower === "model test" ||
    normalized === "মডেল টেস্ট"
  ) {
    return "modelTest";
  }
  if (normalized === "term2" || normalized === "২য় সাময়িক পরীক্ষা") {
    return "term2";
  }
  if (
    lower === "annual" ||
    normalized === "বার্ষিক পরীক্ষা" ||
    normalized === "বার্ষিক পরিক্ষা" ||
    normalized === "বার্ষিক" ||
    normalized === "৩য় সাময়িক পরীক্ষা" ||
    normalized === "৩য় সাময়িক"
  ) {
    return "annual";
  }
  return "term1";
}

function getTermDataForKey(item, examKey) {
  if (!item || typeof item !== "object") return {};
  if (examKey === "term1") return item.term1 || item["১ম সাময়িক পরীক্ষা"] || {};
  if (examKey === "term2") return item.term2 || item["২য় সাময়িক পরীক্ষা"] || {};
  if (examKey === "annual") return item.annual || item["বার্ষিক পরীক্ষা"] || {};
  return item[examKey] || {};
}

function getCTMarkState(termData) {
  if (!termData || typeof termData !== "object") {
    return { status: "empty", mark: 0, isAbsent: false };
  }
  const ctNum = parseNumericMark(termData.ct);
  if (ctNum !== null) {
    return { status: "present", mark: ctNum, isAbsent: false };
  }
  if (isAbsentToken(termData.ct)) {
    return { status: "absent", mark: 0, isAbsent: true };
  }
  if (Boolean(termData.isAbsent) && !hasMarkValue(termData.ct)) {
    return { status: "absent", mark: 0, isAbsent: true };
  }
  return { status: "empty", mark: 0, isAbsent: false };
}

function getSemesterMarkState(termData) {
  if (
    !termData ||
    typeof termData !== "object" ||
    Object.keys(termData).length === 0
  ) {
    return { status: "empty", total: 0, ct: 0, exam: 0, isAbsent: false };
  }

  const ctNum = parseNumericMark(termData.ct);
  const examNum = parseNumericMark(termData.exam);
  const examExplicitAbsent = isAbsentToken(termData.exam);
  const hasAnyCt = hasMarkValue(termData.ct);

  if (
    examExplicitAbsent ||
    (Boolean(termData.isAbsent) && examNum === null) ||
    (examNum === null && hasAnyCt)
  ) {
    return {
      status: "absent",
      total: 0,
      ct: ctNum ?? 0,
      exam: 0,
      isAbsent: true,
    };
  }

  if (examNum === null) {
    return { status: "empty", total: 0, ct: 0, exam: 0, isAbsent: false };
  }

  const ctContribution = ctNum ?? 0;
  return {
    status: "present",
    total: ctContribution + examNum,
    ct: ctContribution,
    exam: examNum,
    isAbsent: false,
  };
}

function shouldExcludeSpokenEnglishForTerm(item, examKey) {
  if (!isSpokenEnglishSubject(item)) return false;
  if (examKey !== "term1" && examKey !== "term2") return false;
  const termData = getTermDataForKey(item, examKey);
  return !hasMarkValue(termData?.ct) && !hasMarkValue(termData?.exam);
}

function getInstitutionalSubjectPoint(mark) {
  const num = typeof mark === "number" ? mark : parseFloat(mark) || 0;
  if (num >= 80) return 5.0;
  if (num >= 70) return 4.0;
  if (num >= 60) return 3.0;
  if (num >= 50) return 2.0;
  if (num >= 40) return 1.0;
  return 0.0;
}

/**
 * Evaluates a standalone Model Test mark strictly from `modelTestData.mark`.
 * Completely isolated from CT, Semester, and Combined Annual results.
 */
function getModelTestMarkState(modelTestData) {
  if (!modelTestData || typeof modelTestData !== "object") {
    return { status: "empty", mark: 0, isAbsent: false };
  }
  const rawVal =
    modelTestData.mark !== undefined ? modelTestData.mark : modelTestData.ct;
  const num = parseNumericMark(rawVal);
  if (num !== null) {
    return { status: "present", mark: num, isAbsent: false };
  }
  if (isAbsentToken(rawVal)) {
    return { status: "absent", mark: 0, isAbsent: true };
  }
  if (Boolean(modelTestData.isAbsent) && !hasMarkValue(rawVal)) {
    return { status: "absent", mark: 0, isAbsent: true };
  }
  return { status: "empty", mark: 0, isAbsent: false };
}

/**
 * Returns true if a marks document ONLY contains Model Test data and has no
 * Semester/CT data in term1, term2, or annual (used to keep Semester/CT/Annual
 * calculations strictly isolated from Model Test records).
 */
function isModelTestOnlyRecord(item) {
  if (!item || typeof item !== "object") return false;
  const hasAnyTermMark = ["term1", "term2", "annual"].some((k) => {
    const td = item[k];
    if (!td || typeof td !== "object") return false;
    return (
      hasMarkValue(td.ct) ||
      hasMarkValue(td.exam) ||
      isAbsentToken(td.ct) ||
      isAbsentToken(td.exam) ||
      Boolean(td.isAbsent)
    );
  });
  if (hasAnyTermMark) return false;
  const mt = item.modelTest;
  if (!mt || typeof mt !== "object") return false;
  const rawVal = mt.mark !== undefined ? mt.mark : mt.ct;
  return hasMarkValue(rawVal) || isAbsentToken(rawVal) || Boolean(mt.isAbsent);
}

/**
 * Evaluates a student's standalone Model Test merit metrics strictly from
 * `item.modelTest` (never reads term1/term2/annual).
 */
function evaluateStudentForModelTestMerit(studentSubjectMarks = []) {
  const mtSubjects = studentSubjectMarks.filter((item) => {
    const state = getModelTestMarkState(item?.modelTest);
    return state.status === "present" || state.status === "absent";
  });

  if (mtSubjects.length === 0) {
    return {
      totalMarks: 0,
      average: 0,
      isAbsentAll: true,
      hasAnyPresent: false,
      totalSubs: 0,
    };
  }

  let totalMarks = 0;
  let presentCount = 0;
  let absentCount = 0;

  mtSubjects.forEach((item) => {
    const state = getModelTestMarkState(item?.modelTest);
    if (state.status === "absent") {
      absentCount++;
    } else if (state.status === "present") {
      totalMarks += state.mark;
      presentCount++;
    }
  });

  const isAbsentAll = absentCount === mtSubjects.length && mtSubjects.length > 0;
  return {
    totalMarks,
    average: mtSubjects.length > 0 ? totalMarks / mtSubjects.length : 0,
    isAbsentAll,
    hasAnyPresent: presentCount > 0,
    totalSubs: mtSubjects.length,
  };
}

/**
 * Evaluates a student's overall marks, GPA, and Pass/Fail for merit ranking.
 * - For `annual` (3rd Semester Combined Annual):
 *   * Pass/Fail is determined STRICTLY by 3rd Semester (`annual`) results.
 *   * Spoken English excludes 1st & 2nd Semesters (counts only 3rd Semester).
 *   * Total marks and GPA combine all 3 terms (preserving merit & Mumtaz rules).
 * - For `term1` / `term2`:
 *   * Excludes Spoken English if no marks exist for that term.
 *   * Applies Semester Absent logic (never counts CT mark alone if exam absent).
 * - Strictly ignores `modelTest` data and Model-Test-only documents.
 */
function evaluateStudentForMerit(studentSubjectMarks = [], examKey = "term1") {
  const filteredSubjects = studentSubjectMarks.filter(
    (item) =>
      !isModelTestOnlyRecord(item) &&
      !shouldExcludeSpokenEnglishForTerm(item, examKey),
  );

  if (filteredSubjects.length === 0) {
    return {
      totalMarks: 0,
      gpa: 0.0,
      isPassed: false,
      absentSubsCount: 0,
      totalSubs: 0,
    };
  }

  const isAnnual = examKey === "annual";
  let totalMarks = 0;
  let totalPoints = 0;
  let absentSubsCount = 0;
  let hasFailedSub = false;

  filteredSubjects.forEach((item) => {
    if (isAnnual) {
      const isSpoken = isSpokenEnglishSubject(item);
      const s1 = isSpoken
        ? { status: "excluded", total: 0 }
        : getSemesterMarkState(getTermDataForKey(item, "term1"));
      const s2 = isSpoken
        ? { status: "excluded", total: 0 }
        : getSemesterMarkState(getTermDataForKey(item, "term2"));
      const s3 = getSemesterMarkState(getTermDataForKey(item, "annual"));

      const is3rdAbsent = s3.status === "absent" || s3.status === "empty";
      if (is3rdAbsent) {
        absentSubsCount++;
        hasFailedSub = true;
        return;
      }

      const p3 = getInstitutionalSubjectPoint(s3.total);
      if (p3 === 0) {
        // Failed strictly in 3rd Semester -> Fail in Combined Annual
        hasFailedSub = true;
      }

      if (isSpoken) {
        totalMarks += s3.total;
        totalPoints += p3;
      } else {
        const m1 = s1.status === "present" ? s1.total : 0;
        const m2 = s2.status === "present" ? s2.total : 0;
        totalMarks += m1 + m2 + s3.total;

        const p1 =
          s1.status === "present" ? getInstitutionalSubjectPoint(s1.total) : 0.0;
        const p2 =
          s2.status === "present" ? getInstitutionalSubjectPoint(s2.total) : 0.0;
        totalPoints += (p1 + p2 + p3) / 3;
      }
    } else {
      const state = getSemesterMarkState(getTermDataForKey(item, examKey));
      if (state.status === "absent" || state.status === "empty") {
        absentSubsCount++;
        hasFailedSub = true;
      } else if (state.total < 40) {
        hasFailedSub = true;
        totalMarks += state.total;
      } else {
        totalMarks += state.total;
        totalPoints += getInstitutionalSubjectPoint(state.total);
      }
    }
  });

  const totalSubs = filteredSubjects.length;
  const isAbsentAll = absentSubsCount === totalSubs;
  const isPartialAbsent = absentSubsCount > 0 && absentSubsCount < totalSubs;
  const isPassed = !hasFailedSub && !isAbsentAll && !isPartialAbsent;
  const gpa =
    isPassed && totalSubs > 0
      ? Math.min(5.0, totalPoints / totalSubs)
      : 0.0;

  return {
    totalMarks,
    gpa,
    isPassed,
    absentSubsCount,
    totalSubs,
  };
}

module.exports = {
  isAbsentToken,
  hasMarkValue,
  parseNumericMark,
  isSpokenEnglishSubject,
  normalizeExamKey,
  getTermDataForKey,
  getCTMarkState,
  getSemesterMarkState,
  getModelTestMarkState,
  isModelTestOnlyRecord,
  shouldExcludeSpokenEnglishForTerm,
  getInstitutionalSubjectPoint,
  evaluateStudentForMerit,
  evaluateStudentForModelTestMerit,
};
