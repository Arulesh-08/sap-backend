const PDFDocument = require("pdfkit");
const { PDFDocument: PDFLibDocument } = require("pdf-lib");
const fs = require("fs");
const path = require("path");
const { POINT_STRUCTURE } = require("../config/pointStructure");

const LOGO_PATH = path.join(__dirname, "..", "assets", "kec-logo.jpeg");

const COLORS = {
  bannerDark: "#1a3c34",
  bannerGreen: "#1a7a4c",
  lightBg: "#f4f6f8",
  border: "#888888",
  textDark: "#222222",
  textMuted: "#555555",
  verifiedGreen: "#1a7a4c",
  pendingAmber: "#b8860b",
  fillMark: "#0a5c34",
};

function calculateSAPMark(points) {
  if (points >= 150) return 5;
  if (points >= 100) return 4;
  if (points >= 50) return 3;
  if (points >= 25) return 2;
  if (points >= 10) return 1;
  return 0;
}

function drawHeader(doc, pageWidth) {
  doc.rect(0, 0, pageWidth, 88).fill(COLORS.bannerDark);
  if (fs.existsSync(LOGO_PATH)) {
    doc.image(LOGO_PATH, 30, 16, { width: 54, height: 54 });
  }
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(14)
    .text("KONGU ENGINEERING COLLEGE, PERUNDURAI 638 060", 96, 14, { width: pageWidth - 210, lineBreak: false });
  doc.font("Helvetica").fontSize(12).fillColor("#d8e8e0")
    .text("DEPARTMENT OF INFORMATION TECHNOLOGY", 96, 36, { width: pageWidth - 210, lineBreak: false });
  doc.font("Helvetica-Bold").fontSize(12).fillColor("#ffffff")
    .text("EVALUATION SHEET - STUDENT ACTIVITY POINTS", 96, 56, { width: pageWidth - 210, lineBreak: false });
  doc.fillColor(COLORS.textDark);
}

function drawVerifiedStamp(doc, summary, pageWidth) {
  const isFullyVerified = summary.total > 0 && summary.approved === summary.total;
  const label = isFullyVerified ? "VERIFIED" : "PENDING";
  const color = isFullyVerified ? COLORS.verifiedGreen : COLORS.pendingAmber;
  const stampX = pageWidth - 98;
  const stampY = 12;
  const radius = 24;

  doc.save().lineWidth(2).strokeColor(color).circle(stampX + radius, stampY + radius, radius).stroke();
  if (isFullyVerified) {
    doc.lineWidth(2.5).strokeColor(color)
      .moveTo(stampX + radius - 10, stampY + radius)
      .lineTo(stampX + radius - 2, stampY + radius + 8)
      .lineTo(stampX + radius + 11, stampY + radius - 9)
      .stroke();
  } else {
    doc.fontSize(14).fillColor(color).font("Helvetica-Bold")
      .text("!", stampX + radius - 2, stampY + radius - 8, { lineBreak: false });
  }
  doc.restore().fontSize(12).font("Helvetica-Bold").fillColor("#ffffff")
    .text(label, stampX - 18, stampY + radius * 2 + 4, { width: radius * 2 + 36, align: "center", lineBreak: false });
  doc.fillColor(COLORS.textDark);
}

function computeCategoryBoxHeight(entry) {
  let rowCount = 0;
  Object.keys(entry.types).forEach((t) => { rowCount += Object.keys(entry.types[t]).length; });
  const headerH = 24;
  const colHeadH = 20;
  const rowH = 22;
  const totalRowH = 24;
  const verifyRowH = 24;
  return headerH + colHeadH + rowCount * rowH + totalRowH + verifyRowH;
}

function drawCategoryBox(doc, x, y, width, category, entry, studentActivities) {
  const headerH = 24;
  const colHeadH = 20;
  const rowH = 22;
  const totalRowH = 24;
  const verifyRowH = 24;

  const rows = [];
  Object.keys(entry.types).forEach((typeName) => {
    Object.keys(entry.types[typeName]).forEach((tierName) => {
      rows.push({ type: typeName, tier: tierName, maxPts: entry.types[typeName][tierName] });
    });
  });

  const boxHeight = headerH + colHeadH + rows.length * rowH + totalRowH + verifyRowH;

  doc.rect(x, y, width, headerH).fill(COLORS.bannerGreen);
  doc.fillColor("#ffffff").font("Helvetica-Bold").fontSize(12)
    .text(`${category}  (Max ${entry.max})`, x + 6, y + 5, { width: width - 12, lineBreak: false });

  const labelW = width * 0.62;
  const maxColX = x + labelW + 4;
  const maxColW = width * 0.16;
  const awardColX = maxColX + maxColW + 4;
  const awardColW = width - labelW - maxColW - 18;

  let rowY = y + headerH;
  doc.rect(x, rowY, width, colHeadH).fill("#eef3f1");
  doc.font("Helvetica-Bold").fontSize(12).fillColor(COLORS.textMuted);
  doc.text("Activity / Tier", x + 6, rowY + 3, { width: labelW - 6, lineBreak: false });
  doc.text("Max", maxColX, rowY + 3, { width: maxColW, align: "right", lineBreak: false });
  doc.text("Awarded", awardColX, rowY + 3, { width: awardColW, align: "right", lineBreak: false });
  rowY += colHeadH;

  doc.font("Helvetica").fontSize(12);
  let categoryTotal = 0;
  let lastType = null;

  rows.forEach((row) => {
    const match = studentActivities.find((a) => a.type === row.type && a.tier === row.tier);
    doc.rect(x, rowY, width, rowH).strokeColor(COLORS.border).lineWidth(0.5).stroke();
    doc.fillColor(COLORS.textDark);
    const label = row.type === lastType ? `    ${row.tier}` : `${row.type} - ${row.tier}`;
    doc.text(label, x + 6, rowY + 4, { width: labelW - 6, height: rowH - 4, ellipsis: true, lineBreak: false });
    lastType = row.type;
    doc.fillColor(COLORS.textMuted).text(String(row.maxPts), maxColX, rowY + 4, { width: maxColW, align: "right", lineBreak: false });

    if (match && match.currentStage === "completed") {
      doc.fillColor(COLORS.fillMark).font("Helvetica-Bold")
        .text(String(match.pointsApproved), awardColX, rowY + 4, { width: awardColW, align: "right", lineBreak: false });
      doc.font("Helvetica").fillColor(COLORS.textDark);
      categoryTotal += match.pointsApproved;
    } else if (match) {
      doc.fillColor(COLORS.pendingAmber).font("Helvetica-Bold")
        .text(String(match.currentStage), awardColX, rowY + 4, { width: awardColW, align: "right", lineBreak: false });
      doc.font("Helvetica").fillColor(COLORS.textDark);
    }
    rowY += rowH;
  });

  doc.rect(x, rowY, width, totalRowH).fill(COLORS.lightBg);
  doc.rect(x, rowY, width, totalRowH).strokeColor(COLORS.border).lineWidth(0.5).stroke();
  doc.fillColor(COLORS.textDark).font("Helvetica-Bold").fontSize(12)
    .text(`Category Total: ${categoryTotal} / ${entry.max}`, x + 6, rowY + 5, { width: width - 12, lineBreak: false });
  rowY += totalRowH;

  doc.rect(x, rowY, width, verifyRowH).strokeColor(COLORS.border).lineWidth(0.5).stroke();
  const checkboxSize = 11;
  const checkboxY = rowY + (verifyRowH - checkboxSize) / 2;
  doc.rect(x + 6, checkboxY, checkboxSize, checkboxSize).strokeColor(COLORS.border).lineWidth(0.6).stroke();
  doc.fillColor(COLORS.textDark).font("Helvetica").fontSize(12)
    .text("Verified   Verified By: ______________________", x + 6 + checkboxSize + 6, rowY + 5, {
      width: width - checkboxSize - 24,
      lineBreak: false,
    });

  return { bottomY: y + boxHeight, categoryTotal };
}

const INSTRUCTIONS = [
  "Same project title/work should not be presented more than once during the course of study.",
  "Valid proof of submission, acceptance, presentation, or prize won must be produced.",
  "Total marks in each section should not exceed the maximum marks specified.",
  "National refers to events outside Tamilnadu; International refers to events outside India.",
  "Premier institutions include IITs, NITs, IISc, IIITs, IIMs, Anna University, and Govt.-aided institutes.",
  "Each section must be verified and attested by the faculty.",
  "Use this sheet as an index and attach all proofs as annexure for submission.",
  "False/fake proof claimed for marks is treated as malpractice (total marks awarded will be zero).",
];

function estimateInstructionsHeight(doc, width) {
  const padding = 8, headingH = 20, lineGap = 4, bulletIndent = 14;
  const textWidth = width - padding * 2 - bulletIndent;
  doc.font("Helvetica").fontSize(12);
  const lineHeights = INSTRUCTIONS.map((line) => doc.heightOfString(line, { width: textWidth }) + lineGap);
  return headingH + lineHeights.reduce((a, b) => a + b, 0) + padding * 2;
}

function drawInstructions(doc, x, y, width) {
  const padding = 8;
  const headingH = 20;
  const lineGap = 4;
  const bulletIndent = 14;
  const textWidth = width - padding * 2 - bulletIndent;

  doc.font("Helvetica").fontSize(12);
  const lineHeights = INSTRUCTIONS.map((line) => doc.heightOfString(line, { width: textWidth }) + lineGap);
  const contentHeight = headingH + lineHeights.reduce((a, b) => a + b, 0) + padding * 2;

  doc.rect(x, y, width, contentHeight).strokeColor(COLORS.border).lineWidth(0.5).stroke();

  let textY = y + padding;
  doc.font("Helvetica-Bold").fontSize(13).fillColor(COLORS.textDark);
  doc.text("Instructions:", x + padding, textY, { width: width - padding * 2, lineBreak: false });
  textY += headingH;

  doc.font("Helvetica").fontSize(12);
  INSTRUCTIONS.forEach((line, i) => {
    doc.text("\u2022", x + padding, textY, { width: bulletIndent, lineBreak: false });
    doc.text(line, x + padding + bulletIndent, textY, { width: textWidth });
    textY += lineHeights[i];
  });

  return y + contentHeight;
}

function buildEvaluationSheet(user, studentPoints) {
  return new Promise((resolve, reject) => {
    // Use A4 with compact margins and margin-safe footer stamping so NO blank pages are ever printed
    const doc = new PDFDocument({ size: "A4", margin: 30, bufferPages: true, autoFirstPage: true });
    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const boxWidth = pageWidth - 60;
    const bottomMargin = 42;

    const summary = { total: 0, approved: 0, pending: 0, rejected: 0 };
    studentPoints.activities.forEach((a) => {
      summary.total += 1;
      if (a.currentStage === "completed") summary.approved += 1;
      else if (a.currentStage === "rejected") summary.rejected += 1;
      else summary.pending += 1;
    });

    drawHeader(doc, pageWidth);
    drawVerifiedStamp(doc, summary, pageWidth);

    const infoY = 94;
    doc.rect(30, infoY, boxWidth, 26).fill(COLORS.lightBg);
    doc.fillColor(COLORS.textDark).font("Helvetica-Bold").fontSize(12);
    doc.text(
      `Name: ${user.name}   |   Roll: ${user.rollNumber || "-"}   |   Dept: ${user.department}`,
      36, infoY + 6, { width: boxWidth - 12, ellipsis: true, lineBreak: false }
    );

    const byCategory = {};
    studentPoints.activities.forEach((a) => {
      if (!byCategory[a.category]) byCategory[a.category] = [];
      byCategory[a.category].push(a);
    });

    const categories = Object.keys(POINT_STRUCTURE);
    let y = infoY + 34;
    let grandTotalApproved = 0;

    categories.forEach((category) => {
      const entry = POINT_STRUCTURE[category];
      const studentActivities = byCategory[category] || [];
      const boxHeight = computeCategoryBoxHeight(entry);

      if (y + boxHeight > pageHeight - bottomMargin) {
        doc.addPage();
        y = 30;
      }

      const { bottomY, categoryTotal } = drawCategoryBox(doc, 30, y, boxWidth, category, entry, studentActivities);
      grandTotalApproved += categoryTotal;
      y = bottomY + 10;
    });

    // Summary block
    const summaryBlockHeight = 56;
    if (y + summaryBlockHeight > pageHeight - bottomMargin) {
      doc.addPage();
      y = 30;
    }

    doc.moveTo(30, y).lineTo(pageWidth - 30, y).strokeColor(COLORS.border).lineWidth(0.5).stroke();
    y += 10;

    const sapMark = calculateSAPMark(grandTotalApproved);
    doc.font("Helvetica-Bold").fontSize(14).fillColor(COLORS.bannerDark);
    doc.text(`Total Activity Points Earned (Approved): ${grandTotalApproved}`, 30, y, { lineBreak: false });
    y += 20;
    doc.text(`SAP Mark (per course, out of 5): ${sapMark}`, 30, y, { lineBreak: false });
    y += 26;

    // Instructions block
    const instructionsHeight = estimateInstructionsHeight(doc, boxWidth);
    if (y + instructionsHeight > pageHeight - bottomMargin) {
      doc.addPage();
      y = 30;
    }
    y = drawInstructions(doc, 30, y, boxWidth) + 14;

    // Marks conversion table + signatures
    const tailHeight = 86;
    if (y + tailHeight > pageHeight - bottomMargin) {
      doc.addPage();
      y = 30;
    }

    doc.font("Helvetica-Bold").fontSize(13).fillColor(COLORS.textDark);
    doc.text("Category of Marks for SAP:", 30, y, { lineBreak: false });
    y += 18;
    doc.font("Helvetica").fontSize(12);
    doc.text("150+ = 5  |  100-149 = 4  |  50-99 = 3  |  25-49 = 2  |  10-24 = 1  |  <10 = 0", 30, y, { lineBreak: false });
    y += 26;

    doc.font("Helvetica-Bold").fontSize(12).fillColor(COLORS.textDark);
    doc.text("Student Signature: _______________     Class Advisor: _______________", 30, y, {
      width: boxWidth,
      lineBreak: false,
    });

    // Stamp page numbers with bottom margin temporarily zeroed so PDFKit NEVER adds blank pages
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.font("Helvetica").fontSize(12).fillColor(COLORS.textMuted)
        .text(`Page ${i + 1} of ${range.count}`, 30, pageHeight - 28, {
          width: pageWidth - 60,
          align: "center",
          lineBreak: false,
        });
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}

async function downloadFile(url) {
  if (url.startsWith("http://") || url.startsWith("https://")) {
    const parsed = new URL(url);
    if (parsed.hostname !== "res.cloudinary.com") {
      throw new Error("Blocked non-Cloudinary certificate URL");
    }
    parsed.protocol = "https:";
    const res = await fetch(parsed.toString(), { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`Failed to download certificate: ${res.status}`);
    const arrayBuffer = await res.arrayBuffer();
    return Buffer.from(arrayBuffer);
  } else {
    // Local filesystem path with strict traversal guard inside /uploads
    const uploadsRoot = path.resolve(__dirname, "..", "uploads");
    const cleanPath = String(url).startsWith("/") ? String(url).slice(1) : String(url);
    const localFilePath = path.resolve(__dirname, "..", cleanPath);
    if (!localFilePath.startsWith(uploadsRoot + path.sep)) {
      throw new Error("Blocked unsafe local certificate path");
    }
    if (fs.existsSync(localFilePath)) {
      return fs.promises.readFile(localFilePath);
    }
    throw new Error(`Local file not found: ${localFilePath}`);
  }
}

async function appendCertificates(mainPdfBuffer, studentPoints, certificateUrls) {
  const finalPdf = await PDFLibDocument.create();

  const mainDoc = await PDFLibDocument.load(mainPdfBuffer);
  const mainPages = await finalPdf.copyPages(mainDoc, mainDoc.getPageIndices());
  mainPages.forEach((page) => finalPdf.addPage(page));

  const A4_WIDTH = 595.28;
  const A4_HEIGHT = 841.89;

  const activityByUrl = {};
  studentPoints.activities.forEach((a) => {
    if (a.proofUrl) activityByUrl[a.proofUrl] = a;
  });

  const seen = new Set();
  const uniqueUrls = (certificateUrls || []).filter((url) => {
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });

  for (const url of uniqueUrls) {
    const activity = activityByUrl[url];
    const cleanUrl = url.split("?")[0];
    const ext = path.extname(cleanUrl).toLowerCase();

    try {
      const fileBytes = await downloadFile(url);

      // Detect PDF by magic bytes too (handles Cloudinary raw URLs without .pdf extension)
      const isPdfBytes =
        fileBytes.length >= 4 &&
        fileBytes[0] === 0x25 && fileBytes[1] === 0x50 && fileBytes[2] === 0x44 && fileBytes[3] === 0x46;

      if (ext === ".pdf" || isPdfBytes) {
        const certDoc = await PDFLibDocument.load(fileBytes);
        const certPages = await finalPdf.copyPages(certDoc, certDoc.getPageIndices());
        certPages.forEach((page) => finalPdf.addPage(page));
        continue;
      }

      const isPngBytes =
        fileBytes.length >= 8 &&
        fileBytes[0] === 0x89 && fileBytes[1] === 0x50 && fileBytes[2] === 0x4e && fileBytes[3] === 0x47;

      const image = isPngBytes || ext === ".png"
        ? await finalPdf.embedPng(fileBytes)
        : await finalPdf.embedJpg(fileBytes);

      const page = finalPdf.addPage([A4_WIDTH, A4_HEIGHT]);

      if (activity) {
        page.drawText(`Proof: ${activity.category} - ${activity.type} (${activity.tier})`, {
          x: 40,
          y: A4_HEIGHT - 40,
          size: 12,
        });
      }

      const maxWidth = A4_WIDTH - 80;
      const maxHeight = A4_HEIGHT - 110;
      const scale = Math.min(maxWidth / image.width, maxHeight / image.height, 1);
      const drawWidth = image.width * scale;
      const drawHeight = image.height * scale;

      page.drawImage(image, {
        x: (A4_WIDTH - drawWidth) / 2,
        y: A4_HEIGHT - 70 - drawHeight,
        width: drawWidth,
        height: drawHeight,
      });
    } catch (err) {
      continue;
    }
  }

  return finalPdf.save();
}

async function generateSAPReport(user, studentPoints, certificateUrls = []) {
  const mainPdfBuffer = await buildEvaluationSheet(user, studentPoints);
  return appendCertificates(mainPdfBuffer, studentPoints, certificateUrls);
}

module.exports = { generateSAPReport, calculateSAPMark };
