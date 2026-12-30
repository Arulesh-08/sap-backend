const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const mongoose = require("mongoose");
const router = express.Router();
const User = require("../models/User");
const StudentPoints = require("../models/StudentPoints");
const { protect, allowRoles } = require("../middleware/auth");

// Strip HTML tags + trim — prevents stored XSS in text fields
function sanitise(str, maxLen = 200) {
  if (typeof str !== "string") return "";
  return str.replace(/<[^>]*>/g, "").trim().slice(0, maxLen);
}

const NEXT_STAGE = {
  mentor: "advisor",
  advisor: "hod",
  hod: "completed",
};

function generateVerificationCode() {
  return `KEC-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

// Normalize advisor display info so deleted/missing advisors always fall back to Admin
function formatAdvisorForAdmin(advisor) {
  if (!advisor || advisor.role === "admin") {
    return {
      name: "Assigned to Admin",
      email: advisor?.email || "",
      assignedClass: "Admin",
      role: "admin",
      isAdminFallback: true,
    };
  }
  return {
    _id: advisor._id,
    name: advisor.name,
    email: advisor.email,
    assignedClass: advisor.assignedClass || "",
    role: advisor.role,
    isAdminFallback: false,
  };
}

// GET /api/admin/users — list every account, optionally filtered by role, year, and section
router.get("/users", protect, allowRoles("admin"), async (req, res) => {
  try {
    const filter = {};
    if (req.query.role) filter.role = req.query.role;
    if (req.query.year) filter.year = Number(req.query.year);
    if (req.query.section) filter.section = req.query.section.toUpperCase();

    const users = await User.find(filter)
      .select("-password")
      .populate("advisor", "name email role assignedClass")
      .sort({ role: 1, rollNumber: 1, createdAt: -1 })
      .lean();

    const normalized = users.map((u) =>
      u.role === "student" ? { ...u, advisor: formatAdvisorForAdmin(u.advisor) } : u
    );
    res.json(normalized);
  } catch (err) {
    console.error("[admin/users]", err);
    res.status(500).json({ message: "Failed to fetch users." });
  }
});

// POST /api/admin/create-user — admin creates a student, mentor, advisor, or hod account directly
router.post("/create-user", protect, allowRoles("admin"), async (req, res) => {
  try {
    const { name, email, password, role, rollNumber, department, year, section, assignedClass } = req.body;

    if (typeof name !== "string" || typeof email !== "string" || typeof password !== "string" || !name || !email || !password) {
      return res.status(400).json({ message: "Name, email, and password are required." });
    }
    if (!["student", "mentor", "advisor", "hod"].includes(role)) {
      return res.status(400).json({
        message: "Cannot create an admin account. Allowed roles: student, mentor, advisor, hod.",
      });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ message: "Password must be at least 8 characters." });
    }

    const cleanEmail = sanitise(email).toLowerCase();
    const cleanName  = sanitise(name).slice(0, 120);
    const cleanRoll  = sanitise(rollNumber || "").slice(0, 20);
    const cleanDept  = sanitise(department || "").slice(0, 100);
    const cleanYear  = Number(year) || 2;
    const cleanSec   = sanitise(section || "A").toUpperCase().slice(0, 5);
    const cleanAssigned = sanitise(assignedClass || "").slice(0, 30);
    const cleanSemester = Number(req.body.semester) || (cleanYear === 1 ? 1 : cleanYear === 2 ? 3 : cleanYear === 3 ? 5 : 7);
    const cleanAcademicYear = sanitise(req.body.academicYear || "2024-2025").slice(0, 20);

    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(400).json({ message: "A user with this email already exists." });
    }

    // Auto-link advisor for student (falls back to Admin if no class advisor exists)
    let advisorId = null;
    if (role === "student") {
      const matchedAdvisor = await User.findOne({ role: "advisor", year: cleanYear, section: cleanSec }).select("_id").lean();
      if (matchedAdvisor) {
        advisorId = matchedAdvisor._id;
      } else {
        const adminUser = await User.findOne({ role: "admin" }).select("_id").lean();
        if (adminUser) advisorId = adminUser._id;
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const user = await User.create({
      name: cleanName,
      email: cleanEmail,
      password: hashedPassword,
      role,
      rollNumber: cleanRoll,
      department: cleanDept,
      year: cleanYear,
      semester: cleanSemester,
      academicYear: cleanAcademicYear,
      section: cleanSec,
      assignedClass: cleanAssigned,
      advisor: advisorId,
      isApproved: true,
    });

    // If a new class advisor is created, auto-assign students of that class
    // who currently have no advisor or are temporarily assigned to Admin.
    let reassignedCount = 0;
    if (role === "advisor") {
      const adminUsers = await User.find({ role: "admin" }).select("_id").lean();
      const adminIds = adminUsers.map((a) => a._id);
      const classStudents = await User.find({
        role: "student",
        year: cleanYear,
        section: cleanSec,
      }).select("_id advisor").lean();
      const activeAdvisors = await User.find({
        role: "advisor",
        _id: { $ne: user._id },
      }).select("_id").lean();
      const activeAdvisorSet = new Set(activeAdvisors.map((a) => String(a._id)));
      const adminIdSet = new Set(adminIds.map((id) => String(id)));

      const studentIdsToAssign = classStudents
        .filter((s) => !s.advisor || adminIdSet.has(String(s.advisor)) || !activeAdvisorSet.has(String(s.advisor)))
        .map((s) => s._id);

      if (studentIdsToAssign.length > 0) {
        const updateRes = await User.updateMany(
          { _id: { $in: studentIdsToAssign } },
          { $set: { advisor: user._id } }
        );
        reassignedCount = updateRes.modifiedCount || 0;
      }
    }

    const message =
      role === "advisor" && reassignedCount > 0
        ? `Advisor created successfully and linked to ${reassignedCount} student(s) in this class.`
        : "User created successfully";

    res.status(201).json({
      message,
      reassignedCount,
      user: { id: user._id, name: user.name, email: user.email, role: user.role, assignedClass: user.assignedClass },
    });
  } catch (err) {
    if (err.name === "ValidationError") {
      const msg = Object.values(err.errors).map((e) => e.message).join(" ");
      return res.status(400).json({ message: msg || "Invalid user details." });
    }
    if (err.code === 11000) {
      return res.status(400).json({ message: "A user with this email already exists." });
    }
    console.error("[admin/create-user]", err);
    res.status(500).json({ message: "Failed to create user." });
  }
});

// PATCH /api/admin/rename/:userId — change a user's display name
router.patch("/rename/:userId", protect, allowRoles("admin"), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    const { name } = req.body;
    if (typeof name !== "string" || !name.trim()) return res.status(400).json({ message: "New name is required." });

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ message: "User not found." });

    user.name = sanitise(name).slice(0, 120);
    await user.save();

    res.json({ message: "Renamed", user: { id: user._id, name: user.name, email: user.email } });
  } catch (err) {
    console.error("[admin/rename]", err);
    res.status(500).json({ message: "Failed to rename user." });
  }
});

// DELETE /api/admin/user/:userId — delete a user account (and their submissions, if a student)
router.delete("/user/:userId", protect, allowRoles("admin"), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ message: "User not found." });

    if (user.role === "admin") {
      return res.status(403).json({ message: "Cannot delete the admin account." });
    }

    let reassignedCount = 0;
    if (user.role === "student") {
      await StudentPoints.deleteOne({ student: user._id });
    } else if (user.role === "advisor") {
      // Reassign all students linked to this deleted advisor to the Admin account
      // so Admin retains direct ownership and students see "Assigned to Admin".
      const adminUser = await User.findOne({ role: "admin" }).select("_id").lean();
      const reassignRes = await User.updateMany(
        { role: "student", advisor: user._id },
        { $set: { advisor: adminUser ? adminUser._id : null } }
      );
      reassignedCount = reassignRes.modifiedCount || 0;
    }

    await User.deleteOne({ _id: user._id });

    const message =
      user.role === "advisor"
        ? reassignedCount > 0
          ? `Advisor deleted. ${reassignedCount} student(s) reassigned to Admin.`
          : "Advisor deleted. Any unassigned students default to Admin."
        : "User deleted.";

    res.json({
      message,
      reassignedToAdmin: user.role === "advisor",
      reassignedCount,
    });
  } catch (err) {
    console.error("[admin/delete-user]", err);
    res.status(500).json({ message: "Failed to delete user." });
  }
});

// GET /api/admin/all-activities — every submission across every student, any stage, optionally filtered by year/section
router.get("/all-activities", protect, allowRoles("admin"), async (req, res) => {
  try {
    const records = await StudentPoints.find({}).populate(
      "student",
      "name rollNumber department year section advisor"
    ).lean();

    const all = [];
    records.forEach((record) => {
      if (!record.student) return;
      if (req.query.year && String(record.student.year || 2) !== String(req.query.year)) return;
      if (req.query.section && (record.student.section || "A").toUpperCase() !== req.query.section.toUpperCase()) return;

      const totalPointsApproved = record.totalPointsApproved || 0;
      record.activities.forEach((activity) => {
        all.push({
          studentId: record.student._id,
          studentName: record.student.name,
          rollNumber: record.student.rollNumber,
          department: record.student.department,
          year: record.student.year || 2,
          section: record.student.section || "A",
          totalPointsApproved,
          activityId: activity._id,
          category: activity.category,
          type: activity.type,
          tier: activity.tier,
          title: activity.title,
          eventDate: activity.eventDate,
          collegeName: activity.collegeName || "Kongu Engineering College",
          insideOrOutside: activity.insideOrOutside || "Inside KEC",
          isNational: activity.isNational || false,
          hasCashPrize: activity.hasCashPrize || false,
          cashPrizeAmount: activity.cashPrizeAmount || 0,
          participationStatus: activity.participationStatus || "Participant",
          semester: activity.semester || 1,
          studentYear: activity.studentYear || record.student.year || 1,
          academicYear: activity.academicYear || "2024-2025",
          pointsClaimed: activity.pointsClaimed,
          pointsApproved: activity.pointsApproved,
          proofUrl: activity.proofUrl,
          currentStage: activity.currentStage,
          verificationCode: activity.verificationCode,
        });
      });
    });

    res.json(all);
  } catch (err) {
    console.error("[admin/all-activities]", err);
    res.status(500).json({ message: "Failed to fetch activities." });
  }
});

// PATCH /api/admin/activity/:studentId/:activityId/approve — admin can approve/reject
// at ANY stage regardless of who it's currently sitting with (bypasses the normal
// "must be mentor to approve mentor stage" restriction).
router.patch(
  "/activity/:studentId/:activityId/approve",
  protect,
  allowRoles("admin"),
  async (req, res) => {
    try {
      if (
        !mongoose.Types.ObjectId.isValid(req.params.studentId) ||
        !mongoose.Types.ObjectId.isValid(req.params.activityId)
      ) {
        return res.status(400).json({ message: "Invalid student or activity ID." });
      }
      const { status, pointsApproved, remarks } = req.body;

      if (!["approved", "rejected"].includes(status)) {
        return res.status(400).json({ message: "Status must be 'approved' or 'rejected'." });
      }

      const record = await StudentPoints.findOne({ student: req.params.studentId });
      if (!record) return res.status(404).json({ message: "Record not found." });

      const activity = record.activities.id(req.params.activityId);
      if (!activity) return res.status(404).json({ message: "Activity not found." });

      const currentStage = activity.currentStage;
      if (!["mentor", "advisor", "hod"].includes(currentStage)) {
        return res.status(400).json({ message: `Activity is already ${currentStage}, nothing to approve.` });
      }

      const stepField = `${currentStage}Approval`;
      activity[stepField].status = status;
      activity[stepField].approvedBy = req.user.id;
      activity[stepField].remarks = sanitise(remarks || "Approved by admin").slice(0, 500);
      activity[stepField].date = new Date();

      if (status === "rejected") {
        activity.currentStage = "rejected";
      } else {
        const next = NEXT_STAGE[currentStage];
        activity.currentStage = next;
        if (next === "completed") {
          const parsed = Number(pointsApproved);
          activity.pointsApproved =
            pointsApproved !== undefined && pointsApproved !== "" && !isNaN(parsed) && parsed >= 0
              ? parsed
              : activity.pointsClaimed;
          activity.verificationCode = generateVerificationCode();
        }
      }

      record.recalculateTotal();
      await record.save({ validateModifiedOnly: true });

      res.json({ message: "Reviewed by admin", record });
    } catch (err) {
      console.error("[admin/approve]", err);
      res.status(500).json({ message: "Failed to record review." });
    }
  }
);

// PATCH /api/admin/reset-password/:userId — admin directly sets a new password
// for any user. This is the ONLY way a user's password can be reset now that
// self-service (email-based) reset is disabled.
router.patch("/reset-password/:userId", protect, allowRoles("admin"), async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ message: "Invalid user ID." });
    }
    const { newPassword } = req.body;
    if (typeof newPassword !== "string" || newPassword.length < 8) {
      return res.status(400).json({ message: "New password must be at least 8 characters." });
    }

    const user = await User.findById(req.params.userId);
    if (!user) return res.status(404).json({ message: "User not found." });

    user.password = await bcrypt.hash(newPassword, 10);
    user.resetToken = null;
    user.resetTokenExpires = null;
    await user.save();

    res.json({ message: `Password reset for ${user.name}.` });
  } catch (err) {
    console.error("[admin/reset-password]", err);
    res.status(500).json({ message: "Failed to reset password." });
  }
});

module.exports = router;
