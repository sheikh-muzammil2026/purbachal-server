const express = require("express");
const crypto = require("node:crypto");
const {
  sendPasswordResetEmail,
  sendPasswordChangedNotification,
} = require("../mailer");
const { ensureStudentPortalAccount } = require("../utils/studentAccountHelper");

function authRoutes(collections, helpers, database) {
  const router = express.Router();
  const {
    usersCollection,
    accountsCollection,
    verificationTokensCollection,
    studentsCollection,
  } = collections;
  const {
    hashUserPassword,
    getClientBaseUrl,
    bnToEnDigits,
    escapeRegex,
    buildStudentIdQuery,
  } = helpers;

  /**
   * ০০. সার্ভার-সাইড লগআউট ও MongoDB সেশন ইনভ্যালিডেশন API
   * Endpoint: POST /api/auth/logout
   */
  router.post("/api/auth/logout", async (req, res) => {
    try {
      const rawCookieHeader = String(req.headers.cookie || "");
      const cookieMap = {};
      for (const pair of rawCookieHeader.split(";")) {
        const idx = pair.indexOf("=");
        if (idx > 0) {
          const k = pair.slice(0, idx).trim();
          const v = pair.slice(idx + 1).trim();
          cookieMap[k] = v;
        }
      }

      const rawToken =
        req.body?.sessionToken ||
        cookieMap["__Secure-better-auth.session_token"] ||
        cookieMap["better-auth.session_token"] ||
        "";

      if (rawToken && database) {
        const decoded = (() => {
          try {
            return decodeURIComponent(String(rawToken));
          } catch {
            return String(rawToken);
          }
        })();
        const unsignedToken = decoded.split(".")[0];
        const candidates = Array.from(
          new Set([String(rawToken), decoded, unsignedToken].filter(Boolean)),
        );
        if (candidates.length > 0) {
          await database
            .collection("session")
            .deleteMany({ token: { $in: candidates } })
            .catch(() => {});
        }
      }

      const isSecure =
        req.secure ||
        String(req.headers["x-forwarded-proto"] || "")
          .split(",")[0]
          .trim()
          .toLowerCase() === "https";

      const cookieNames = [
        "better-auth.session_token",
        "__Secure-better-auth.session_token",
        "better-auth.session_data",
        "__Secure-better-auth.session_data",
        "better-auth.dont_remember",
        "__Secure-better-auth.dont_remember",
      ];

      for (const name of cookieNames) {
        res.clearCookie(name, {
          path: "/",
          httpOnly: true,
          sameSite: "lax",
          secure: name.startsWith("__Secure-") || isSecure,
        });
      }

      res.setHeader(
        "Cache-Control",
        "no-store, no-cache, must-revalidate, proxy-revalidate",
      );
      return res.json({
        success: true,
        message: "সফলভাবে লগআউট সম্পন্ন হয়েছে।",
      });
    } catch (error) {
      console.error("Backend logout error:", error);
      return res.status(500).json({
        success: false,
        message: "লগআউট করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ০. শিক্ষার্থী আইডি (Student ID) থেকে Better-Auth অ্যাকাউন্ট রিজলভ API
   * Endpoint: POST /api/auth/resolve-student-account
   */
  router.post("/api/auth/resolve-student-account", async (req, res) => {
    try {
      const rawId = req.body?.studentId || req.body?.identifier || "";
      const rawPassword = String(req.body?.password || "");
      const cleanId = bnToEnDigits(String(rawId).trim());

      if (!cleanId) {
        return res.status(400).json({
          success: false,
          message: "সঠিক শিক্ষার্থী আইডি প্রদান করুন।",
        });
      }

      const stripped = cleanId.replace(/^0+/, "");
      const idOrClauses = [
        { studentId: cleanId },
        { linkedStudentIds: cleanId },
      ];
      if (stripped && /^\d+$/.test(stripped)) {
        const leadingZeroRegex = new RegExp(`^0*${stripped}$`);
        idOrClauses.push(
          { studentId: { $regex: leadingZeroRegex } },
          { linkedStudentIds: { $regex: leadingZeroRegex } },
        );
      }

      // ১. সরাসরি Better-Auth `user` কালেকশনে লিংকড অ্যাকাউন্ট খোঁজা
      let user = await usersCollection.findOne({ $or: idOrClauses });

      // ২. `students` কালেকশন থেকে শিক্ষার্থী খোঁজা
      let student = null;
      if (studentsCollection) {
        const studentQuery = buildStudentIdQuery(cleanId);
        if (studentQuery) {
          student = await studentsCollection.findOne({
            $and: [{ status: { $ne: "Deleted" } }, studentQuery],
          });
        }
      }

      if (!user && student) {
        const candidateEmails = [
          student.fatherEmail,
          student.motherEmail,
          student.guardianEmail,
          student.email,
        ]
          .map((e) => String(e || "").trim().toLowerCase())
          .filter((e) => e && e.includes("@"));

        if (candidateEmails.length > 0) {
          user = await usersCollection.findOne({
            email: {
              $in: candidateEmails.map(
                (em) => new RegExp(`^${escapeRegex(em)}$`, "i"),
              ),
            },
            role: { $in: ["student", "parent"] },
          });

          // ম্যাচ পাওয়া গেলে ভবিষ্যতের জন্য studentId অটো-লিংক সংরক্ষণ
          if (user && student.studentId) {
            const canonicalSid = bnToEnDigits(String(student.studentId).trim());
            const existingLinked = Array.isArray(user.linkedStudentIds)
              ? user.linkedStudentIds
              : [];
            const nextLinked = existingLinked.includes(canonicalSid)
              ? existingLinked
              : [canonicalSid, ...existingLinked];

            await usersCollection
              .updateOne(
                { _id: user._id },
                {
                  $set: {
                    studentId: user.studentId || canonicalSid,
                    studentMongoId: user.studentMongoId || String(student._id),
                    linkedStudentIds: nextLinked,
                    updatedAt: new Date(),
                  },
                },
              )
              .catch(() => {});
          }
        }
      }

      // ৩. যদি শিক্ষার্থী রেকর্ড থাকে কিন্তু এখনো পোর্টাল ইউজার বা পাসওয়ার্ড হ্যাশ না থাকে:
      // প্রথমবার লগইনে password === studentId দিলে অটো-প্রভিশন ও হ্যাশ সংরক্ষণ করা হবে
      const canonicalStudentId = student?.studentId
        ? bnToEnDigits(String(student.studentId).trim())
        : cleanId;

      let existingCredential = null;
      if (user && accountsCollection) {
        existingCredential = await accountsCollection.findOne({
          $or: [
            { userId: user._id, providerId: "credential" },
            { userId: String(user._id), providerId: "credential" },
          ],
        });
      }

      const needsInitialPasswordBootstrap =
        Boolean(student) && (!user || !existingCredential || !existingCredential.password);

      if (needsInitialPasswordBootstrap) {
        const normalizedSubmittedPassword = bnToEnDigits(rawPassword.trim());
        const matchesDefaultStudentId =
          normalizedSubmittedPassword &&
          (normalizedSubmittedPassword === canonicalStudentId ||
            normalizedSubmittedPassword.replace(/^0+/, "") ===
              canonicalStudentId.replace(/^0+/, ""));

        if (!matchesDefaultStudentId) {
          return res.status(401).json({
            success: false,
            message:
              "ভুল শিক্ষার্থী আইডি বা পাসওয়ার্ড। প্রথমবার লগইনের জন্য শিক্ষার্থী আইডি-ই ডিফল্ট পাসওয়ার্ড।",
          });
        }

        const provisioned = await ensureStudentPortalAccount({
          student,
          collections,
          helpers,
          role: user?.role || "student",
          forceResetPasswordToDefault: true,
        });

        if (provisioned?.user) {
          user = provisioned.user;
        }
      }

      if (!user || !user.email) {
        return res.status(404).json({
          success: false,
          message:
            "এই শিক্ষার্থী আইডির সাথে কোনো পোর্টাল অ্যাকাউন্ট যুক্ত নেই। অনুগ্রহ করে মাদরাসা অফিসে যোগাযোগ করুন।",
        });
      }

      if (user.isBanned || user.status === "banned") {
        return res.status(403).json({
          success: false,
          message: "আপনার অ্যাকাউন্টটি স্থগিত করা হয়েছে।",
        });
      }

      return res.json({
        success: true,
        email: user.email,
        userId: String(user._id),
        role: String(user.role || "student").toLowerCase(),
        studentId: user.studentId || student?.studentId || cleanId,
        studentMongoId: user.studentMongoId || (student?._id ? String(student._id) : ""),
        mustChangePassword: Boolean(user.mustChangePassword),
        canonicalDefaultPassword: canonicalStudentId,
      });
    } catch (error) {
      console.error("Resolve student login error:", error);
      return res.status(500).json({
        success: false,
        message: "শিক্ষার্থী আইডি যাচাই করতে সমস্যা হয়েছে।",
      });
    }
  });

  /**
   * ৫. পাসওয়ার্ড ভুলে গেছেন? রিসেট রিকোয়েস্ট API
   * Endpoint: POST /api/auth/forgot-password
   */
  router.post("/api/auth/forgot-password", async (req, res) => {
    try {
      const { email } = req.body;

      if (!email || !String(email).includes("@")) {
        return res.status(400).json({
          success: false,
          message: "একটি বৈধ নিবন্ধিত ইমেইল ঠিকানা প্রদান করুন।",
        });
      }

      const cleanEmail = String(email).trim().toLowerCase();
      const user = await usersCollection.findOne({
        email: { $regex: new RegExp(`^${cleanEmail}$`, "i") },
      });

      // সুরক্ষার খাতিরে ইউজার না থাকলেও জেনেরিক রেসপন্স দেওয়া ভালো
      if (!user) {
        return res.json({
          success: true,
          message:
            "যদি এই ইমেইলটি আমাদের সিস্টেমে নিবন্ধিত থাকে, তবে একটি পাসওয়ার্ড রিসেট লিংক পাঠানো হয়েছে।",
        });
      }

      const token = crypto.randomBytes(32).toString("hex");
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

      await verificationTokensCollection.deleteMany({
        userId: user._id,
        type: "password_reset",
      });

      await verificationTokensCollection.insertOne({
        token,
        userId: user._id,
        type: "password_reset",
        email: user.email,
        expiresAt,
        createdAt: new Date(),
      });

      const baseUrl = getClientBaseUrl(req);
      const resetUrl = `${baseUrl}/reset-password?token=${token}`;

      await sendPasswordResetEmail({
        to: user.email,
        name: user.name,
        resetUrl,
      });

      res.json({
        success: true,
        message:
          "আপনার ইমেইলে একটি পাসওয়ার্ড রিসেট লিংক পাঠানো হয়েছে। অনুগ্রহ করে ইনবক্স চেক করুন।",
        resetUrl:
          process.env.NODE_ENV === "development" ? resetUrl : undefined,
      });
    } catch (error) {
      console.error("Forgot password API error:", error);
      res.status(500).json({
        success: false,
        message: "পাসওয়ার্ড রিসেট লিংক পাঠাতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  /**
   * ৬. নতুন পাসওয়ার্ড নির্ধারণ (রিসেট এক্সিকিউশন) API
   * Endpoint: POST /api/auth/reset-password
   */
  router.post("/api/auth/reset-password", async (req, res) => {
    try {
      const { token, newPassword } = req.body;

      if (!token || !newPassword) {
        return res.status(400).json({
          success: false,
          message: "টোকেন এবং নতুন পাসওয়ার্ড উভয়ই আবশ্যক।",
        });
      }

      if (newPassword.length < 6) {
        return res.status(400).json({
          success: false,
          message: "নতুন পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে।",
        });
      }

      const tokenDoc = await verificationTokensCollection.findOne({
        token,
        type: "password_reset",
      });

      if (!tokenDoc) {
        return res.status(400).json({
          success: false,
          message:
            "পাসওয়ার্ড রিসেট লিংকটি অবৈধ অথবা ইতোমধ্যে ব্যবহৃত হয়েছে।",
        });
      }

      if (new Date() > new Date(tokenDoc.expiresAt)) {
        await verificationTokensCollection.deleteOne({ _id: tokenDoc._id });
        return res.status(400).json({
          success: false,
          message:
            "পাসওয়ার্ড রিসেট লিংকের মেয়াদ শেষ হয়ে গেছে। পুনরায় অনুরোধ করুন।",
        });
      }

      const hashedPassword = await hashUserPassword(newPassword);

      // অ্যাকাউন্ট কালেকশনে পাসওয়ার্ড আপডেট
      const updateResult = await accountsCollection.updateOne(
        {
          $or: [
            { userId: tokenDoc.userId, providerId: "credential" },
            { userId: String(tokenDoc.userId), providerId: "credential" },
          ],
        },
        {
          $set: {
            password: hashedPassword,
            updatedAt: new Date(),
          },
        },
      );

      // যদি অ্যাকাউন্ট কালেকশনে এখনও কোনো রেকর্ড না থাকে, তবে নতুন ক্রেডেনশিয়াল অ্যাকাউন্ট তৈরি করা
      if (updateResult.matchedCount === 0) {
        await accountsCollection.insertOne({
          userId: tokenDoc.userId,
          accountId: String(tokenDoc.userId),
          providerId: "credential",
          password: hashedPassword,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }

      // ব্যবহৃত টোকেন মুছে ফেলা
      await verificationTokensCollection.deleteOne({ _id: tokenDoc._id });

      // ইউজারকে সতর্কবার্তা নোটিফিকেশন প্রেরণ
      const user = await usersCollection.findOne({ _id: tokenDoc.userId });
      if (user) {
        sendPasswordChangedNotification({
          to: user.email,
          name: user.name,
        }).catch((e) => console.error("Notification email error:", e));
      }

      res.json({
        success: true,
        message:
          "পাসওয়ার্ড সফলভাবে পরিবর্তন করা হয়েছে! এখন নতুন পাসওয়ার্ড দিয়ে লগইন করুন।",
      });
    } catch (error) {
      console.error("Reset password API error:", error);
      res.status(500).json({
        success: false,
        message: "পাসওয়ার্ড রিসেট করতে সমস্যা হয়েছে।",
        error: error.message,
      });
    }
  });

  return router;
}

module.exports = authRoutes;
