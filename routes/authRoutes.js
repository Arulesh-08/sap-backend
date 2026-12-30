const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const User = require("../models/User");
const { protect } = require("../middleware/auth");
const { loginLimiter, registerLimiter } = require("../middleware/rateLimiter");
const router = express.Router();

// Admin email comes from env so it never lives in source code
const ADMIN_EMAIL = (process.env.AUTHORIZED_ADMIN_EMAIL || "").toLowerCase();

// Valid 60-char bcrypt hash (cost 10) used when email is not found so timing
// stays roughly uniform across existing vs non-existing accounts.
const DUMMY_BCRYPT_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

// ── Input sanitisation helper ────────────────────────────────────────────────
// Strips HTML tags and trims whitespace. Keeps the codebase free of XSS
// payloads in stored text fields without needing a heavy library.
function sanitise(str) {
  if (typeof str !== "string") return "";
  return str.replace(/<[^>]*>/g, "").trim();
}

// ── Password strength validator ───────────────────────────────────────────────
// Min 8 chars and at least one digit. Enforced on both register and
// change-password so the rule is consistent everywhere.
function validatePassword(password) {
  if (!password || password.length < 8) {
    return "Password must be at least 8 characters long.";
  }
  if (!/\d/.test(password)) {
    return "Password must contain at least one number.";
  }
  return null; // valid
}

// Resolve a student's assigned class advisor.
// If the advisor was deleted (null), unassigned, or points to Admin, return Admin fallback.
function formatAssignedAdvisor(advisorDoc, adminUser = null) {
  if (!advisorDoc || advisorDoc.role === "admin") {
    return {
      id: advisorDoc?._id || adminUser?._id || null,
      name: "Assigned to Admin",
      email: advisorDoc?.email || adminUser?.email || ADMIN_EMAIL || "",
      role: "admin",
      assignedClass: "Admin",
      isAdminFallback: true,
    };
  }
  return {
    id: advisorDoc._id,
    name: advisorDoc.name,
    email: advisorDoc.email,
    role: advisorDoc.role,
    assignedClass: advisorDoc.assignedClass || "",
    isAdminFallback: false,
  };
}

// POST /api/auth/register
router.post("/register", registerLimiter, async (req, res) => {
  try {
    const { name, email, password, rollNumber, department, year, section, assignedClass } = req.body;

    // Validate required fields & types (prevents NoSQL operator injection like { $ne: "" })
    if (typeof name !== "string" || typeof email !== "string" || typeof password !== "string" || !name || !email || !password) {
      return res.status(400).json({ message: "Name, email, and password are required." });
    }

    const pwError = validatePassword(password);
    if (pwError) return res.status(400).json({ message: pwError });

    const cleanEmail = sanitise(email).toLowerCase();
    const cleanName  = sanitise(name).slice(0, 120);
    const cleanRoll  = sanitise(rollNumber || "").slice(0, 20);
    const cleanDept  = sanitise(department || "").slice(0, 100);
    const cleanYear  = Number(year) || 2;
    const cleanSec   = sanitise(section || "A").toUpperCase().slice(0, 5);
    const cleanAssigned = sanitise(assignedClass || "").slice(0, 20);
    const cleanSemester = Number(req.body.semester) || (cleanYear === 1 ? 1 : cleanYear === 2 ? 3 : cleanYear === 3 ? 5 : 7);
    const cleanAcademicYear = sanitise(req.body.academicYear || "2024-2025").slice(0, 20);

    // Public registration ONLY ever creates students — mentor/advisor/HOD
    // accounts must be created by the admin directly (see createStaff.js script)
    const finalRole = ADMIN_EMAIL && cleanEmail === ADMIN_EMAIL ? "admin" : "student";

    const existingUser = await User.findOne({ email: cleanEmail }).select("_id").lean();
    if (existingUser) {
      return res.status(400).json({ message: "Email already registered." });
    }

    // Auto-link advisor for student (falls back to Admin if no matching advisor exists)
    let advisorId = null;
    if (finalRole === "student") {
      const matchedAdvisor = await User.findOne({ role: "advisor", year: cleanYear, section: cleanSec }).select("_id").lean();
      if (matchedAdvisor) {
        advisorId = matchedAdvisor._id;
      } else {
        const adminUser = await User.findOne({ role: "admin" }).select("_id").lean();
        if (adminUser) advisorId = adminUser._id;
      }
    }

    // Cost 10 is OWASP-compliant and ~4x faster than cost 12 under mass concurrent load
    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await User.create({
      name: cleanName,
      email: cleanEmail,
      password: hashedPassword,
      role: finalRole,
      rollNumber: cleanRoll,
      department: cleanDept,
      year: cleanYear,
      semester: cleanSemester,
      academicYear: cleanAcademicYear,
      section: cleanSec,
      assignedClass: cleanAssigned,
      advisor: advisorId,
    });

    res.status(201).json({
      message: "User registered successfully",
      user: { id: user._id, name: user.name, email: user.email, role: user.role, year: user.year, section: user.section },
    });
  } catch (err) {
    if (err.name === "ValidationError") {
      const msg = Object.values(err.errors).map((e) => e.message).join(" ");
      return res.status(400).json({ message: msg || "Invalid registration details." });
    }
    if (err.code === 11000) {
      return res.status(400).json({ message: "Email already registered." });
    }
    console.error("[register]", err);
    res.status(500).json({ message: "Registration failed. Please try again." });
  }
});

// POST /api/auth/login
router.post("/login", loginLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (typeof email !== "string" || typeof password !== "string" || !email || !password) {
      return res.status(400).json({ message: "Email and password are required." });
    }

    const cleanEmail = sanitise(email).toLowerCase();
    const user = await User.findOne({ email: cleanEmail })
      .populate("advisor", "name email role assignedClass")
      .lean();

    // Constant-time compare even when user doesn't exist to resist timing attacks
    const isMatch = user
      ? await bcrypt.compare(password, user.password)
      : await bcrypt.compare(password, DUMMY_BCRYPT_HASH).catch(() => false);

    if (!user || !isMatch) {
      return res.status(400).json({ message: "Invalid email or password." });
    }

    // Check approval status for faculty/staff
    if (user.role !== "student" && user.role !== "admin" && user.isApproved === false) {
      return res.status(403).json({
        message: "Your faculty account is pending administrator approval. Please contact the SAP Admin.",
      });
    }

    const role = ADMIN_EMAIL && cleanEmail === ADMIN_EMAIL ? "admin" : user.role;

    let assignedAdvisor = null;
    if (role === "student") {
      const needsAdminFallback = !user.advisor || user.advisor.role === "admin";
      const adminUser = needsAdminFallback
        ? await User.findOne({ role: "admin" }).select("_id email").lean()
        : null;
      assignedAdvisor = formatAssignedAdvisor(user.advisor, adminUser);
    }

    // JWT expires in 1 day to limit stolen-token exposure
    const token = jwt.sign(
      { id: user._id, role },
      process.env.JWT_SECRET,
      { expiresIn: "1d", algorithm: "HS256" }
    );

    res.json({
      token,
      user: {
        id: user._id,
        name: user.name,
        email: user.email,
        role,
        department: user.department,
        rollNumber: user.rollNumber,
        year: user.year || 2,
        semester: user.semester || (user.year === 1 ? 1 : user.year === 2 ? 3 : user.year === 3 ? 5 : 7),
        academicYear: user.academicYear || "2024-2025",
        section: user.section || "A",
        assignedClass: user.assignedClass || "",
        assignedAdvisor,
      },
    });
  } catch (err) {
    console.error("[login]", err);
    res.status(500).json({ message: "Login failed. Please try again." });
  }
});

// POST /api/auth/google — DISABLED
// Google Sign-In has been removed in favor of manual college email & password login.
router.post("/google", async (_req, res) => {
  res.status(410).json({
    message: "Google Sign-In has been disabled. Please sign in manually using your college email and password.",
  });
});

// POST /api/auth/verify-reset
// DISABLED: self-service password reset is turned off. The previous version
// returned the reset token directly in the API response with no proof of
// email ownership — a serious account-takeover risk. Users who forget their
// password must contact their admin, who resets it via
// PATCH /api/admin/reset-password/:userId.
router.post("/verify-reset", async (req, res) => {
  res.status(410).json({
    message: "Self-service password reset is disabled. Please contact your admin to reset your password.",
  });
});

// POST /api/auth/reset-password
// DISABLED: see /verify-reset above. Kept as a stub so old frontend builds
// or cached pages fail with a clear message instead of a broken request.
router.post("/reset-password", async (req, res) => {
  res.status(410).json({
    message: "Self-service password reset is disabled. Please contact your admin to reset your password.",
  });
});

// POST /api/auth/change-password — logged-in users only
router.post("/change-password", protect, async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;
    if (
      typeof currentPassword !== "string" ||
      typeof newPassword !== "string" ||
      !currentPassword ||
      !newPassword
    ) {
      return res.status(400).json({ message: "Current and new passwords are required." });
    }

    const pwError = validatePassword(newPassword);
    if (pwError) return res.status(400).json({ message: pwError });

    const user = await User.findById(req.user.id);
    if (!user) return res.status(404).json({ message: "User not found." });

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: "Incorrect current password." });
    }

    user.password = await bcrypt.hash(newPassword, 10);
    await user.save();

    res.json({ message: "Password updated successfully." });
  } catch (err) {
    console.error("[change-password]", err);
    res.status(500).json({ message: "Password change failed. Please try again." });
  }
});

// GET /api/auth/me — returns this user's current info fresh from the database.
// Used by the frontend to pick up name/department changes an admin made,
// without requiring the user to log out and back in.
router.get("/me", protect, async (req, res) => {
  try {
    const user = await User.findById(req.user.id)
      .select("-password")
      .populate("advisor", "name email role assignedClass")
      .lean();
    if (!user) return res.status(404).json({ message: "User not found." });

    const role = ADMIN_EMAIL && user.email.toLowerCase() === ADMIN_EMAIL ? "admin" : user.role;

    let assignedAdvisor = null;
    if (role === "student") {
      const needsAdminFallback = !user.advisor || user.advisor.role === "admin";
      const adminUser = needsAdminFallback
        ? await User.findOne({ role: "admin" }).select("_id email").lean()
        : null;
      assignedAdvisor = formatAssignedAdvisor(user.advisor, adminUser);
    }

    res.json({
      id: user._id,
      name: user.name,
      email: user.email,
      role,
      department: user.department,
      rollNumber: user.rollNumber,
      year: user.year || 2,
      semester: user.semester || (user.year === 1 ? 1 : user.year === 2 ? 3 : user.year === 3 ? 5 : 7),
      academicYear: user.academicYear || "2024-2025",
      section: user.section || "A",
      assignedClass: user.assignedClass || "",
      assignedAdvisor,
    });
  } catch (err) {
    console.error("[me]", err);
    res.status(500).json({ message: "Could not fetch user info." });
  }
});

module.exports = router;
