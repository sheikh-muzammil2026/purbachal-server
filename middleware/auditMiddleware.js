const {
  sanitizeValue,
  computeFieldDiff,
  buildIdLookup,
  buildTargetSummary,
  resolveRouteAuditMeta,
} = require("../utils/auditLogger");

/**
 * Global Express CRUD Audit Middleware
 * Automatically records every successful CREATE, UPDATE, and DELETE operation
 * across all platform API modules into `audit_logs` with Actor, Module, Target,
 * Before & After changed fields diff, and Timestamp.
 */
function createAuditMiddleware(database, collections, authHelpers) {
  const auditLogsCollection =
    collections.auditLogsCollection || database.collection("audit_logs");
  const { getAuthUser } = authHelpers;

  return async function auditMiddleware(req, res, next) {
    const meta = resolveRouteAuditMeta(
      req.method,
      req.originalUrl || req.path,
      req.body,
      req.query,
    );

    if (!meta) {
      return next();
    }

    // 1. Capture Actor & Before-state snapshot prior to executing the route handler
    let actor = null;
    let beforeDoc = null;
    try {
      actor = await getAuthUser(req);
    } catch (_) {}

    if (meta.collection && meta.lookupFilter && meta.action !== "CREATE") {
      try {
        beforeDoc = await database
          .collection(meta.collection)
          .findOne(meta.lookupFilter);
      } catch (_) {}
    }

    // Also check upsert routes (POST with lookupFilter) to detect CREATE vs UPDATE accurately
    if (meta.collection && meta.lookupFilter && meta.action === "CREATE") {
      try {
        const existing = await database
          .collection(meta.collection)
          .findOne(meta.lookupFilter);
        if (existing) {
          beforeDoc = existing;
          meta.action = "UPDATE";
        }
      } catch (_) {}
    }

    const requestBodySnapshot = sanitizeValue(req.body || {});

    // 2. Intercept res.json to capture response payload & write audit log on 2xx success
    const originalJson = res.json.bind(res);
    let capturedResponseBody = null;

    res.json = function interceptedJson(body) {
      capturedResponseBody = body;
      return originalJson(body);
    };

    res.on("finish", async () => {
      try {
        if (res.statusCode < 200 || res.statusCode >= 400) return;
        if (capturedResponseBody && capturedResponseBody.success === false) return;

        // Re-resolve actor if route populated req.authUser
        const resolvedActor = req.authUser || actor;
        const actorInfo = {
          userId: resolvedActor?.id ? String(resolvedActor.id) : "",
          name:
            resolvedActor?.name ||
            req.headers["x-user-email"] ||
            "System / Guest",
          email:
            resolvedActor?.email ||
            String(req.headers["x-user-email"] || "").trim() ||
            "",
          role:
            resolvedActor?.role ||
            String(req.headers["x-user-role"] || "guest").toLowerCase(),
        };

        // Determine final targetId from response, route meta, or beforeDoc
        const insertedOrReturnedId =
          capturedResponseBody?.insertedId ||
          capturedResponseBody?.data?._id ||
          capturedResponseBody?.notice?._id ||
          capturedResponseBody?.voucher?._id ||
          capturedResponseBody?.account?.id ||
          capturedResponseBody?.studentId ||
          meta.targetId ||
          (beforeDoc?._id ? String(beforeDoc._id) : "");

        const targetIdStr = insertedOrReturnedId
          ? String(insertedOrReturnedId)
          : "";

        // Fetch live afterDoc for CREATE/UPDATE when possible
        let afterDoc = null;
        if (meta.action !== "DELETE") {
          const afterLookup =
            meta.lookupFilter ||
            (targetIdStr ? buildIdLookup(targetIdStr) : null);

          if (meta.collection && afterLookup) {
            try {
              afterDoc = await database
                .collection(meta.collection)
                .findOne(afterLookup);
            } catch (_) {}
          }

          if (!afterDoc) {
            afterDoc =
              capturedResponseBody?.notice ||
              capturedResponseBody?.voucher ||
              capturedResponseBody?.data ||
              requestBodySnapshot;
          }
        }

        const sanitizedBefore = beforeDoc ? sanitizeValue(beforeDoc) : null;
        const sanitizedAfter = afterDoc ? sanitizeValue(afterDoc) : null;

        let effectiveAction = meta.action;
        if (effectiveAction === "UPDATE" && !sanitizedBefore && req.method === "POST") {
          effectiveAction = "CREATE";
        }

        const changedFields =
          effectiveAction === "UPDATE"
            ? computeFieldDiff(
                sanitizedBefore || {},
                sanitizedAfter || requestBodySnapshot,
              )
            : effectiveAction === "CREATE"
              ? Object.entries(requestBodySnapshot || {})
                  .slice(0, 20)
                  .map(([field, val]) => ({ field, before: null, after: val }))
              : [];

        const targetSummary = buildTargetSummary(
          meta.module,
          afterDoc || beforeDoc,
          requestBodySnapshot,
          targetIdStr,
        );

        const clientIp =
          (req.headers["x-forwarded-for"] || "")
            .toString()
            .split(",")[0]
            .trim() ||
          req.socket?.remoteAddress ||
          "";

        await auditLogsCollection.insertOne({
          actor: actorInfo,
          action: effectiveAction,
          module: meta.module,
          collection: meta.collection,
          targetId: targetIdStr,
          targetSummary,
          before: sanitizedBefore,
          after: sanitizedAfter,
          changedFields,
          httpMethod: req.method,
          endpoint: String(req.originalUrl || req.path).split("?")[0],
          ip: clientIp,
          timestamp: new Date(),
        });
      } catch (auditErr) {
        console.error("Audit log write warning:", auditErr?.message || auditErr);
      }
    });

    return next();
  };
}

module.exports = { createAuditMiddleware };
