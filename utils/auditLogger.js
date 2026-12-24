const { ObjectId } = require("mongodb");

const REDACTED_KEYS = new Set([
  "password",
  "currentpassword",
  "newpassword",
  "token",
  "secret",
  "hash",
  "authorization",
  "cookie",
]);

const IGNORED_DIFF_KEYS = new Set(["updatedAt", "createdAt", "_id"]);

function sanitizeValue(val, depth = 0) {
  if (val === null || val === undefined) return val;
  if (depth > 4) return "[Nested]";
  if (val instanceof Date) return val.toISOString();
  if (val instanceof ObjectId) return val.toString();
  if (typeof val === "string") {
    return val.length > 500 ? `${val.slice(0, 500)}…` : val;
  }
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (Array.isArray(val)) {
    const sliced = val.slice(0, 25).map((item) => sanitizeValue(item, depth + 1));
    if (val.length > 25) {
      sliced.push(`… (+${val.length - 25} more)`);
    }
    return sliced;
  }
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (REDACTED_KEYS.has(String(k).toLowerCase())) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

function areValuesEqual(a, b) {
  if (a === b) return true;
  if ((a === undefined || a === null || a === "") && (b === undefined || b === null || b === "")) {
    return true;
  }
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * Computes field-level Before & After diff for UPDATE audit entries.
 */
function computeFieldDiff(beforeObj, afterObj) {
  const before = beforeObj && typeof beforeObj === "object" ? sanitizeValue(beforeObj) : {};
  const after = afterObj && typeof afterObj === "object" ? sanitizeValue(afterObj) : {};
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const diffs = [];

  for (const key of keys) {
    if (IGNORED_DIFF_KEYS.has(key)) continue;
    const bVal = before[key];
    const aVal = after[key];
    if (!areValuesEqual(bVal, aVal)) {
      diffs.push({
        field: key,
        before: bVal === undefined ? null : bVal,
        after: aVal === undefined ? null : aVal,
      });
    }
  }
  return diffs;
}

function buildIdLookup(rawId) {
  if (!rawId) return null;
  const strId = String(rawId).trim();
  if (!strId) return null;
  if (ObjectId.isValid(strId)) {
    try {
      return { $or: [{ _id: new ObjectId(strId) }, { _id: strId }] };
    } catch (_) {}
  }
  return { _id: strId };
}

/**
 * Extracts a concise human-readable summary of the affected target record.
 */
function buildTargetSummary(moduleName, doc, body = {}, targetId = "") {
  const src = doc || body || {};
  const label =
    src.title ||
    src.studentNameBangla ||
    src.studentNameEnglish ||
    src.fullName ||
    src.name ||
    src.receiptNo ||
    src.voucherNo ||
    src.advanceNo ||
    src.examTitle ||
    src.className ||
    src.class ||
    src.email ||
    "";

  const extraId =
    src.studentId ||
    src.receiptNo ||
    src.voucherNo ||
    src.teacherId ||
    targetId ||
    "";

  if (label && extraId && String(label) !== String(extraId)) {
    return `${label} (${extraId})`;
  }
  if (label) return String(label);
  if (extraId) return `${moduleName} #${extraId}`;
  return moduleName;
}

const SKIP_PATHS = [
  /^\/api\/auth\/resolve-student-account/i,
  /^\/api\/auth\/logout/i,
  /^\/api\/assistant\//i,
  /^\/api\/chat$/i,
  /^\/api\/fatwa-assistant$/i,
  /^\/api\/superadmin\/audit-logs/i,
  /^\/api\/upload(\/|$)/i,
];

/**
 * Maps an Express CRUD mutation request to its canonical module, MongoDB collection,
 * action type (CREATE | UPDATE | DELETE), and target lookup filter.
 */
function resolveRouteAuditMeta(method, rawPath, body = {}, query = {}) {
  const upperMethod = String(method || "").toUpperCase();
  const path = String(rawPath || "").split("?")[0];

  if (!["POST", "PUT", "PATCH", "DELETE"].includes(upperMethod)) {
    return null;
  }
  if (!path.startsWith("/api/")) return null;
  if (SKIP_PATHS.some((re) => re.test(path))) return null;

  const defaultAction =
    upperMethod === "POST"
      ? "CREATE"
      : upperMethod === "DELETE"
        ? "DELETE"
        : "UPDATE";

  // Helper to extract last path segment if it looks like an ID
  const segments = path.split("/").filter(Boolean);
  const lastSeg = segments[segments.length - 1] || "";
  const secondLastSeg = segments[segments.length - 2] || "";
  const idParam =
    ObjectId.isValid(lastSeg) || /^\d{3,}$/.test(lastSeg)
      ? lastSeg
      : ObjectId.isValid(secondLastSeg) || /^\d{3,}$/.test(secondLastSeg)
        ? secondLastSeg
        : body?._id || body?.id || query?.id || "";

  // 1. Students & Student Portal Accounts / Password Reset
  if (
    path.startsWith("/api/admin/students/") &&
    (path.endsWith("/portal-account") || path.endsWith("/reset-password"))
  ) {
    const sid = segments[segments.length - 2] || "";
    return {
      module: "users",
      collection: "user",
      action: "UPDATE",
      targetId: sid,
      lookupFilter: sid ? { studentId: sid } : null,
    };
  }
  if (path.startsWith("/api/students-attendance")) {
    return {
      module: "attendance",
      collection: "students_attendance",
      action: defaultAction,
      targetId: body?.date ? `${body.className || ""}-${body.date}` : idParam,
      lookupFilter:
        body?.date && body?.className
          ? { date: body.date, className: body.className }
          : buildIdLookup(idParam),
    };
  }
  if (path.startsWith("/api/students")) {
    return {
      module: "students",
      collection: "students",
      action: defaultAction,
      targetId: idParam || body?.studentId || "",
      lookupFilter: buildIdLookup(idParam) || (body?.studentId ? { studentId: body.studentId } : null),
    };
  }

  // 2. Admissions & Settings
  if (path.startsWith("/api/admission-settings")) {
    return {
      module: "settings",
      collection: "settings",
      action: "UPDATE",
      targetId: "admission_settings",
      lookupFilter: { type: "admission_settings" },
    };
  }
  if (path.startsWith("/api/admissions")) {
    return {
      module: "admissions",
      collection: "admissions",
      action: defaultAction,
      targetId: idParam,
      lookupFilter: buildIdLookup(idParam),
    };
  }

  // 3. Finance (Incomes, Expenses, Due Vouchers, Advances, Categories, Funds)
  if (path.startsWith("/api/finance/")) {
    if (path.includes("/due-vouchers")) {
      return {
        module: "finance",
        collection: "finance_due_vouchers",
        action: defaultAction,
        targetId: idParam || body?.voucherNo || body?.studentId || "",
        lookupFilter: buildIdLookup(idParam) || (body?.voucherNo ? { voucherNo: body.voucherNo } : null),
      };
    }
    if (path.includes("/advances")) {
      return {
        module: "finance",
        collection: "finance_advances",
        action: path.includes("/settle") ? "UPDATE" : defaultAction,
        targetId: idParam || body?.advanceNo || "",
        lookupFilter: buildIdLookup(idParam),
      };
    }
    if (path.includes("/categories")) {
      return {
        module: "finance",
        collection: "finance_categories",
        action: defaultAction,
        targetId: idParam || body?.name || "",
        lookupFilter: buildIdLookup(idParam),
      };
    }
    if (path.includes("/funds")) {
      return {
        module: "finance",
        collection: "finance_funds",
        action: defaultAction,
        targetId: lastSeg !== "funds" && lastSeg !== "seed" ? lastSeg : "",
        lookupFilter:
          lastSeg && lastSeg !== "funds" && lastSeg !== "seed"
            ? { accountNumber: lastSeg }
            : null,
      };
    }
    if (path.includes("/expense")) {
      return {
        module: "finance",
        collection: "finance_expenses",
        action: defaultAction,
        targetId: idParam || body?.voucherNo || "",
        lookupFilter: buildIdLookup(idParam),
      };
    }
    if (path.includes("/approve") || path.includes("/delete")) {
      const colName =
        String(body?.type || query?.type || "").toLowerCase() === "expense"
          ? "finance_expenses"
          : "finance_incomes";
      const txId = body?.id || body?._id || query?.id || "";
      return {
        module: "finance",
        collection: colName,
        action: path.includes("/delete") ? "DELETE" : "UPDATE",
        targetId: txId,
        lookupFilter: buildIdLookup(txId),
      };
    }
    return {
      module: "finance",
      collection: "finance_incomes",
      action: defaultAction,
      targetId: idParam || body?.receiptNo || "",
      lookupFilter: buildIdLookup(idParam),
    };
  }

  // 4. Notices & Class Notices
  if (path.startsWith("/api/notices") || path.startsWith("/api/teacher/class-notices")) {
    return {
      module: "notices",
      collection: "notices",
      action: defaultAction,
      targetId: idParam,
      lookupFilter: buildIdLookup(idParam),
    };
  }

  // 5. Class Teacher Assignments
  if (path.startsWith("/api/admin/class-teachers")) {
    return {
      module: "classes",
      collection: "class_teacher_assignments",
      action: defaultAction,
      targetId: idParam || body?.className || "",
      lookupFilter:
        buildIdLookup(idParam) ||
        (body?.className ? { className: body.className, division: body.division || "all" } : null),
    };
  }

  // 6. Teachers & Teacher Attendance / Off-Days / Leaves
  if (path.includes("/attendance/off-days")) {
    return {
      module: "attendance",
      collection: "attendance_off_days",
      action: defaultAction,
      targetId: idParam || body?.title || "",
      lookupFilter: buildIdLookup(idParam),
    };
  }
  if (path.includes("/attendance/leave")) {
    return {
      module: "attendance",
      collection: "teacher_leaves",
      action: defaultAction,
      targetId: idParam || body?.teacherEmail || "",
      lookupFilter: buildIdLookup(idParam),
    };
  }
  if (path.startsWith("/api/attendance/")) {
    return {
      module: "attendance",
      collection: "teacherattendance",
      action: defaultAction,
      targetId: body?.date || body?.teacherEmail || "",
      lookupFilter:
        body?.teacherEmail && body?.date
          ? { teacherEmail: body.teacherEmail, date: body.date }
          : null,
    };
  }
  if (path.startsWith("/api/teacher/profile") || path.startsWith("/api/admin/teachers")) {
    return {
      module: "teachers",
      collection: "teachers",
      action: upperMethod === "POST" ? "UPDATE" : defaultAction,
      targetId: idParam || body?.email || "",
      lookupFilter:
        buildIdLookup(idParam) || (body?.email ? { email: body.email } : null),
    };
  }

  // 7. Staff
  if (path.startsWith("/api/staff")) {
    return {
      module: "staff",
      collection: path.includes("attendance") ? "staffattendance" : "staff",
      action: defaultAction,
      targetId: idParam,
      lookupFilter: buildIdLookup(idParam),
    };
  }

  // 8. Routines, Exams, Results, Syllabus
  if (path.startsWith("/api/admin/routine")) {
    return {
      module: "routines",
      collection: "routine",
      action: "UPDATE",
      targetId: body?.examTitle || "",
      lookupFilter: body?.examTitle
        ? {
            examTitle: body.examTitle,
            hijriYear: body.hijriYear || "",
            division: body.division || "all",
          }
        : null,
    };
  }
  if (path.startsWith("/api/seat-plan")) {
    return {
      module: "exams",
      collection: "seat_plan",
      action: defaultAction,
      targetId: body?.studentId || idParam || "",
      lookupFilter: buildIdLookup(idParam),
    };
  }
  if (path.startsWith("/api/marks/") || path.startsWith("/api/results/")) {
    return {
      module: "results",
      collection: "marks",
      action: "UPDATE",
      targetId: [body?.class, body?.subject, body?.examType, body?.year]
        .filter(Boolean)
        .join(" | "),
      lookupFilter: null,
    };
  }
  if (path.startsWith("/api/syllabus")) {
    return {
      module: "syllabus",
      collection: "syllabus",
      action: "UPDATE",
      targetId: body?.class || "",
      lookupFilter: body?.class ? { class: body.class } : null,
    };
  }

  // 9. Gallery
  if (path.startsWith("/api/gallery")) {
    return {
      module: "gallery",
      collection: "gallery",
      action: defaultAction,
      targetId: idParam,
      lookupFilter: buildIdLookup(idParam),
    };
  }

  // 10. Users & Roles / Permissions / Profile
  if (path.startsWith("/api/admin/users") || path.startsWith("/api/user/")) {
    return {
      module: "users",
      collection: "user",
      action: defaultAction,
      targetId: idParam || body?.userId || body?.email || "",
      lookupFilter:
        buildIdLookup(idParam || body?.userId) ||
        (body?.email ? { email: body.email } : null),
    };
  }

  // 11. Parent Feedback
  if (path.startsWith("/api/parent-feedback")) {
    return {
      module: "feedback",
      collection: "parent_feedbacks",
      action: defaultAction,
      targetId: idParam,
      lookupFilter: buildIdLookup(idParam),
    };
  }

  // Fallback for any other API mutation
  return {
    module: segments[1] || "general",
    collection: segments[1] || "general",
    action: defaultAction,
    targetId: idParam,
    lookupFilter: null,
  };
}

module.exports = {
  sanitizeValue,
  computeFieldDiff,
  buildIdLookup,
  buildTargetSummary,
  resolveRouteAuditMeta,
};
