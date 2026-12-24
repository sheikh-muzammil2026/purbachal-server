const { ObjectId } = require("mongodb");
const institutionConfig = require("../config/institutionConfig");

/**
 * Ensures a student has a linked Better Auth portal account (`user` + `account` credential)
 * with initial default password equal to their canonical `studentId` (scrypt-hashed).
 */
async function ensureStudentPortalAccount({
  student,
  collections,
  helpers,
  role = "student",
  forceResetPasswordToDefault = false,
}) {
  const { usersCollection, accountsCollection } = collections || {};
  const { hashUserPassword, bnToEnDigits, escapeRegex } = helpers || {};

  if (!student || !usersCollection || !accountsCollection || !hashUserPassword) {
    return null;
  }

  const canonicalSid = bnToEnDigits(String(student.studentId || "").trim());
  if (!canonicalSid || canonicalSid.toLowerCase() === "pending") {
    return null;
  }

  const now = new Date();
  const allowedRole =
    String(role || "student").toLowerCase() === "parent" ? "parent" : "student";
  const studentMongoId = student._id ? String(student._id) : "";
  const displayName =
    student.studentNameBangla ||
    student.studentNameEnglish ||
    `শিক্ষার্থী ${canonicalSid}`;

  const stripped = canonicalSid.replace(/^0+/, "");
  const idOrClauses = [
    { studentId: canonicalSid },
    { linkedStudentIds: canonicalSid },
  ];
  if (studentMongoId) {
    idOrClauses.push({ studentMongoId });
  }
  if (stripped && /^\d+$/.test(stripped)) {
    const leadingZeroRegex = new RegExp(`^0*${stripped}$`);
    idOrClauses.push(
      { studentId: { $regex: leadingZeroRegex } },
      { linkedStudentIds: { $regex: leadingZeroRegex } },
    );
  }

  // 1. Find existing linked user
  let user = await usersCollection.findOne({ $or: idOrClauses });

  // 2. Fallback: find existing student/parent user by guardian email
  const candidateEmails = [
    student.fatherEmail,
    student.motherEmail,
    student.guardianEmail,
    student.email,
  ]
    .map((e) => String(e || "").trim().toLowerCase())
    .filter((e) => e && e.includes("@"));

  if (!user && candidateEmails.length > 0) {
    user = await usersCollection.findOne({
      email: {
        $in: candidateEmails.map(
          (em) => new RegExp(`^${escapeRegex(em)}$`, "i"),
        ),
      },
      role: { $in: ["student", "parent"] },
    });
  }

  let createdUser = false;

  if (user) {
    const prevLinked = Array.isArray(user.linkedStudentIds)
      ? user.linkedStudentIds
      : [];
    const nextLinked = prevLinked.includes(canonicalSid)
      ? prevLinked
      : [canonicalSid, ...prevLinked];

    const setPatch = {
      studentId: user.studentId || canonicalSid,
      studentMongoId: user.studentMongoId || studentMongoId,
      linkedStudentIds: nextLinked,
      updatedAt: now,
    };
    if (forceResetPasswordToDefault) {
      setPatch.mustChangePassword = true;
    }

    await usersCollection.updateOne({ _id: user._id }, { $set: setPatch });
    user = { ...user, ...setPatch };
  } else {
    // Choose a non-conflicting email (prefer guardian email only if unused)
    const portalEmailDomain =
      institutionConfig.contacts?.portalEmailDomain ||
      `portal.${institutionConfig.dbName}.local`;
    let chosenEmail = `student.${canonicalSid}@${portalEmailDomain}`;
    for (const candidate of candidateEmails) {
      const conflict = await usersCollection.findOne({
        email: { $regex: new RegExp(`^${escapeRegex(candidate)}$`, "i") },
      });
      if (!conflict) {
        chosenEmail = candidate;
        break;
      }
    }

    // Ensure fallback synthetic email is also unique
    const syntheticConflict = await usersCollection.findOne({
      email: { $regex: new RegExp(`^${escapeRegex(chosenEmail)}$`, "i") },
    });
    if (syntheticConflict) {
      chosenEmail = `student.${canonicalSid}.${Date.now().toString(36)}@${portalEmailDomain}`;
    }

    const newUserDoc = {
      name: displayName,
      email: chosenEmail,
      emailVerified: true,
      image: student.studentImage || "",
      role: allowedRole,
      permissions: [],
      status: "active",
      isBanned: false,
      studentId: canonicalSid,
      studentMongoId,
      linkedStudentIds: [canonicalSid],
      mustChangePassword: true,
      createdAt: now,
      updatedAt: now,
    };

    const insertRes = await usersCollection.insertOne(newUserDoc);
    user = { _id: insertRes.insertedId, ...newUserDoc };
    createdUser = true;
  }

  // 3. Check credential account & ensure default password hash when missing or reset requested
  const accountLookup = {
    $or: [
      { userId: user._id, providerId: "credential" },
      { userId: String(user._id), providerId: "credential" },
    ],
  };
  if (ObjectId.isValid(String(user._id))) {
    try {
      accountLookup.$or.push({
        userId: new ObjectId(String(user._id)),
        providerId: "credential",
      });
    } catch (_) {}
  }

  const existingAccount = await accountsCollection.findOne(accountLookup);
  let passwordSetToDefault = false;

  if (forceResetPasswordToDefault || !existingAccount || !existingAccount.password) {
    const hashedDefault = await hashUserPassword(canonicalSid);
    if (existingAccount) {
      await accountsCollection.updateOne(
        { _id: existingAccount._id },
        {
          $set: {
            password: hashedDefault,
            updatedAt: now,
          },
        },
      );
    } else {
      await accountsCollection.insertOne({
        userId: user._id,
        accountId: String(user._id),
        providerId: "credential",
        password: hashedDefault,
        createdAt: now,
        updatedAt: now,
      });
    }
    await usersCollection.updateOne(
      { _id: user._id },
      { $set: { mustChangePassword: true, updatedAt: now } },
    );
    user.mustChangePassword = true;
    passwordSetToDefault = true;
  }

  return {
    user,
    createdUser,
    passwordSetToDefault,
    defaultPassword: canonicalSid,
    mustChangePassword: Boolean(user.mustChangePassword),
  };
}

module.exports = {
  ensureStudentPortalAccount,
};
