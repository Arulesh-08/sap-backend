const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const { v2: cloudinary } = require("cloudinary");
const express = require("express");
const User = require("../models/User");
const StudentPoints = require("../models/StudentPoints");
const { protect, allowRoles } = require("../middleware/auth");
const upload = require("../middleware/upload");
const { getPoints, getActiveStructure } = require("../config/pointStructure");
const { calculateSAPMark } = require("../utils/generateReport");

const router = express.Router();
const UPLOADS_DIR = path.resolve(__dirname, "..", "uploads");

// Detect real image/PDF MIME type from file magic bytes (never trust client headers)
function detectMimeFromBuffer(buf, fallbackUrl = "") {
  if (!buf || buf.length < 4) return null;
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  // PDF: %PDF-
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
    return { mime: "application/pdf", ext: "pdf" };
  }
  // Safe extension fallback only if magic check is inconclusive
  const ext = path.extname(String(fallbackUrl).split("?")[0]).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return { mime: "image/jpeg", ext: "jpg" };
  if (ext === ".png") return { mime: "image/png", ext: "png" };
  if (ext === ".pdf") return { mime: "application/pdf", ext: "pdf" };
  return null;
}

// Strict magic-bytes check for uploads (no extension fallback)
function isValidCertificateBuffer(buf) {
  if (!buf || buf.length < 8) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true; // JPEG
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) return true; // PNG
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return true; // PDF
  return false;
}

// Best-effort cleanup of uploaded file (Cloudinary or local disk)
async function cleanupUploadedFile(file) {
  if (!file || !file.path) return;
  if (file.path.startsWith("http://") || file.path.startsWith("https://")) {
    await cloudinary.uploader.destroy(file.filename, {
      resource_type: file.mimetype === "application/pdf" ? "raw" : "image",
    }).catch(() => {});
  } else if (fs.existsSync(file.path)) {
    try { fs.unlinkSync(file.path); } catch (_) {}
  }
}

// SSRF guard: only allow fetching certificates from Cloudinary HTTPS
function toSafeCloudinaryUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "res.cloudinary.com") return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    parsed.protocol = "https:";
    return parsed.toString();
  } catch {
    return null;
  }
}

// Path traversal guard for local uploads directory
function toSafeLocalUploadPath(proofUrl) {
  const cleanPath = String(proofUrl).startsWith("/") ? String(proofUrl).slice(1) : String(proofUrl);
  const resolved = path.resolve(__dirname, "..", cleanPath);
  if (!resolved.startsWith(UPLOADS_DIR + path.sep)) return null;
  return resolved;
}

// Strip HTML tags + trim — prevents stored XSS in text fields
function sanitise(str, maxLen = 200) {
  if (typeof str !== "string") return "";
  return str.replace(/<[^>]*>/g, "").trim().slice(0, maxLen);
}

// Helper: Checks whether an advisor user is authorized for a given student.
// Matches by explicit student.advisor reference OR matching year and section.
function isAdvisorForStudent(advisorUser, studentUser) {
  if (!advisorUser || !studentUser) return false;
  if (studentUser.advisor) {
    const studentAdvisorId = studentUser.advisor._id
      ? studentUser.advisor._id.toString()
      : studentUser.advisor.toString();
    if (studentAdvisorId === advisorUser._id.toString()) {
      return true;
    }
  }
  if (
    advisorUser.year &&
    advisorUser.section &&
    Number(studentUser.year) === Number(advisorUser.year) &&
    String(studentUser.section || "").trim().toUpperCase() === String(advisorUser.section || "").trim().toUpperCase()
  ) {
    return true;
  }
  return false;
}

// Mentor stage is disabled — new submissions start at "advisor" (schema default).
// Kept here so any OLD activities still sitting at "mentor" from before this
// change can still be advanced normally if a mentor account reviews them.
const NEXT_STAGE = {
  mentor: "advisor",
  advisor: "hod",
  hod: "completed",
};

function generateVerificationCode() {
  return `KEC-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
}

// GET /api/points/categories — the full nested category/type/tier point structure,
// straight from the official doc. The dropdown UI is built entirely from this.
router.get("/categories", protect, (req, res) => {
  res.json(getActiveStructure());
});

// GET /api/points/proof/:studentId/:activityId
// Authenticated inline proof viewer proxy.
// Serves certificates (both images & PDFs, Cloudinary raw/image & local disk)
// with Content-Disposition: inline and real magic-byte Content-Type so they
// render directly on screen inside the modal instead of breaking or downloading.
router.get("/proof/:studentId/:activityId", protect, async (req, res) => {
  try {
    const { studentId, activityId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(studentId) || !mongoose.Types.ObjectId.isValid(activityId)) {
      return res.status(400).json({ message: "Invalid student or activity ID." });
    }

    // Students may ONLY view their own proof
    if (req.user.role === "student" && String(req.user.id) !== String(studentId)) {
      return res.status(403).json({ message: "Access denied. You can only view your own certificates." });
    }

    const record = await StudentPoints.findOne({ student: studentId })
      .populate("student", "name rollNumber year section advisor")
      .lean();
    if (!record || !record.student) {
      return res.status(404).json({ message: "Student record not found." });
    }

    // Advisors may ONLY view proofs for students in their assigned class
    if (req.user.role === "advisor") {
      const advisorUser = await User.findById(req.user.id).select("_id year section").lean();
      if (!advisorUser || !isAdvisorForStudent(advisorUser, record.student)) {
        return res.status(403).json({ message: "Access denied. You can only view certificates for your assigned class." });
      }
    }

    const activity = (record.activities || []).find((a) => String(a._id) === String(activityId));
    if (!activity || !activity.proofUrl) {
      return res.status(404).json({ message: "Certificate proof not found." });
    }

    const proofUrl = String(activity.proofUrl);
    let fileBuffer = null;

    if (proofUrl.startsWith("http://") || proofUrl.startsWith("https://")) {
      const safeUrl = toSafeCloudinaryUrl(proofUrl);
      if (!safeUrl) {
        return res.status(400).json({ message: "Unsupported certificate storage host." });
      }
      const upstream = await fetch(safeUrl, { signal: AbortSignal.timeout(15000) });
      if (!upstream.ok) {
        return res.status(502).json({ message: "Could not retrieve certificate from storage." });
      }
      fileBuffer = Buffer.from(await upstream.arrayBuffer());
    } else {
      const localPath = toSafeLocalUploadPath(proofUrl);
      if (!localPath || !fs.existsSync(localPath)) {
        return res.status(404).json({ message: "Certificate file not found on server." });
      }
      fileBuffer = await fs.promises.readFile(localPath);
    }

    const detected = detectMimeFromBuffer(fileBuffer, proofUrl);
    if (!detected) {
      return res.status(415).json({ message: "Unsupported certificate file type." });
    }

    res.setHeader("Content-Type", detected.mime);
    res.setHeader("Content-Disposition", `inline; filename="certificate.${detected.ext}"`);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("Content-Length", fileBuffer.length);
    return res.send(fileBuffer);
  } catch (err) {
    console.error("[points/proof]", err);
    return res.status(500).json({ message: "Failed to load certificate proof." });
  }
});

// Student submits a new activity for points, with a certificate file attached.
// Points are NEVER taken from the client — always looked up server-side from
// category+type+tier, so a tampered request can't claim points it isn't entitled to.
// POST /api/points/submit  (multipart/form-data, field name: "certificate")
function handleUpload(req, res, next) {
  upload.single("certificate")(req, res, (err) => {
    if (err) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ message: "Certificate file must be 5MB or smaller." });
      }
      return res.status(400).json({ message: err.message || "File upload failed." });
    }
    next();
  });
}

router.post(
  "/submit",
  protect,
  allowRoles("student"),
  handleUpload,
  async (req, res) => {
    try {
      const fs = require("fs");
      const path = require("path");
      const {
        category,
        type,
        tier,
        title,
        eventDate,
        collegeName,
        insideOrOutside,
        isNational,
        hasCashPrize,
        cashPrizeAmount,
        participationStatus,
        semester,
        academicYear,
        studentYear,
      } = req.body;

      if (!req.file) {
        return res.status(400).json({ message: "A certificate file is required to submit an activity." });
      }

      // Handle both Cloudinary secure_url and local disk storage uploads
      let proofUrl = req.file.path;
      if (!proofUrl.startsWith("http://") && !proofUrl.startsWith("https://")) {
        proofUrl = `/uploads/${req.file.filename}`;
      }

      const points = await getPoints(category, type, tier);
      if (points === null) {
        await cleanupUploadedFile(req.file);
        return res.status(400).json({ message: "Invalid category/type/tier combination" });
      }

      let record = await StudentPoints.findOne({ student: req.user.id });
      if (!record) {
        record = await StudentPoints.create({ student: req.user.id, activities: [] });
      }

      // Hash & verify REAL certificate content (magic bytes) whether from Cloudinary or local disk
      let proofHash;
      if (req.file) {
        let fileBuffer;
        if (req.file.path.startsWith("http://") || req.file.path.startsWith("https://")) {
          const response = await fetch(req.file.path, { signal: AbortSignal.timeout(15000) });
          if (!response.ok) {
            throw new Error(`Failed to read uploaded certificate for verification (${response.status}).`);
          }
          fileBuffer = Buffer.from(await response.arrayBuffer());
        } else {
          fileBuffer = fs.readFileSync(req.file.path);
        }

        // Reject spoofed/disguised files (e.g. HTML/JS/EXE renamed to .jpg)
        if (!isValidCertificateBuffer(fileBuffer)) {
          await cleanupUploadedFile(req.file);
          return res.status(400).json({
            message: "Invalid certificate file content. Only real JPG, PNG, and PDF files are allowed.",
          });
        }

        proofHash = crypto.createHash("sha256").update(fileBuffer).digest("hex");

        const duplicate = record.activities.find((a) => a.proofHash === proofHash);
        if (duplicate) {
          await cleanupUploadedFile(req.file);
          return res.status(400).json({
            message: "This certificate has already been submitted for a previous activity.",
          });
        }
      }

      const parsedEventDate = eventDate ? new Date(eventDate) : new Date();
      const cleanCollegeName = sanitise(collegeName || "Kongu Engineering College").slice(0, 200);
      const cleanInsideOutside = ["Inside KEC", "Outside KEC"].includes(insideOrOutside)
        ? insideOrOutside
        : tier === "Inside"
        ? "Inside KEC"
        : "Outside KEC";
      const parsedIsNational =
        String(isNational) === "true" || isNational === true || isNational === "yes";
      const parsedHasCashPrize =
        String(hasCashPrize) === "true" || hasCashPrize === true || hasCashPrize === "yes";
      const parsedCashAmount = parsedHasCashPrize ? Number(cashPrizeAmount) || 0 : 0;
      const cleanParticipation = ["Winner", "Runner", "Participant"].includes(participationStatus)
        ? participationStatus
        : type && type.toLowerCase().includes("prize")
        ? "Winner"
        : "Participant";
      const cleanSemester = Number(semester) || Number(req.user.semester) || 1;
      const cleanYear = Number(studentYear) || Number(req.user.year) || 1;
      const cleanAcademicYear = sanitise(academicYear || req.user.academicYear || "2024-2025");

      record.activities.push({
        category,
        type: type || "",
        tier,
        title: sanitise(title || "").slice(0, 200),
        eventDate: parsedEventDate,
        collegeName: cleanCollegeName,
        insideOrOutside: cleanInsideOutside,
        isNational: parsedIsNational,
        hasCashPrize: parsedHasCashPrize,
        cashPrizeAmount: parsedCashAmount,
        participationStatus: cleanParticipation,
        semester: cleanSemester,
        studentYear: cleanYear,
        academicYear: cleanAcademicYear,
        pointsClaimed: points,
        proofUrl,
        proofHash,
      });
      await record.save({ validateModifiedOnly: true });

      res.status(201).json({ message: "Activity submitted for advisor review", record });
    } catch (err) {
      // Best-effort cleanup of orphaned uploaded file on unexpected failure
      if (req.file && req.file.path) {
        const fs = require("fs");
        if (req.file.path.startsWith("http://") || req.file.path.startsWith("https://")) {
          cloudinary.uploader.destroy(req.file.filename, {
            resource_type: req.file.mimetype === "application/pdf" ? "raw" : "image",
          }).catch(() => {});
        } else if (fs.existsSync(req.file.path)) {
          try { fs.unlinkSync(req.file.path); } catch (_) {}
        }
      }
      console.error("[points/submit]", err);
      res.status(500).json({ message: "Submission failed. Please try again." });
    }
  }
);

router.get("/my-points", protect, allowRoles("student"), async (req, res) => {
  try {
    const record = await StudentPoints.findOne({ student: req.user.id }).lean();
    res.json(record || { activities: [], totalPointsApproved: 0 });
  } catch (err) {
    console.error("[points/my-points]", err);
    res.status(500).json({ message: "Failed to fetch points." });
  }
});

router.get("/pending", protect, allowRoles("mentor", "advisor", "hod", "admin"), async (req, res) => {
  try {
    const stage = req.user.role;
    const isAdmin = stage === "admin";
    let advisorUser = null;
    if (stage === "advisor") {
      advisorUser = await User.findById(req.user.id).select("_id year section").lean();
    }

    const queryFilter = isAdmin
      ? { "activities.currentStage": { $in: ["mentor", "advisor", "hod"] } }
      : { "activities.currentStage": stage };

    const records = await StudentPoints.find(queryFilter)
      .populate({
        path: "student",
        select: "name rollNumber department year section advisor",
        populate: { path: "advisor", select: "name email role assignedClass" },
      })
      .lean();

    const pending = [];
    records.forEach((record) => {
      if (!record.student) return;

      // Class Advisors can only see pending submissions for students in their assigned class
      if (stage === "advisor" && advisorUser) {
        if (!isAdvisorForStudent(advisorUser, record.student)) {
          return;
        }
      }

      const totalPointsApproved = record.totalPointsApproved || 0;
      const sapMark = calculateSAPMark(totalPointsApproved);
      const isFallbackAdmin = !record.student.advisor || record.student.advisor.role === "admin";
      const advisorId = record.student.advisor?._id
        ? record.student.advisor._id.toString()
        : (record.student.advisor ? record.student.advisor.toString() : "");
      const advisorName = isFallbackAdmin
        ? "Assigned to Admin"
        : record.student.advisor.name;

      record.activities.forEach((activity) => {
        const matchesStage = isAdmin
          ? ["mentor", "advisor", "hod"].includes(activity.currentStage)
          : activity.currentStage === stage;
        if (matchesStage) {
          pending.push({
            studentId: record.student._id,
            studentName: record.student.name,
            rollNumber: record.student.rollNumber,
            department: record.student.department,
            year: record.student.year || 2,
            section: record.student.section || "A",
            advisorName,
            advisorIsAdmin: isFallbackAdmin,
            advisorId,
            isMyClass: true,
            canApprove: true,
            totalPointsApproved,
            sapMark,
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
            proofUrl: activity.proofUrl,
            currentStage: activity.currentStage,
          });
        }
      });
    });

    res.json(pending);
  } catch (err) {
    console.error("[points/pending]", err);
    res.status(500).json({ message: "Failed to fetch pending items." });
  }
});

router.get("/all", protect, allowRoles("mentor", "advisor", "hod", "admin"), async (req, res) => {
  try {
    let advisorUser = null;
    if (req.user.role === "advisor") {
      advisorUser = await User.findById(req.user.id).select("_id year section").lean();
    }

    const records = await StudentPoints.find({}).populate({
      path: "student",
      select: "name rollNumber department year section advisor",
      populate: { path: "advisor", select: "name email role assignedClass" }
    }).lean();

    const all = [];
    records.forEach((record) => {
      if (!record.student) return;
      const totalPointsApproved = record.totalPointsApproved || 0;
      const sapMark = calculateSAPMark(totalPointsApproved);
      const isFallbackAdmin = !record.student.advisor || record.student.advisor.role === "admin";
      const advisorId = record.student.advisor?._id
        ? record.student.advisor._id.toString()
        : (record.student.advisor ? record.student.advisor.toString() : "");
      const advisorName = isFallbackAdmin
        ? "Assigned to Admin"
        : record.student.advisor.name;

      const isMyClass = advisorUser ? isAdvisorForStudent(advisorUser, record.student) : true;
      const canApprove = req.user.role === "admin" || req.user.role === "hod" || (req.user.role === "advisor" && isMyClass);

      record.activities.forEach((activity) => {
        const remarks =
          activity.hodApproval?.remarks ||
          activity.advisorApproval?.remarks ||
          activity.mentorApproval?.remarks ||
          "";

        all.push({
          studentId: record.student._id,
          studentName: record.student.name,
          rollNumber: record.student.rollNumber,
          department: record.student.department,
          year: record.student.year || 2,
          section: record.student.section || "A",
          advisorName,
          advisorIsAdmin: isFallbackAdmin,
          advisorId,
          isMyClass,
          canApprove,
          totalPointsApproved,
          sapMark,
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
          remarks,
        });
      });
    });

    res.json(all);
  } catch (err) {
    console.error("[points/all]", err);
    res.status(500).json({ message: "Failed to fetch activities." });
  }
});

router.get("/analytics", protect, allowRoles("mentor", "advisor", "hod", "admin"), async (req, res) => {
  try {
    let advisorUser = null;
    if (req.user.role === "advisor") {
      advisorUser = await User.findById(req.user.id).select("_id year section").lean();
    }

    const records = await StudentPoints.find({}).populate({
      path: "student",
      select: "name rollNumber department year section advisor",
    }).lean();

    let totalEntries = 0;
    let mentorApprovedCount = 0;
    let advisorApprovedCount = 0;
    let hodApprovedCount = 0;

    records.forEach((record) => {
      if (!record.student) return;
      if (advisorUser && !isAdvisorForStudent(advisorUser, record.student)) {
        return;
      }
      record.activities.forEach((activity) => {
        totalEntries += 1;
        if (activity.mentorApproval?.status === "approved") mentorApprovedCount += 1;
        if (activity.advisorApproval?.status === "approved") advisorApprovedCount += 1;
        if (activity.hodApproval?.status === "approved") hodApprovedCount += 1;
      });
    });

    res.json({ totalEntries, mentorApprovedCount, advisorApprovedCount, hodApprovedCount });
  } catch (err) {
    console.error("[points/analytics]", err);
    res.status(500).json({ message: "Failed to fetch analytics." });
  }
});

router.patch(
  "/:studentId/activity/:activityId",
  protect,
  allowRoles("mentor", "advisor", "hod", "admin"),
  async (req, res) => {
    try {
      const { status, pointsApproved, remarks } = req.body;
      const decision = status;
      const role = req.user.role;

      if (
        !mongoose.Types.ObjectId.isValid(req.params.studentId) ||
        !mongoose.Types.ObjectId.isValid(req.params.activityId)
      ) {
        return res.status(400).json({ message: "Invalid student or activity ID." });
      }

      if (!["approved", "rejected"].includes(decision)) {
        return res.status(400).json({ message: "Status must be 'approved' or 'rejected'." });
      }

      const record = await StudentPoints.findOne({ student: req.params.studentId }).populate({
        path: "student",
        select: "name rollNumber department year section advisor",
      });
      if (!record) return res.status(404).json({ message: "Record not found" });
      if (!record.student) return res.status(404).json({ message: "Student record not found" });

      const activity = record.activities.id(req.params.activityId);
      if (!activity) return res.status(404).json({ message: "Activity not found" });

      if (activity.currentStage !== role && role !== "admin") {
        return res.status(403).json({
          message: `This activity is not at the ${role} stage (currently: ${activity.currentStage})`,
        });
      }

      const stageKey = role === "admin" ? activity.currentStage : role;
      if (!["mentor", "advisor", "hod"].includes(stageKey)) {
        return res.status(400).json({
          message: `Activity is already ${activity.currentStage}, nothing to review.`,
        });
      }

      // Class Advisors can ONLY review (approve/reject) submissions for their assigned class
      if (role === "advisor") {
        const advisorUser = await User.findById(req.user.id).select("_id year section").lean();
        if (!advisorUser || !isAdvisorForStudent(advisorUser, record.student)) {
          const studentClass = `${record.student.year ? `${record.student.year} Year` : ""} Section ${record.student.section || "A"}`;
          return res.status(403).json({
            message: `Access denied. As Class Advisor, you can only review submissions for your assigned class, not for ${studentClass}.`,
          });
        }
      }

      const stepField = `${stageKey}Approval`;
      activity[stepField].status = decision;
      activity[stepField].approvedBy = req.user.id;
      activity[stepField].remarks = sanitise(remarks || "").slice(0, 500);
      activity[stepField].date = new Date();

      if (decision === "rejected") {
        activity.currentStage = "rejected";
      } else {
        const next = NEXT_STAGE[stageKey];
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

      res.json({ message: "Review recorded", record });
    } catch (err) {
      console.error("[points/review]", err);
      res.status(500).json({ message: "Failed to record review." });
    }
  }
);


// GET /api/points/student-summary
// Returns all registered students with per-category submission counts
// where the activity has passed at least the advisor stage (advisor-approved or completed).
// Used by the Class Advisor spreadsheet-style summary table.
router.get("/student-summary", protect, allowRoles("mentor", "advisor", "hod", "admin"), async (req, res) => {
  try {
    const CATEGORIES = [
      "1. Paper/Poster/Project Presentation",
      "2. Techno Managerial Events",
      "3. Sports & Games",
      "4. Membership & Social Activities",
      "5. Leadership/Organizing Events",
      "6. Non-Credit Value-Added Course/IPT",
      "7. Project to paper/Patent/Product Copyright",
      "8. GATE/CAT/Govt. Exams",
    ];

    // Get all students ordered by roll number, optionally filtered by year and section
    const filter = { role: "student", isApproved: { $ne: false } };
    if (req.query.year) filter.year = Number(req.query.year);
    if (req.query.section) filter.section = req.query.section.toUpperCase();

    const students = await User
      .find(filter)
      .select("name email rollNumber department year section advisor")
      .populate("advisor", "name email role assignedClass")
      .sort({ rollNumber: 1 })
      .lean();

    // Get all point records in one query
    const allRecords = await StudentPoints.find({}).select("student activities").lean();
    const recordByStudent = {};
    allRecords.forEach((r) => {
      if (r.student) recordByStudent[r.student.toString()] = r;
    });

    const summary = students.map((student) => {
      const record = recordByStudent[student._id.toString()];
      const categoryCounts = {};
      let total = 0;
      let totalPoints = 0;

      CATEGORIES.forEach((cat) => { categoryCounts[cat] = 0; });

      if (record) {
        record.activities.forEach((activity) => {
          // Count if advisor-approved (passed advisor stage) or fully completed
          const advisorPassed =
            activity.advisorApproval?.status === "approved" ||
            activity.currentStage === "completed";

          if (advisorPassed && CATEGORIES.includes(activity.category)) {
            categoryCounts[activity.category] += 1;
            total += 1;
            const pts = (activity.currentStage === "completed" ? activity.pointsApproved : activity.pointsClaimed) || 0;
            totalPoints += pts;
          }
        });
      }

      const sapMark = calculateSAPMark(totalPoints);

      return {
        studentId: student._id,
        name: student.name,
        email: student.email,
        rollNumber: student.rollNumber || "-",
        department: student.department,
        year: student.year || 2,
        section: student.section || "A",
        advisor:
          student.advisor && student.advisor.role !== "admin"
            ? {
                name: student.advisor.name,
                email: student.advisor.email,
                assignedClass: student.advisor.assignedClass,
                role: student.advisor.role,
                isAdminFallback: false,
              }
            : {
                name: "Assigned to Admin",
                email: student.advisor?.email || "",
                assignedClass: "Admin",
                role: "admin",
                isAdminFallback: true,
              },
        categoryCounts,
        total,
        totalPoints,
        sapMark,
      };
    });

    res.json({ categories: CATEGORIES, students: summary });
  } catch (err) {
    console.error("[points/student-summary]", err);
    res.status(500).json({ message: "Failed to fetch student summary." });
  }
});

// Mentor/advisor/HOD can revoke a FULLY VERIFIED (completed) activity — e.g. if
// fraudulent proof is discovered after the fact. Any of the three roles can do
// this regardless of who originally approved which stage. Sends it back to
// "rejected" and zeroes out the points.
router.patch(
  "/:studentId/activity/:activityId/revoke",
  protect,
  allowRoles("mentor", "advisor", "hod", "admin"),
  async (req, res) => {
    try {
      const { remarks } = req.body;

      if (
        !mongoose.Types.ObjectId.isValid(req.params.studentId) ||
        !mongoose.Types.ObjectId.isValid(req.params.activityId)
      ) {
        return res.status(400).json({ message: "Invalid student or activity ID." });
      }

      const record = await StudentPoints.findOne({ student: req.params.studentId }).populate({
        path: "student",
        select: "name rollNumber department year section advisor",
      });
      if (!record) return res.status(404).json({ message: "Record not found" });
      if (!record.student) return res.status(404).json({ message: "Student not found" });

      const activity = record.activities.id(req.params.activityId);
      if (!activity) return res.status(404).json({ message: "Activity not found" });

      if (activity.currentStage !== "completed") {
        return res.status(400).json({
          message: "Only fully verified activities can be revoked.",
        });
      }

      // Class Advisors can ONLY revoke submissions for their own assigned class
      if (req.user.role === "advisor") {
        const advisorUser = await User.findById(req.user.id).select("_id year section").lean();
        if (!advisorUser || !isAdvisorForStudent(advisorUser, record.student)) {
          return res.status(403).json({
            message: "Access denied. Class Advisors can only revoke submissions for their own class.",
          });
        }
      }

      activity.currentStage = "rejected";
      activity.pointsApproved = 0;
      activity.verificationCode = undefined;

      // Record who revoked it and why, on the reviewer's own approval slot
      // (admin revokes are recorded on hodApproval since there is no adminApproval slot)
      const role = req.user.role;
      const stepField = role === "admin" ? "hodApproval" : `${role}Approval`;
      activity[stepField].status = "rejected";
      activity[stepField].approvedBy = req.user.id;
      activity[stepField].remarks = sanitise(remarks || "Verification revoked after re-review").slice(0, 500);
      activity[stepField].date = new Date();

      record.recalculateTotal();
      await record.save({ validateModifiedOnly: true });

      res.json({ message: "Verification revoked", record });
    } catch (err) {
      console.error("[points/revoke]", err);
      res.status(500).json({ message: "Failed to revoke verification." });
    }
  }
);

module.exports = router;
