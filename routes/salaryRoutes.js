// module.exports = router;
const express = require("express");
const PDFDocument = require("pdfkit");
const mongoose = require("mongoose");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const { adminOnly } = require("../middleware/roleMiddleware");
const Attendance = require("../models/Attendance");
const User = require("../models/User");
const SalaryConfig = require("../models/SalaryConfig");
const MonthlySalary = require("../models/MonthlySalary");
const { getADRangeForNepaliMonth } = require("../utils/nepaliDate");

router.get("/config", protect, adminOnly, async (_req, res) => {
  try {
    res.json(await SalaryConfig.getConfig());
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.put("/config", protect, adminOnly, async (req, res) => {
  try {
    const { bonusEnabled, bonusAmount, overtimeEnabled, overtimeRate } =
      req.body;
    const config = await SalaryConfig.getConfig();
    if (bonusEnabled !== undefined) config.bonusEnabled = Boolean(bonusEnabled);
    if (bonusAmount !== undefined)
      config.bonusAmount = Math.max(0, Number(bonusAmount) || 0);
    if (overtimeEnabled !== undefined)
      config.overtimeEnabled = Boolean(overtimeEnabled);
    if (overtimeRate !== undefined)
      config.overtimeRate = Math.max(0, Number(overtimeRate) || 0);
    await config.save();
    res.json(config);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get("/overtime", protect, adminOnly, async (req, res) => {
  try {
    const nepaliYear = Number(req.query.nepaliYear);
    const nepaliMonth = Number(req.query.nepaliMonth);
    if (!nepaliYear || nepaliMonth < 1 || nepaliMonth > 12)
      return res
        .status(400)
        .json({ message: "Valid nepaliYear and nepaliMonth required" });
    const { startAD, endAD } = getADRangeForNepaliMonth(
      nepaliYear,
      nepaliMonth,
    );
    const endInclusive = new Date(endAD);
    endInclusive.setDate(endInclusive.getDate() + 1);
    const users = await User.find({ isAdmin: false, isActive: true }).select(
      "fullName email role baseSalary",
    );
    const result = await Promise.all(
      users.map(async (user) => {
        const agg = await Attendance.aggregate([
          {
            $match: {
              u: new mongoose.Types.ObjectId(String(user._id)),
              d: { $gte: startAD, $lt: endInclusive },
            },
          },
          { $group: { _id: null, totalOvertime: { $sum: "$ot" } } },
        ]);
        const overtimeMinutes = agg[0]?.totalOvertime || 0;
        return {
          _id: user._id,
          name: user.fullName,
          role: user.role,
          baseSalary: user.baseSalary || 0,
          overtimeMinutes,
          overtimeHours: Math.round((overtimeMinutes / 60) * 100) / 100,
        };
      }),
    );
    res.json(result);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// Save or replace this month's payroll. Monetary values are recalculated server-side.
router.post("/save-monthly", protect, adminOnly, async (req, res) => {
  try {
    const nepaliYear = Number(req.body.nepaliYear);
    const nepaliMonth = Number(req.body.nepaliMonth);
    const records = req.body.records;
    if (
      !nepaliYear ||
      nepaliMonth < 1 ||
      nepaliMonth > 12 ||
      !Array.isArray(records)
    )
      return res.status(400).json({
        message: "nepaliYear, nepaliMonth and records[] are required",
      });
    const config = await SalaryConfig.getConfig();
    const operations = [];
    for (const record of records) {
      if (!mongoose.isValidObjectId(record.employeeId))
        return res
          .status(400)
          .json({ message: "Every record needs a valid employeeId" });
      const employee = await User.findOne({
        _id: record.employeeId,
        isAdmin: false,
        isActive: true,
      }).select("fullName role baseSalary");
      if (!employee)
        return res
          .status(404)
          .json({ message: `Active employee not found: ${record.employeeId}` });
      const requestedBaseSalary = Number(record.baseSalary);
      if (!Number.isFinite(requestedBaseSalary) || requestedBaseSalary < 0)
        return res
          .status(400)
          .json({ message: "Every record needs a non-negative baseSalary" });
      const baseSalary = requestedBaseSalary;
      await User.updateOne({ _id: employee._id }, { $set: { baseSalary } });
      const bonus = config.bonusEnabled
        ? Math.max(0, Number(record.bonus) || 0)
        : 0;
      const overtimeHours = config.overtimeEnabled
        ? Math.max(0, Number(record.overtimeHours) || 0)
        : 0;
      const staffContribution = Math.round(baseSalary * 0.11 * 100) / 100;
      const overtimePay =
        Math.round(overtimeHours * config.overtimeRate * 100) / 100;
      const socialSecurityFund = Math.round(baseSalary * 0.2 * 100) / 100;
      const totalSalary =
        Math.round(
          (baseSalary - staffContribution + bonus + overtimePay) * 100,
        ) / 100;
      operations.push({
        updateOne: {
          filter: { employee: employee._id, nepaliYear, nepaliMonth },
          update: {
            $set: {
              employee: employee._id,
              name: employee.fullName,
              role: employee.role,
              baseSalary,
              socialSecurityFund,
              staffContribution,
              bonus,
              overtimeHours,
              overtimePay,
              totalSalary,
              nepaliYear,
              nepaliMonth,
              demo: false,
            },
          },
          upsert: true,
        },
      });
    }
    if (operations.length)
      await MonthlySalary.bulkWrite(operations, { ordered: true });
    const saved = await MonthlySalary.find({
      nepaliYear,
      nepaliMonth,
      demo: { $ne: true },
    }).sort({ name: 1 });
    res.json({ message: "Monthly salaries saved", records: saved });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

router.get("/monthly", protect, adminOnly, async (req, res) => {
  try {
    const nepaliYear = Number(req.query.nepaliYear);
    const nepaliMonth = Number(req.query.nepaliMonth);
    if (!nepaliYear || nepaliMonth < 1 || nepaliMonth > 12)
      return res
        .status(400)
        .json({ message: "Valid nepaliYear and nepaliMonth required" });
    const records = await MonthlySalary.find({
      nepaliYear,
      nepaliMonth,
      demo: { $ne: true },
    }).sort({ name: 1 });
    res.json(records);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// GET /api/salary/history — all saved monthly payroll records, grouped by pay period
router.get("/history", protect, adminOnly, async (_req, res) => {
  try {
    const records = await MonthlySalary.find({ demo: { $ne: true } })
      .sort({ nepaliYear: -1, nepaliMonth: -1, name: 1 })
      .lean();

    const byPeriod = new Map();
    for (const record of records) {
      const key = `${record.nepaliYear}-${record.nepaliMonth}`;
      if (!byPeriod.has(key)) {
        byPeriod.set(key, {
          nepaliYear: record.nepaliYear,
          nepaliMonth: record.nepaliMonth,
          savedAt: record.updatedAt || record.createdAt || null,
          totalEmployees: 0,
          totalPayroll: 0,
          totalBonus: 0,
          totalOvertimePay: 0,
          records: [],
        });
      }
      const period = byPeriod.get(key);
      period.totalEmployees += 1;
      period.totalPayroll += Number(record.totalSalary) || 0;
      period.totalBonus += Number(record.bonus) || 0;
      period.totalOvertimePay += Number(record.overtimePay) || 0;
      const recordDate = new Date(record.updatedAt || record.createdAt || 0);
      const savedDate = new Date(period.savedAt || 0);
      if (recordDate > savedDate)
        period.savedAt = record.updatedAt || record.createdAt;
      period.records.push(record);
    }

    res.json({ history: Array.from(byPeriod.values()) });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// DELETE /api/salary/history — remove a whole saved pay period from history
router.delete("/history", protect, adminOnly, async (req, res) => {
  try {
    const nepaliYear = Number(req.query.nepaliYear);
    const nepaliMonth = Number(req.query.nepaliMonth);
    if (!nepaliYear || nepaliMonth < 1 || nepaliMonth > 12)
      return res
        .status(400)
        .json({ message: "Valid nepaliYear and nepaliMonth required" });
    const result = await MonthlySalary.deleteMany({
      nepaliYear,
      nepaliMonth,
      demo: { $ne: true },
    });
    res.json({ message: "Salary history deleted", deletedCount: result.deletedCount });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

// ── Receipt PDF (same layout as the printed receipt on the sheet page) ────────
const RECEIPT_ORG = {
  name: "Mirmire Saving & Credit Co-operative Ltd.",
  address: "Tokha, Saraswati-2, Kathmandu",
  tel: "Tel: 01-5110048",
  preparedBy: "Anjali Maharjan",
  approvedBy: "Bikram Dangol",
};
const BS_MONTHS_EN = [
  "Baisakh", "Jestha", "Ashadh", "Shrawan", "Bhadra", "Ashwin",
  "Kartik", "Mangsir", "Poush", "Magh", "Falgun", "Chaitra",
];
const pdfMoney = (value) =>
  (Math.round((Number(value) || 0) * 100) / 100)
    .toFixed(2)
    .replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const pdfHours = (value) =>
  String(Math.round((Number(value) || 0) * 100) / 100).replace(
    /\B(?=(\d{3})+(?!\d))/g,
    ",",
  );
const safeFilePart = (value) =>
  String(value || "employee")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "employee";

function drawReceiptPdf(doc, record, dayNumber = 0) {
  const M = 28.35; // 10mm, same border as the printed sheet
  const W = doc.page.width - M * 2;
  const month = BS_MONTHS_EN[Number(record.nepaliMonth) - 1] || record.nepaliMonth;
  const year = record.nepaliYear;
  const FONT = "Times-Roman";
  const BOLD = "Times-Bold";

  // heading
  let y = M;
  doc.font(BOLD).fontSize(20).fillColor("#000")
    .text(RECEIPT_ORG.name, M, y, { width: W, align: "center", characterSpacing: 0.5 });
  y = doc.y + 2;
  doc.font(FONT).fontSize(12).text(RECEIPT_ORG.address, M, y, { width: W, align: "center" });
  doc.text(RECEIPT_ORG.tel, M, doc.y, { width: W, align: "center" });
  y = doc.y + 6;
  doc.lineWidth(2).moveTo(M, y).lineTo(M + W, y).stroke();
  y += 6;
  doc.font(BOLD).fontSize(14).text("Salary Receipt", M, y, { width: W / 2 - 7, align: "right" });
  doc.font(FONT).fontSize(12).text(`Period: ${month} ${year}`, M + W / 2 + 7, y + 2, { width: W / 2 - 7, align: "left" });
  y += 22;
  doc.lineWidth(1).moveTo(M, y).lineTo(M + W, y).stroke();
  y += 18;

  // employee block
  doc.font(FONT).fontSize(12).fillColor("#555").text("Employee", M, y);
  doc.font(BOLD).fillColor("#000").text(String(record.name || ""), M + 120, y);
  y += 20;
  doc.font(FONT).fillColor("#555").text("Designation", M, y);
  doc.font(BOLD).fillColor("#000").text(String(record.role || ""), M + 120, y);
  y += 30;

  // table
  const amountW = 150;
  const rowH = 26;
  const rows = [
    ["Base Salary (NPR)", pdfMoney(record.baseSalary)],
    ["Social Security Fund (20%)", pdfMoney(record.socialSecurityFund)],
    ["Staff Contribution (11%)", pdfMoney(record.staffContribution)],
    [
      "SSF Office",
      pdfMoney(
        Math.round(
          ((Number(record.socialSecurityFund) || 0) +
            (Number(record.staffContribution) || 0)) * 100,
        ) / 100,
      ),
    ],
    ["Bonus (NPR)", pdfMoney(record.bonus)],
    ["Overtime (Hrs)", pdfHours(record.overtimeHours)],
    ["Overtime Pay (NPR)", pdfMoney(record.overtimePay)],
    ["Total Salary (NPR)", pdfMoney(record.totalSalary), true],
  ];

  doc.rect(M, y, W, rowH).fill("#000");
  doc.font(BOLD).fontSize(11).fillColor("#fff");
  doc.text("Description", M + 8, y + 8, { width: W - amountW - 16, align: "left" });
  doc.text("Amount", M + W - amountW, y + 8, { width: amountW - 8, align: "right" });
  y += rowH;

  rows.forEach(([label, value, strong], i) => {
    doc.rect(M, y, W, rowH).fill(strong ? "#fffbea" : i % 2 === 0 ? "#ffffff" : "#f9f9f9");
    doc.lineWidth(0.5).strokeColor("#ccc").rect(M, y, W, rowH).stroke();
    doc.moveTo(M + W - amountW, y).lineTo(M + W - amountW, y + rowH).stroke();
    doc.fillColor("#000").font(strong ? BOLD : FONT).fontSize(12);
    doc.text(label, M + 8, y + 7, { width: W - amountW - 16, align: "left" });
    doc.font(BOLD).text(value, M + W - amountW, y + 7, { width: amountW - 8, align: "right" });
    y += rowH;
  });
  doc.strokeColor("#000");

  // footer
  y += 40;
  doc.lineWidth(1);
  doc.moveTo(M, y).lineTo(M + 160, y).stroke();
  doc.moveTo(M + W - 160, y).lineTo(M + W, y).stroke();
  doc.font(BOLD).fontSize(11).fillColor("#000").text("Prepared by", M, y + 4);
  doc.font(FONT).text(RECEIPT_ORG.preparedBy, M, doc.y);
  doc.font(BOLD).text("Approved by", M + W - 160, y + 4, { width: 160, align: "right" });
  doc.font(FONT).text(RECEIPT_ORG.approvedBy, M + W - 160, doc.y, { width: 160, align: "right" });
  const day = Number(dayNumber) || 0;
  doc.font(FONT).fontSize(11).fillColor("#555").text(
    `Date: ${month} ${day ? day + ", " : ""}${year}`,
    M + 170, y + 4, { width: W - 340, align: "center" },
  );
}

router.get(
  "/receipt/:employeeId/download",
  protect,
  adminOnly,
  async (req, res) => {
    try {
      const nepaliYear = Number(req.query.nepaliYear);
      const nepaliMonth = Number(req.query.nepaliMonth);
      if (!mongoose.isValidObjectId(req.params.employeeId))
        return res.status(400).json({ message: "Invalid employee id" });
      const record = await MonthlySalary.findOne({
        employee: req.params.employeeId,
        nepaliYear,
        nepaliMonth,
      });
      if (!record)
        return res
          .status(404)
          .json({ message: "Saved salary receipt not found" });
      const filename = `salary-receipt-${safeFilePart(record.name)}-${record.nepaliYear}-${record.nepaliMonth}.pdf`;
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="${filename}"`,
      );
      const doc = new PDFDocument({ size: "A4", margin: 28.35 });
      doc.on("error", (err) => {
        console.error("Receipt PDF error:", err);
        if (!res.headersSent) res.status(500).json({ message: "Could not create PDF" });
        else res.end();
      });
      doc.pipe(res);
      drawReceiptPdf(doc, record, Number(req.query.day) || 0);
      doc.end();
    } catch (err) {
      if (!res.headersSent) res.status(500).json({ message: err.message });
      else res.end();
    }
  },
);

router.get("/receipt/:employeeId", protect, adminOnly, async (req, res) => {
  try {
    const record = await MonthlySalary.findOne({
      employee: req.params.employeeId,
      nepaliYear: Number(req.query.nepaliYear),
      nepaliMonth: Number(req.query.nepaliMonth),
    });
    if (!record)
      return res
        .status(404)
        .json({ message: "Saved salary receipt not found" });
    res.json(record);
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
});

module.exports = router;

// module.exports = router;
// const express = require("express");
// const PDFDocument = require("pdfkit");
// const mongoose = require("mongoose");
// const router = express.Router();
// const { protect } = require("../middleware/authMiddleware");
// const { adminOnly } = require("../middleware/roleMiddleware");
// const Attendance = require("../models/Attendance");
// const User = require("../models/User");
// const SalaryConfig = require("../models/SalaryConfig");
// const MonthlySalary = require("../models/MonthlySalary");
// const { getADRangeForNepaliMonth } = require("../utils/nepaliDate");

// router.get("/config", protect, adminOnly, async (_req, res) => {
//   try {
//     res.json(await SalaryConfig.getConfig());
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// router.put("/config", protect, adminOnly, async (req, res) => {
//   try {
//     const { bonusEnabled, bonusAmount, overtimeEnabled, overtimeRate } =
//       req.body;
//     const config = await SalaryConfig.getConfig();
//     if (bonusEnabled !== undefined) config.bonusEnabled = Boolean(bonusEnabled);
//     if (bonusAmount !== undefined)
//       config.bonusAmount = Math.max(0, Number(bonusAmount) || 0);
//     if (overtimeEnabled !== undefined)
//       config.overtimeEnabled = Boolean(overtimeEnabled);
//     if (overtimeRate !== undefined)
//       config.overtimeRate = Math.max(0, Number(overtimeRate) || 0);
//     await config.save();
//     res.json(config);
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// router.get("/overtime", protect, adminOnly, async (req, res) => {
//   try {
//     const nepaliYear = Number(req.query.nepaliYear);
//     const nepaliMonth = Number(req.query.nepaliMonth);
//     if (!nepaliYear || nepaliMonth < 1 || nepaliMonth > 12)
//       return res
//         .status(400)
//         .json({ message: "Valid nepaliYear and nepaliMonth required" });
//     const { startAD, endAD } = getADRangeForNepaliMonth(
//       nepaliYear,
//       nepaliMonth,
//     );
//     const endInclusive = new Date(endAD);
//     endInclusive.setDate(endInclusive.getDate() + 1);
//     const users = await User.find({ isAdmin: false, isActive: true }).select(
//       "fullName email role baseSalary",
//     );
//     const result = await Promise.all(
//       users.map(async (user) => {
//         const agg = await Attendance.aggregate([
//           {
//             $match: {
//               u: new mongoose.Types.ObjectId(String(user._id)),
//               d: { $gte: startAD, $lt: endInclusive },
//             },
//           },
//           { $group: { _id: null, totalOvertime: { $sum: "$ot" } } },
//         ]);
//         const overtimeMinutes = agg[0]?.totalOvertime || 0;
//         return {
//           _id: user._id,
//           name: user.fullName,
//           role: user.role,
//           baseSalary: user.baseSalary || 0,
//           overtimeMinutes,
//           overtimeHours: Math.round((overtimeMinutes / 60) * 100) / 100,
//         };
//       }),
//     );
//     res.json(result);
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// // Save or replace this month's payroll. Monetary values are recalculated server-side.
// router.post("/save-monthly", protect, adminOnly, async (req, res) => {
//   try {
//     const nepaliYear = Number(req.body.nepaliYear);
//     const nepaliMonth = Number(req.body.nepaliMonth);
//     const records = req.body.records;
//     if (
//       !nepaliYear ||
//       nepaliMonth < 1 ||
//       nepaliMonth > 12 ||
//       !Array.isArray(records)
//     )
//       return res.status(400).json({
//         message: "nepaliYear, nepaliMonth and records[] are required",
//       });
//     const config = await SalaryConfig.getConfig();
//     const operations = [];
//     for (const record of records) {
//       if (!mongoose.isValidObjectId(record.employeeId))
//         return res
//           .status(400)
//           .json({ message: "Every record needs a valid employeeId" });
//       const employee = await User.findOne({
//         _id: record.employeeId,
//         isAdmin: false,
//         isActive: true,
//       }).select("fullName role baseSalary");
//       if (!employee)
//         return res
//           .status(404)
//           .json({ message: `Active employee not found: ${record.employeeId}` });
//       const requestedBaseSalary = Number(record.baseSalary);
//       if (!Number.isFinite(requestedBaseSalary) || requestedBaseSalary < 0)
//         return res
//           .status(400)
//           .json({ message: "Every record needs a non-negative baseSalary" });
//       const baseSalary = requestedBaseSalary;
//       await User.updateOne({ _id: employee._id }, { $set: { baseSalary } });
//       const bonus = config.bonusEnabled
//         ? Math.max(0, Number(record.bonus) || 0)
//         : 0;
//       const overtimeHours = config.overtimeEnabled
//         ? Math.max(0, Number(record.overtimeHours) || 0)
//         : 0;
//       const staffContribution = Math.round(baseSalary * 0.11 * 100) / 100;
//       const overtimePay =
//         Math.round(overtimeHours * config.overtimeRate * 100) / 100;
//       const socialSecurityFund = Math.round(baseSalary * 0.2 * 100) / 100;
//       const totalSalary =
//         Math.round(
//           (baseSalary - staffContribution + bonus + overtimePay) * 100,
//         ) / 100;
//       operations.push({
//         updateOne: {
//           filter: { employee: employee._id, nepaliYear, nepaliMonth },
//           update: {
//             $set: {
//               employee: employee._id,
//               name: employee.fullName,
//               role: employee.role,
//               baseSalary,
//               socialSecurityFund,
//               staffContribution,
//               bonus,
//               overtimeHours,
//               overtimePay,
//               totalSalary,
//               nepaliYear,
//               nepaliMonth,
//               demo: false,
//             },
//           },
//           upsert: true,
//         },
//       });
//     }
//     if (operations.length)
//       await MonthlySalary.bulkWrite(operations, { ordered: true });
//     const saved = await MonthlySalary.find({
//       nepaliYear,
//       nepaliMonth,
//       demo: { $ne: true },
//     }).sort({ name: 1 });
//     res.json({ message: "Monthly salaries saved", records: saved });
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// router.get("/monthly", protect, adminOnly, async (req, res) => {
//   try {
//     const nepaliYear = Number(req.query.nepaliYear);
//     const nepaliMonth = Number(req.query.nepaliMonth);
//     if (!nepaliYear || nepaliMonth < 1 || nepaliMonth > 12)
//       return res
//         .status(400)
//         .json({ message: "Valid nepaliYear and nepaliMonth required" });
//     const records = await MonthlySalary.find({
//       nepaliYear,
//       nepaliMonth,
//       demo: { $ne: true },
//     }).sort({ name: 1 });
//     res.json(records);
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// // GET /api/salary/history — all saved monthly payroll records, grouped by pay period
// router.get("/history", protect, adminOnly, async (_req, res) => {
//   try {
//     const records = await MonthlySalary.find({ demo: { $ne: true } })
//       .sort({ nepaliYear: -1, nepaliMonth: -1, name: 1 })
//       .lean();

//     const byPeriod = new Map();
//     for (const record of records) {
//       const key = `${record.nepaliYear}-${record.nepaliMonth}`;
//       if (!byPeriod.has(key)) {
//         byPeriod.set(key, {
//           nepaliYear: record.nepaliYear,
//           nepaliMonth: record.nepaliMonth,
//           savedAt: record.updatedAt || record.createdAt || null,
//           totalEmployees: 0,
//           totalPayroll: 0,
//           totalBonus: 0,
//           totalOvertimePay: 0,
//           records: [],
//         });
//       }
//       const period = byPeriod.get(key);
//       period.totalEmployees += 1;
//       period.totalPayroll += Number(record.totalSalary) || 0;
//       period.totalBonus += Number(record.bonus) || 0;
//       period.totalOvertimePay += Number(record.overtimePay) || 0;
//       const recordDate = new Date(record.updatedAt || record.createdAt || 0);
//       const savedDate = new Date(period.savedAt || 0);
//       if (recordDate > savedDate)
//         period.savedAt = record.updatedAt || record.createdAt;
//       period.records.push(record);
//     }

//     res.json({ history: Array.from(byPeriod.values()) });
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// // DELETE /api/salary/history — remove a whole saved pay period from history
// router.delete("/history", protect, adminOnly, async (req, res) => {
//   try {
//     const nepaliYear = Number(req.query.nepaliYear);
//     const nepaliMonth = Number(req.query.nepaliMonth);
//     if (!nepaliYear || nepaliMonth < 1 || nepaliMonth > 12)
//       return res
//         .status(400)
//         .json({ message: "Valid nepaliYear and nepaliMonth required" });
//     const result = await MonthlySalary.deleteMany({
//       nepaliYear,
//       nepaliMonth,
//       demo: { $ne: true },
//     });
//     res.json({ message: "Salary history deleted", deletedCount: result.deletedCount });
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// router.get(
//   "/receipt/:employeeId/download",
//   protect,
//   adminOnly,
//   async (req, res) => {
//     try {
//       const record = await MonthlySalary.findOne({
//         employee: req.params.employeeId,
//         nepaliYear: Number(req.query.nepaliYear),
//         nepaliMonth: Number(req.query.nepaliMonth),
//       });
//       if (!record)
//         return res
//           .status(404)
//           .json({ message: "Saved salary receipt not found" });
//       const filename = `salary-receipt-${record.employee}-${record.nepaliYear}-${record.nepaliMonth}.pdf`;
//       res.setHeader("Content-Type", "application/pdf");
//       res.setHeader(
//         "Content-Disposition",
//         `attachment; filename="${filename}"`,
//       );
//       const doc = new PDFDocument({ size: "A4", margin: 50 });
//       doc.pipe(res);
//       doc.fontSize(20).text("SALARY RECEIPT", { align: "center" });
//       doc.moveDown().fontSize(12).text(`Employee: ${record.name}`);
//       doc.text(`Role: ${record.role}`);
//       doc.text(`Pay period (BS): ${record.nepaliMonth}/${record.nepaliYear}`);
//       doc.moveDown();
//       const lines = [
//         ["Base Salary (NPR)", record.baseSalary],
//         ["Social Security Fund (20%)", record.socialSecurityFund],
//         ["Staff Contribution (11%)", record.staffContribution],
//         ["Bonus (NPR)", record.bonus],
//         ["Overtime (hours)", record.overtimeHours],
//         ["Overtime Pay (NPR)", record.overtimePay],
//         ["Total Salary (NPR)", record.totalSalary],
//       ];
//       lines.forEach(([label, value]) =>
//         doc.text(`${label}: ${Number(value || 0).toLocaleString("en-NP")}`),
//       );
//       doc.end();
//     } catch (err) {
//       res.status(500).json({ message: err.message });
//     }
//   },
// );

// router.get("/receipt/:employeeId", protect, adminOnly, async (req, res) => {
//   try {
//     const record = await MonthlySalary.findOne({
//       employee: req.params.employeeId,
//       nepaliYear: Number(req.query.nepaliYear),
//       nepaliMonth: Number(req.query.nepaliMonth),
//     });
//     if (!record)
//       return res
//         .status(404)
//         .json({ message: "Saved salary receipt not found" });
//     res.json(record);
//   } catch (err) {
//     res.status(500).json({ message: err.message });
//   }
// });

// module.exports = router;