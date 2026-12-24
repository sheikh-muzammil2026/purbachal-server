const noticesRoutes = require("../notices");

/**
 * Notice & Ticker Routes Wrapper
 */
function noticeRoutes(app, database, authHelpers = {}) {
  return noticesRoutes(app, database, authHelpers);
}

module.exports = noticeRoutes;
