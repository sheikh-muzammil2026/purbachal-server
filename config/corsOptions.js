const institutionConfig = require("./institutionConfig");

const allowedOrigins = institutionConfig.cors.allowedOrigins;
const allowedDomainSuffixes = institutionConfig.cors.allowedDomainSuffixes;

const isOriginAllowed = (origin) => {
  if (!origin) return true;
  const cleanOrigin = origin.replace(/\/$/, "");
  return (
    allowedOrigins.includes(cleanOrigin) ||
    allowedDomainSuffixes.some((suffix) => cleanOrigin.endsWith(suffix))
  );
};

const corsOptions = {
  origin: function (origin, callback) {
    if (!origin) {
      return callback(null, true);
    }
    if (isOriginAllowed(origin)) {
      callback(null, true);
    } else {
      callback(null, false);
    }
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "x-user-email",
    "x-user-role",
    "Accept",
    "Origin",
    "Cache-Control",
    "Pragma",
    "X-CSRF-Token",
  ],
  optionsSuccessStatus: 204,
};

const handlePreflight = (req, res, next) => {
  if (req.method === "OPTIONS") {
    const origin = req.headers.origin;
    if (origin && isOriginAllowed(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, PUT, PATCH, DELETE, OPTIONS"
      );
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, X-Requested-With, x-user-email, x-user-role, Accept, Origin, Cache-Control, Pragma, X-CSRF-Token"
      );
    }
    return res.sendStatus(204);
  }
  next();
};

module.exports = {
  allowedOrigins,
  isOriginAllowed,
  corsOptions,
  handlePreflight,
};
