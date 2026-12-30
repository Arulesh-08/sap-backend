const crypto = require("crypto");
const rateLimit = require("express-rate-limit");

/**
 * Safely normalize client IP for express-rate-limit v8+.
 * Note: ipKeyGenerator expects an IP *string* (req.ip), NOT the req object.
 */
function getClientIpKey(req) {
  const ip = req.ip || req.socket?.remoteAddress || "unknown";
  return ip === "unknown" ? "unknown" : rateLimit.ipKeyGenerator(ip);
}

/**
 * Safely key an authenticated request by SHA-256 hash of the FULL Bearer token.
 * IMPORTANT: Do NOT slice a JWT prefix (e.g. slice(7, 40)), because every HS256
 * JWT shares the exact same Base64 header ("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"),
 * which would collapse ALL logged-in users into a single shared rate-limit bucket!
 */
function getAuthTokenKey(req) {
  const auth = req.headers && req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (token) {
      const hash = crypto.createHash("sha256").update(token).digest("hex").slice(0, 32);
      return `auth_${hash}`;
    }
  }
  return `ip_${getClientIpKey(req)}`;
}

/**
 * ── Account-based Login Limiter (Tier 1) ──────────────────────────────────
 * Prevents brute-force password guessing against a single user account.
 * Keyed by the normalized email address so that failed attempts by one student
 * will NEVER lock out other students sharing the same campus Wi-Fi or lab IP.
 * - 10 failed attempts per 10 minutes per account.
 * - Successful logins are skipped and do not count toward the limit.
 */
const loginAccountLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, // 10 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    if (req.body && req.body.email) {
      return `acc_${String(req.body.email).toLowerCase().trim()}`;
    }
    return `ip_${getClientIpKey(req)}`;
  },
  message: {
    message:
      "Too many failed login attempts for this account. Please wait a few minutes before trying again.",
  },
});

/**
 * ── Institutional IP Flood Guard (Tier 2) ─────────────────────────────────
 * High threshold of 2,000 failed attempts per 15 minutes per IP ensures that
 * entire lecture halls or computer labs sharing a single campus NAT / proxy IP
 * can log in simultaneously without hitting false-positive lockouts.
 */
const loginIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 2000,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => getClientIpKey(req),
  message: {
    message:
      "Too many failed login attempts from this network. Please try again in a few minutes.",
  },
});

/**
 * Composite Login Limiter middleware:
 * Enforces both per-account brute force protection AND institutional IP guard.
 */
const loginLimiter = (req, res, next) => {
  loginAccountLimiter(req, res, (err) => {
    if (err) return next(err);
    loginIpLimiter(req, res, next);
  });
};

/**
 * ── Register Rate Limiter ─────────────────────────────────────────────────
 * Designed for mass classroom / batch student onboarding on a shared campus IP:
 * - Successful registrations are skipped (`skipSuccessfulRequests: true`), so
 *   hundreds or thousands of students can register at the same time without
 *   being locked out for hours!
 * - Per-email guard blocks repeated failed attempts on the same email.
 * - High IP guard (1,000 failed attempts / 15 min) blocks automated spam.
 */
const registerAccountLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => {
    if (req.body && req.body.email) {
      return `reg_acc_${String(req.body.email).toLowerCase().trim()}`;
    }
    return `reg_ip_${getClientIpKey(req)}`;
  },
  message: {
    message:
      "Too many failed registration attempts for this email. Please check your details and try again in a few minutes.",
  },
});

const registerIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000,
  standardHeaders: true,
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => getClientIpKey(req),
  message: {
    message:
      "Too many failed registration attempts from this network. Please try again in a few minutes.",
  },
});

const registerLimiter = (req, res, next) => {
  registerAccountLimiter(req, res, (err) => {
    if (err) return next(err);
    registerIpLimiter(req, res, next);
  });
};

/**
 * ── High-Capacity Multi-Tier API Limiter ──────────────────────────────────
 * Designed for massive concurrent users across campus networks:
 * - Authenticated users receive 2,000 requests / 15 min keyed by full token hash.
 * - Unauthenticated / public requests receive 10,000 requests / 15 min per IP.
 * Guarantees that hundreds of students submitting and viewing SAP points at
 * the same time will never hit false-positive rate limits.
 */
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: (req) => {
    const auth = req.headers && req.headers.authorization;
    if (auth && auth.startsWith("Bearer ") && auth.slice(7).trim()) {
      return 2000;
    }
    return 10000;
  },
  keyGenerator: (req) => getAuthTokenKey(req),
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please try again in a moment." },
});

/**
 * ── Report / PDF Generation Limiter ───────────────────────────────────────
 * Heavy PDF generation endpoints can exhaust CPU/memory under abuse.
 * Allows 30 PDF/report exports per 5 minutes per authenticated user.
 */
const reportLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => getAuthTokenKey(req),
  message: {
    message: "Too many report export requests. Please wait a minute and try again.",
  },
});

module.exports = {
  loginLimiter,
  loginAccountLimiter,
  loginIpLimiter,
  registerLimiter,
  registerAccountLimiter,
  registerIpLimiter,
  apiLimiter,
  reportLimiter,
};
