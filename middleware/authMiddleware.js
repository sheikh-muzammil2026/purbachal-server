const {
  isAdminUser,
  isSuperAdminUser,
  isStudentOrParentUser,
} = require("../utils/authHelpers");

/**
 * Middleware factory to require any authenticated user
 */
const requireAuth = (getAuthUser) => {
  return async (req, res, next) => {
    try {
      const user = await getAuthUser(req);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অননুমোদিত অনুরোধ। অনুগ্রহ করে লগইন করুন।",
        });
      }
      if (user.isBanned) {
        return res.status(403).json({
          success: false,
          message: "আপনার অ্যাকাউন্টটি স্থগিত করা হয়েছে।",
        });
      }
      req.authUser = user;
      next();
    } catch (err) {
      res.status(500).json({
        success: false,
        message: "অথেনটিকেশন যাচাইয়ে সমস্যা হয়েছে।",
        error: err.message,
      });
    }
  };
};

/**
 * Middleware factory to require Super Admin role exclusively
 */
const requireSuperAdmin = (getAuthUser) => {
  return async (req, res, next) => {
    try {
      const user = await getAuthUser(req);
      if (!isSuperAdminUser(user)) {
        return res.status(403).json({
          success: false,
          message:
            "অননুমোদিত অনুরোধ। শুধুমাত্র সুপার অ্যাডমিন এই তথ্য দেখতে বা পরিচালনা করতে পারেন।",
        });
      }
      req.authUser = user;
      next();
    } catch (err) {
      res.status(500).json({
        success: false,
        message: "অথেনটিকেশন যাচাইয়ে সমস্যা হয়েছে।",
        error: err.message,
      });
    }
  };
};

/**
 * Middleware factory to require Admin or Super Admin role
 */
const requireAdmin = (getAuthUser) => {
  return async (req, res, next) => {
    try {
      const user = await getAuthUser(req);
      if (!isAdminUser(user)) {
        return res.status(403).json({
          success: false,
          message:
            "অননুমোদিত অনুরোধ। শুধুমাত্র অ্যাডমিন এই কাজটি সম্পন্ন করতে পারেন।",
        });
      }
      req.authUser = user;
      next();
    } catch (err) {
      res.status(500).json({
        success: false,
        message: "অথেনটিকেশন যাচাইয়ে সমস্যা হয়েছে।",
        error: err.message,
      });
    }
  };
};

/**
 * Middleware factory for Student/Parent portal endpoints (Admins also allowed for support)
 */
const requireStudentOrParent = (getAuthUser) => {
  return async (req, res, next) => {
    try {
      const user = await getAuthUser(req);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অননুমোদিত অনুরোধ। অনুগ্রহ করে লগইন করুন।",
        });
      }
      if (user.isBanned) {
        return res.status(403).json({
          success: false,
          message: "আপনার অ্যাকাউন্টটি স্থগিত করা হয়েছে।",
        });
      }
      if (!isStudentOrParentUser(user) && !isAdminUser(user)) {
        return res.status(403).json({
          success: false,
          message: "এই পোর্টালে প্রবেশের অনুমতি আপনার নেই।",
        });
      }
      req.authUser = user;
      next();
    } catch (err) {
      res.status(500).json({
        success: false,
        message: "অথেনটিকেশন যাচাইয়ে সমস্যা হয়েছে।",
        error: err.message,
      });
    }
  };
};

/**
 * Middleware factory to require specific roles or granted permissions (admins always allowed)
 */
const requireRolesOrPermissions = (
  getAuthUser,
  { roles = [], permissions = [] } = {},
) => {
  const normalizedRoles = roles.map((r) => String(r).toLowerCase());
  const normalizedPerms = permissions.map((p) => String(p).toLowerCase());

  return async (req, res, next) => {
    try {
      const user = await getAuthUser(req);
      if (!user) {
        return res.status(401).json({
          success: false,
          message: "অননুমোদিত অনুরোধ। অনুগ্রহ করে লগইন করুন।",
        });
      }
      if (isAdminUser(user)) {
        req.authUser = user;
        return next();
      }
      const userRole = String(user.role || "").toLowerCase();
      const userPerms = Array.isArray(user.permissions)
        ? user.permissions.map((p) => String(p).toLowerCase())
        : [];

      const hasRole = normalizedRoles.includes(userRole);
      const hasPerm = normalizedPerms.some((p) => userPerms.includes(p));

      if (!hasRole && !hasPerm) {
        return res.status(403).json({
          success: false,
          message: "এই কাজটি করার জন্য আপনার পর্যাপ্ত অনুমতি নেই।",
        });
      }

      req.authUser = user;
      next();
    } catch (err) {
      res.status(500).json({
        success: false,
        message: "অনুমতি যাচাইয়ে সমস্যা হয়েছে।",
        error: err.message,
      });
    }
  };
};

module.exports = {
  requireAuth,
  requireSuperAdmin,
  requireAdmin,
  requireStudentOrParent,
  requireRolesOrPermissions,
};
