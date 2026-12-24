const crypto = require("node:crypto");
const { ObjectId } = require("mongodb");
const institutionConfig = require("../config/institutionConfig");

// শিক্ষাবর্ষ / সেশন স্যানিটাইজেশন হেল্পার (একক বছর নিশ্চিত করতে)
const sanitizeYear = (yearStr, fallback = "") => {
  const val = yearStr || fallback;
  return (val || "").split(/[-–/]/)[0].trim();
};

// বাংলা সংখ্যা (০-৯) ইংরেজি সংখ্যায় (0-9) রূপান্তর
const bnToEnDigits = (val = "") =>
  String(val || "").replace(/[০-৯]/g, (d) => String("০১২৩৪৫৬৭৮৯".indexOf(d)));

// রোল নরমালাইজেশন হেল্পার
const normalizeRole = (role = "") => String(role || "").trim().toLowerCase();

// সুপার অ্যাডমিন রোল যাচাই হেল্পার (superadmin ও super_admin উভয়ই সমর্থিত)
const isSuperAdminUser = (user) => {
  if (!user) return false;
  const r = normalizeRole(user.role);
  return r === "superadmin" || r === "super_admin";
};

// অ্যাডমিন রোল যাচাই হেল্পার
const isAdminUser = (user) => {
  if (!user) return false;
  const r = normalizeRole(user.role);
  return (
    r === "admin" ||
    r === "superadmin" ||
    r === "super_admin" ||
    r === "administrator"
  );
};

// শিক্ষার্থী বা অভিভাবক রোল যাচাই হেল্পার
const isStudentOrParentUser = (user) => {
  if (!user) return false;
  const r = normalizeRole(user.role);
  return r === "student" || r === "parent";
};

// রেজেক্স স্পেশাল ক্যারেক্টার এস্কেপ
const escapeRegex = (str = "") =>
  String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// studentId দিয়ে ফ্লেক্সিবল সার্চ ফিল্টার (বাংলা/ইংরেজি অঙ্ক ও লিডিং-জিরো সাপোর্ট)
const buildStudentIdQuery = (rawId) => {
  const clean = bnToEnDigits(String(rawId || "").trim());
  if (!clean) return null;

  const orClauses = [{ studentId: clean }];
  const stripped = clean.replace(/^0+/, "");
  if (stripped && /^\d+$/.test(stripped)) {
    orClauses.push({ studentId: { $regex: new RegExp(`^0*${stripped}$`) } });
    const asNum = Number(stripped);
    if (Number.isSafeInteger(asNum)) {
      orClauses.push({ studentId: asNum });
    }
  }
  if (ObjectId.isValid(clean)) {
    try {
      orClauses.push({ _id: new ObjectId(clean) });
    } catch (_) {}
  }

  return orClauses.length === 1 ? orClauses[0] : { $or: orClauses };
};

// পাসওয়ার্ড হ্যাশিং কনফিগারেশন (Better-Auth Compatible scrypt)
const scryptConfig = {
  N: 16384,
  r: 16,
  p: 1,
  dkLen: 64,
};

function generateScryptKey(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password.normalize("NFKC"),
      salt,
      scryptConfig.dkLen,
      {
        N: scryptConfig.N,
        r: scryptConfig.r,
        p: scryptConfig.p,
        maxmem: 128 * scryptConfig.N * scryptConfig.r * 2,
      },
      (err, key) => {
        if (err) reject(err);
        else resolve(key);
      },
    );
  });
}

async function hashUserPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const key = await generateScryptKey(password, salt);
  return `${salt}:${key.toString("hex")}`;
}

async function verifyUserPassword(hash, password) {
  if (!hash || typeof hash !== "string") return false;
  const [salt, key] = hash.split(":");
  if (!salt || !key) return false;
  const targetKey = await generateScryptKey(password, salt);
  return targetKey.toString("hex") === key;
}

const getClientBaseUrl = (req) => {
  const origin = req.headers.origin || req.headers.referer;
  if (origin) {
    try {
      const parsed = new URL(origin);
      return `${parsed.protocol}//${parsed.host}`;
    } catch (_) {}
  }
  return (
    process.env.CLIENT_BASE_URL ||
    institutionConfig.contacts.website ||
    "http://localhost:3000"
  );
};

// অথেনটিকেশন ও আরবেক (RBAC) হেল্পার ফাংশন ফ্যাক্টরি
function createAuthHelpers(collections) {
  const { usersCollection, teachersCollection, studentsCollection } =
    collections;

  const getAuthUser = async (req) => {
    const email =
      req.headers["x-user-email"] ||
      req.body?.teacherEmail ||
      req.body?.teacher ||
      req.query?.userEmail;
    const userIdHeader = req.headers["x-user-id"] || req.query?.userId;

    if (!email && !userIdHeader) {
      return null;
    }

    let user = null;
    if (userIdHeader && usersCollection) {
      const idStr = String(userIdHeader).trim();
      const idOr = [{ _id: idStr }, { id: idStr }];
      if (ObjectId.isValid(idStr)) {
        try {
          idOr.unshift({ _id: new ObjectId(idStr) });
        } catch (_) {}
      }
      user = await usersCollection.findOne({ $or: idOr }).catch(() => null);
    }

    const cleanEmail = email ? String(email).trim().toLowerCase() : "";

    if (!user && cleanEmail && usersCollection) {
      // Better-auth user কালেকশন থেকে রোল যাচাই
      user = await usersCollection
        .findOne({
          email: { $regex: new RegExp(`^${escapeRegex(cleanEmail)}$`, "i") },
        })
        .catch(() => null);
    }

    if (user) {
      const linkedIds = Array.isArray(user.linkedStudentIds)
        ? user.linkedStudentIds.map((id) => bnToEnDigits(String(id || "").trim())).filter(Boolean)
        : [];
      const primaryStudentId = user.studentId
        ? bnToEnDigits(String(user.studentId).trim())
        : linkedIds[0] || "";
      if (primaryStudentId && !linkedIds.includes(primaryStudentId)) {
        linkedIds.unshift(primaryStudentId);
      }

      return {
        id: String(user._id || user.id),
        _id: user._id,
        email: user.email,
        name: user.name,
        role: normalizeRole(user.role),
        permissions: Array.isArray(user.permissions) ? user.permissions : [],
        studentId: primaryStudentId,
        studentMongoId: user.studentMongoId ? String(user.studentMongoId) : "",
        linkedStudentIds: linkedIds,
        isBanned: Boolean(user.isBanned || user.status === "banned"),
      };
    }

    // টিচার কালেকশনে খোঁজ করা
    if (cleanEmail && teachersCollection) {
      const teacher = await teachersCollection
        .findOne({
          email: { $regex: new RegExp(`^${escapeRegex(cleanEmail)}$`, "i") },
        })
        .catch(() => null);

      if (teacher) {
        return {
          id: String(teacher._id),
          _id: teacher._id,
          email: teacher.email,
          name: teacher.name || teacher.fullName || teacher.teacherName,
          role: normalizeRole(teacher.role || "teacher"),
          permissions: [],
          studentId: "",
          studentMongoId: "",
          linkedStudentIds: [],
        };
      }
    }

    if (!cleanEmail) return null;

    // ডাটাবেজে ইউজার না থাকলে হেডার বা বডির রোল ফলব্যাক
    const fallbackRole = normalizeRole(
      req.headers["x-user-role"] || req.body?.userRole || "user",
    );

    return {
      email: cleanEmail,
      role: fallbackRole,
      permissions: [],
      studentId: req.headers["x-student-id"]
        ? bnToEnDigits(String(req.headers["x-student-id"]).trim())
        : "",
      studentMongoId: "",
      linkedStudentIds: [],
    };
  };

  /**
   * লগইনকৃত শিক্ষার্থী/অভিভাবকের অনুমোদিত শিক্ষার্থী(গণ) নির্ধারণ করে।
   * কখনোই অনির্ধারিত/র‍্যান্ডম কোনো শিক্ষার্থী ফেরত দেয় না।
   */
  const resolveAuthorizedStudents = async (authUser, requestedStudentId = "") => {
    if (!authUser || !studentsCollection) {
      return { students: [], activeStudent: null };
    }

    const baseActiveFilter = { status: { $ne: "Deleted" } };
    const cleanRequested = bnToEnDigits(String(requestedStudentId || "").trim());

    // অ্যাডমিন বা সুপারঅ্যাডমিন নির্দিষ্ট studentId দিয়ে প্রিভিউ করলে
    if (isAdminUser(authUser)) {
      if (cleanRequested) {
        const q = buildStudentIdQuery(cleanRequested);
        const found = q
          ? await studentsCollection.findOne({ $and: [baseActiveFilter, q] })
          : null;
        return { students: found ? [found] : [], activeStudent: found || null };
      }
      const firstStudent = await studentsCollection.findOne(
        { ...baseActiveFilter, activity: "active" },
        { sort: { createdAt: -1 } },
      );
      return {
        students: firstStudent ? [firstStudent] : [],
        activeStudent: firstStudent || null,
      };
    }

    // শিক্ষার্থী বা অভিভাবকের জন্য শুধুমাত্র নিজের লিংকড studentId(s)
    const allowedIds = Array.isArray(authUser.linkedStudentIds)
      ? [...authUser.linkedStudentIds]
      : [];
    if (authUser.studentId && !allowedIds.includes(authUser.studentId)) {
      allowedIds.unshift(authUser.studentId);
    }

    const matchOr = [];
    for (const sid of allowedIds) {
      const q = buildStudentIdQuery(sid);
      if (q) matchOr.push(q);
    }
    if (authUser.studentMongoId && ObjectId.isValid(authUser.studentMongoId)) {
      try {
        matchOr.push({ _id: new ObjectId(authUser.studentMongoId) });
      } catch (_) {}
    }

    let authorizedStudents = [];
    if (matchOr.length > 0) {
      authorizedStudents = await studentsCollection
        .find({ $and: [baseActiveFilter, { $or: matchOr }] })
        .sort({ createdAt: -1 })
        .toArray();
    }

    // লিংকড আইডি না থাকলে, অভিভাবক/শিক্ষার্থীর নিবন্ধিত ইমেইল (fatherEmail/motherEmail/guardianEmail) দিয়ে নিরাপদ ম্যাচ
    if (
      authorizedStudents.length === 0 &&
      authUser.email &&
      !String(authUser.email).endsWith(".portal")
    ) {
      const emailRegex = new RegExp(`^${escapeRegex(authUser.email.trim())}$`, "i");
      authorizedStudents = await studentsCollection
        .find({
          ...baseActiveFilter,
          $or: [
            { fatherEmail: emailRegex },
            { motherEmail: emailRegex },
            { guardianEmail: emailRegex },
            { email: emailRegex },
          ],
        })
        .sort({ createdAt: -1 })
        .toArray();
    }

    if (authorizedStudents.length === 0) {
      return { students: [], activeStudent: null };
    }

    // requestedStudentId থাকলে শুধুমাত্র অনুমোদিত তালিকা থেকে বেছে নেওয়া
    let activeStudent = authorizedStudents[0];
    if (cleanRequested) {
      const strippedReq = cleanRequested.replace(/^0+/, "");
      const matched = authorizedStudents.find((s) => {
        const sId = bnToEnDigits(String(s.studentId || "").trim());
        const sStripped = sId.replace(/^0+/, "");
        return (
          sId === cleanRequested ||
          (strippedReq && sStripped === strippedReq) ||
          String(s._id) === cleanRequested
        );
      });
      if (matched) {
        activeStudent = matched;
      }
    }

    return { students: authorizedStudents, activeStudent };
  };

  return {
    getAuthUser,
    isAdminUser,
    isSuperAdminUser,
    isStudentOrParentUser,
    normalizeRole,
    bnToEnDigits,
    escapeRegex,
    buildStudentIdQuery,
    resolveAuthorizedStudents,
    sanitizeYear,
    hashUserPassword,
    verifyUserPassword,
    getClientBaseUrl,
  };
}

module.exports = {
  sanitizeYear,
  bnToEnDigits,
  normalizeRole,
  escapeRegex,
  buildStudentIdQuery,
  isAdminUser,
  isSuperAdminUser,
  isStudentOrParentUser,
  hashUserPassword,
  verifyUserPassword,
  getClientBaseUrl,
  createAuthHelpers,
};
