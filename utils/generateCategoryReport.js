const PDFDocument = require("pdfkit");
const fs = require("fs");
const path = require("path");

const LOGO_PATH = path.join(__dirname, "..", "assets", "kec-logo.jpeg");

const COLORS = {
  headerBg: "#1a3c34",
  headerAccent: "#1a7a4c",
  tableHeaderBg: "#1a3c34",
  tableHeaderTxt: "#ffffff",
  border: "#cccccc",
  altRowBg: "#f4f7f6",
  textDark: "#1f2937",
  textMuted: "#4b5563",
};

/**
 * Format a Date to DD/MM/YYYY
 */
function formatDate(d) {
  if (!d) return "-";
  try {
    const date = new Date(d);
    if (isNaN(date.getTime())) return "-";
    const day = String(date.getDate()).padStart(2, "0");
    const mon = String(date.getMonth() + 1).padStart(2, "0");
    const yr = date.getFullYear();
    return `${day}/${mon}/${yr}`;
  } catch {
    return "-";
  }
}

/**
 * Generates a Category Report PDF Buffer (A3 Landscape, 12-14pt fonts, zero blank pages)
 */
async function generateCategoryReportPDF({
  category,
  year,
  semester,
  section,
  statusFilter,
  summary,
  records,
}) {
  return new Promise((resolve, reject) => {
    // Landscape A3: width 1190.55, height 841.89 — comfortably fits 12-14pt text
    const doc = new PDFDocument({
      size: "A3",
      layout: "landscape",
      margin: 30,
      bufferPages: true,
      autoFirstPage: true,
    });

    const chunks = [];
    doc.on("data", (chunk) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const pageWidth = doc.page.width;
    const pageHeight = doc.page.height;
    const margin = 30;
    const contentWidth = pageWidth - margin * 2;
    const bottomLimit = pageHeight - 48;

    function drawPageHeader(isFirstPage = false) {
      const barH = isFirstPage ? 74 : 52;
      doc.rect(0, 0, pageWidth, barH).fill(COLORS.headerBg);

      if (fs.existsSync(LOGO_PATH)) {
        doc.image(LOGO_PATH, margin, isFirstPage ? 10 : 6, {
          width: isFirstPage ? 52 : 40,
          height: isFirstPage ? 52 : 40,
        });
      }

      const textStartX = margin + (isFirstPage ? 64 : 50);

      if (isFirstPage) {
        doc
          .fillColor("#ffffff")
          .font("Helvetica-Bold")
          .fontSize(14)
          .text("KONGU ENGINEERING COLLEGE (Autonomous), PERUNDURAI - 638 060", textStartX, 12, {
            width: contentWidth - 70,
            lineBreak: false,
          });
        doc
          .font("Helvetica")
          .fontSize(12)
          .fillColor("#d8e8e0")
          .text("DEPARTMENT OF INFORMATION TECHNOLOGY — STUDENT ACTIVITY POINTS (SAP)", textStartX, 32, {
            width: contentWidth - 70,
            lineBreak: false,
          });
        doc
          .font("Helvetica-Bold")
          .fontSize(12)
          .fillColor("#6ee7b7")
          .text(`CATEGORY REPORT: ${category || "All Categories"}`, textStartX, 50, {
            width: contentWidth - 70,
            ellipsis: true,
            lineBreak: false,
          });
      } else {
        doc
          .fillColor("#ffffff")
          .font("Helvetica-Bold")
          .fontSize(14)
          .text("KONGU ENGINEERING COLLEGE — DEPARTMENT OF INFORMATION TECHNOLOGY", textStartX, 10, {
            width: contentWidth - 60,
            lineBreak: false,
          });
        doc
          .font("Helvetica")
          .fontSize(12)
          .fillColor("#d8e8e0")
          .text(`SAP Category Report: ${category || "All Categories"}`, textStartX, 30, {
            width: contentWidth - 60,
            ellipsis: true,
            lineBreak: false,
          });
      }

      doc.fillColor(COLORS.textDark);
    }

    drawPageHeader(true);
    let y = 86;

    // Filter Badges Bar
    const yrLabel = year ? `Year: ${year}` : "All Years";
    const semLabel = semester ? `Sem: ${semester}` : "All Semesters";
    const secLabel = section ? `Sec: ${section}` : "All Sections";
    const statusLabel = statusFilter ? `Status: ${statusFilter}` : "All Records";
    const dateGenerated = `Generated: ${new Date().toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric",
    })}`;

    doc.rect(margin, y, contentWidth, 28).fill("#f0fdf4");
    doc.rect(margin, y, contentWidth, 28).strokeColor("#bbf7d0").lineWidth(0.5).stroke();

    doc.font("Helvetica-Bold").fontSize(12).fillColor(COLORS.headerAccent);
    doc.text(
      `Filters:  [ ${yrLabel} ]   [ ${semLabel} ]   [ ${secLabel} ]   [ ${statusLabel} ]`,
      margin + 10,
      y + 7,
      { width: contentWidth - 260, ellipsis: true, lineBreak: false }
    );
    doc.font("Helvetica").fontSize(12).fillColor(COLORS.textMuted);
    doc.text(dateGenerated, pageWidth - margin - 240, y + 7, {
      width: 230,
      align: "right",
      lineBreak: false,
    });

    y += 38;

    // Summary Statistics KPI Row
    const kpiWidth = (contentWidth - 32) / 5;
    const kpiHeight = 52;
    const kpis = [
      { label: "Total Submissions", val: String(summary.totalSubmissions || records.length), color: "#1e3a8a" },
      { label: "Participants", val: String(summary.totalParticipants || 0), color: "#065f46" },
      { label: "Winners / Prizes", val: String(summary.totalWinners || 0), color: "#b45309" },
      {
        label: "Cash Prize",
        val: `${summary.totalCashPrizeWinners || 0} (Rs.${(summary.totalCashPrizeAmount || 0).toLocaleString("en-IN")})`,
        color: "#15803d",
      },
      { label: "Approved Points", val: String(summary.totalPointsApproved || 0), color: "#4338ca" },
    ];

    kpis.forEach((kpi, idx) => {
      const kpiX = margin + idx * (kpiWidth + 8);
      doc.rect(kpiX, y, kpiWidth, kpiHeight).fill("#ffffff");
      doc.rect(kpiX, y, kpiWidth, kpiHeight).strokeColor(COLORS.border).lineWidth(0.5).stroke();

      doc.font("Helvetica").fontSize(12).fillColor(COLORS.textMuted);
      doc.text(kpi.label, kpiX + 4, y + 8, { width: kpiWidth - 8, align: "center", lineBreak: false });

      doc.font("Helvetica-Bold").fontSize(14).fillColor(kpi.color);
      doc.text(kpi.val, kpiX + 4, y + 27, { width: kpiWidth - 8, align: "center", ellipsis: true, lineBreak: false });
    });

    y += kpiHeight + 16;

    // Class-Wise Summary Mini Table (if available)
    if (summary.classBreakdown && Object.keys(summary.classBreakdown).length > 0) {
      const classes = Object.keys(summary.classBreakdown).sort();
      const classCols = [
        { label: "Class", w: 150, align: "left" },
        { label: "Participants", w: 120, align: "center" },
        { label: "Winners", w: 110, align: "center" },
        { label: "Cash Winners", w: 130, align: "center" },
        { label: "Cash Prize (Rs.)", w: 160, align: "right" },
        { label: "Total Points", w: 120, align: "center" },
      ];
      const miniW = classCols.reduce((s, c) => s + c.w, 0);

      doc.font("Helvetica-Bold").fontSize(13).fillColor(COLORS.headerBg);
      doc.text("Class-Wise Breakdown Summary:", margin, y, { lineBreak: false });
      y += 20;

      const cHeaderH = 26;
      doc.rect(margin, y, miniW, cHeaderH).fill("#e2e8f0");
      let cx = margin;
      doc.font("Helvetica-Bold").fontSize(12).fillColor("#1e293b");
      classCols.forEach((col) => {
        doc.text(col.label, cx + 6, y + 6, { width: col.w - 12, align: col.align, lineBreak: false });
        cx += col.w;
      });
      y += cHeaderH;

      classes.forEach((cName, cIdx) => {
        const rowH = 24;
        if (y + rowH > bottomLimit) {
          doc.addPage();
          drawPageHeader(false);
          y = 66;
        }
        const item = summary.classBreakdown[cName];
        const rowBg = cIdx % 2 === 0 ? "#ffffff" : "#f8fafc";
        doc.rect(margin, y, miniW, rowH).fill(rowBg);
        doc.rect(margin, y, miniW, rowH).strokeColor("#cbd5e1").lineWidth(0.3).stroke();

        cx = margin;
        doc.font("Helvetica-Bold").fontSize(12).fillColor("#1e293b");
        doc.text(cName, cx + 6, y + 5, { width: classCols[0].w - 12, align: "left", ellipsis: true, lineBreak: false });
        cx += classCols[0].w;

        doc.font("Helvetica").fontSize(12).fillColor("#334155");
        doc.text(String(item.participants || 0), cx + 6, y + 5, { width: classCols[1].w - 12, align: "center", lineBreak: false });
        cx += classCols[1].w;

        doc.font("Helvetica-Bold").fillColor(item.winners > 0 ? "#b45309" : "#64748b");
        doc.text(String(item.winners || 0), cx + 6, y + 5, { width: classCols[2].w - 12, align: "center", lineBreak: false });
        cx += classCols[2].w;

        doc.fillColor(item.cashWinners > 0 ? "#15803d" : "#64748b");
        doc.text(String(item.cashWinners || 0), cx + 6, y + 5, { width: classCols[3].w - 12, align: "center", lineBreak: false });
        cx += classCols[3].w;

        doc.text(`Rs.${(item.cashAmount || 0).toLocaleString("en-IN")}`, cx + 6, y + 5, {
          width: classCols[4].w - 12,
          align: "right",
          lineBreak: false,
        });
        cx += classCols[4].w;

        doc.font("Helvetica-Bold").fillColor("#1e3a8a");
        doc.text(String(item.points || 0), cx + 6, y + 5, { width: classCols[5].w - 12, align: "center", lineBreak: false });

        y += rowH;
      });

      y += 18;
    }

    // Columns sized to fill A3 landscape contentWidth (~1130 pt) at 12pt font
    const columns = [
      { label: "S.No", w: 46, align: "center" },
      { label: "Roll No.", w: 90, align: "center" },
      { label: "Student Name", w: 140, align: "left" },
      { label: "Class", w: 62, align: "center" },
      { label: "Sem", w: 44, align: "center" },
      { label: "Date", w: 86, align: "center" },
      { label: "College", w: 130, align: "left" },
      { label: "Event / Paper Title", w: 162, align: "left" },
      { label: "Location", w: 84, align: "center" },
      { label: "Result", w: 82, align: "center" },
      { label: "Cash", w: 72, align: "right" },
      { label: "Pts", w: 46, align: "center" },
      { label: "Status", w: 86, align: "center" },
    ];

    const tableHeaderH = 28;
    const rowH = 24;

    if (y + 22 + tableHeaderH + (records.length > 0 ? rowH : 0) > bottomLimit) {
      doc.addPage();
      drawPageHeader(false);
      y = 66;
    }

    doc.font("Helvetica-Bold").fontSize(13).fillColor(COLORS.headerBg);
    doc.text(`Student Participation & Award Details (${records.length} Submissions):`, margin, y, { lineBreak: false });
    y += 22;

    function drawTableHeader() {
      doc.rect(margin, y, contentWidth, tableHeaderH).fill(COLORS.tableHeaderBg);
      let colX = margin;
      doc.font("Helvetica-Bold").fontSize(12).fillColor(COLORS.tableHeaderTxt);
      columns.forEach((col) => {
        doc.text(col.label, colX + 3, y + 7, { width: col.w - 6, align: col.align, lineBreak: false });
        colX += col.w;
      });
      y += tableHeaderH;
    }

    drawTableHeader();

    records.forEach((rec, idx) => {
      if (y + rowH > bottomLimit) {
        doc.addPage();
        drawPageHeader(false);
        y = 66;
        drawTableHeader();
      }

      const rowBg = idx % 2 === 0 ? "#ffffff" : COLORS.altRowBg;
      doc.rect(margin, y, contentWidth, rowH).fill(rowBg);
      doc.rect(margin, y, contentWidth, rowH).strokeColor(COLORS.border).lineWidth(0.3).stroke();

      let colX = margin;
      doc.font("Helvetica").fontSize(12).fillColor(COLORS.textDark);
      doc.text(String(idx + 1), colX + 2, y + 5, { width: columns[0].w - 4, align: "center", lineBreak: false });
      colX += columns[0].w;

      doc.font("Helvetica-Bold").fontSize(12).fillColor(COLORS.textDark);
      doc.text(rec.rollNumber || "-", colX + 2, y + 5, { width: columns[1].w - 4, align: "center", ellipsis: true, lineBreak: false });
      colX += columns[1].w;

      doc.font("Helvetica").fontSize(12).fillColor(COLORS.textDark);
      doc.text(rec.studentName || rec.name || "-", colX + 4, y + 5, { width: columns[2].w - 8, ellipsis: true, lineBreak: false });
      colX += columns[2].w;

      const yrRoman = rec.year === 1 ? "I" : rec.year === 2 ? "II" : rec.year === 3 ? "III" : "IV";
      doc.text(`${yrRoman}-${rec.section || "A"}`, colX + 2, y + 5, { width: columns[3].w - 4, align: "center", lineBreak: false });
      colX += columns[3].w;

      doc.text(String(rec.semester || 1), colX + 2, y + 5, { width: columns[4].w - 4, align: "center", lineBreak: false });
      colX += columns[4].w;

      doc.text(formatDate(rec.eventDate), colX + 2, y + 5, { width: columns[5].w - 4, align: "center", lineBreak: false });
      colX += columns[5].w;

      doc.text(rec.collegeName || "KEC", colX + 4, y + 5, { width: columns[6].w - 8, ellipsis: true, lineBreak: false });
      colX += columns[6].w;

      doc.text(rec.title || rec.type || "-", colX + 4, y + 5, { width: columns[7].w - 8, ellipsis: true, lineBreak: false });
      colX += columns[7].w;

      const locText = rec.insideOrOutside === "Outside KEC" ? "Outside" : "Inside";
      doc.text(locText, colX + 2, y + 5, { width: columns[8].w - 4, align: "center", ellipsis: true, lineBreak: false });
      colX += columns[8].w;

      const isWinner = rec.participationStatus === "Winner" || rec.type?.toLowerCase().includes("prize");
      doc.font(isWinner ? "Helvetica-Bold" : "Helvetica").fillColor(isWinner ? "#b45309" : COLORS.textDark);
      doc.text(isWinner ? "Winner" : (rec.participationStatus || "Participant"), colX + 2, y + 5, {
        width: columns[9].w - 4,
        align: "center",
        ellipsis: true,
        lineBreak: false,
      });
      colX += columns[9].w;

      const hasCash = rec.hasCashPrize && rec.cashPrizeAmount > 0;
      doc.font(hasCash ? "Helvetica-Bold" : "Helvetica").fillColor(hasCash ? "#15803d" : "#64748b");
      doc.text(hasCash ? `Rs.${rec.cashPrizeAmount}` : "-", colX + 2, y + 5, {
        width: columns[10].w - 6,
        align: "right",
        ellipsis: true,
        lineBreak: false,
      });
      colX += columns[10].w;

      const pts = rec.currentStage === "completed" ? rec.pointsApproved : rec.pointsClaimed;
      doc.font("Helvetica-Bold").fillColor(pts > 0 ? "#1a7a4c" : "#64748b");
      doc.text(String(pts || 0), colX + 2, y + 5, { width: columns[11].w - 4, align: "center", lineBreak: false });
      colX += columns[11].w;

      const isCompleted = rec.currentStage === "completed";
      doc.font("Helvetica").fontSize(12).fillColor(isCompleted ? "#065f46" : "#b45309");
      const statText = isCompleted ? "VERIFIED" : String(rec.currentStage || "PENDING").toUpperCase();
      doc.text(statText, colX + 2, y + 5, { width: columns[12].w - 4, align: "center", ellipsis: true, lineBreak: false });

      y += rowH;
    });

    // Signature Block — stays on same page whenever space allows
    if (y + 52 > bottomLimit) {
      doc.addPage();
      drawPageHeader(false);
      y = 70;
    }

    y += 28;
    doc.font("Helvetica-Bold").fontSize(13).fillColor(COLORS.textDark);
    doc.text("Class Advisor Signature: _______________________", margin + 20, y, { lineBreak: false });
    doc.text("Head of Department (IT): _______________________", pageWidth - margin - 380, y, { lineBreak: false });

    // Stamp page numbers with bottom margin temporarily zeroed so PDFKit NEVER adds blank pages
    const range = doc.bufferedPageRange();
    for (let i = range.start; i < range.start + range.count; i++) {
      doc.switchToPage(i);
      const savedBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .font("Helvetica")
        .fontSize(12)
        .fillColor("#64748b")
        .text(
          `Page ${i + 1} of ${range.count}   |   Kongu Engineering College — SAP Evaluation System`,
          margin,
          pageHeight - 30,
          { width: contentWidth, align: "center", lineBreak: false }
        );
      doc.page.margins.bottom = savedBottom;
    }

    doc.end();
  });
}

module.exports = { generateCategoryReportPDF, formatDate };
