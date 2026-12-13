import { NextRequest, NextResponse } from "next/server";
import { getWebsiteEvidence } from "@/lib/scoring";
import type { LeadBusiness } from "@/lib/scoring";
import { getIssuesText, estimatePrice } from "@/lib/outreach-templates";

export const maxDuration = 30; // Excel generation can be slow

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { leads, format = "excel" } = body as {
      leads: LeadBusiness[];
      format: "excel" | "csv";
    };

    if (!leads || !Array.isArray(leads) || leads.length === 0) {
      return NextResponse.json(
        { error: "Не надано дані лідів для експорту" },
        { status: 400 }
      );
    }

    if (format === "csv") {
      return await generateCSV(leads);
    }

    return await generateExcel(leads);
  } catch (error) {
    console.error("Export API error:", error);
    const message =
      error instanceof Error ? error.message : "Помилка експорту файлу";
    return NextResponse.json(
      { error: message },
      { status: 500 }
    );
  }
}

async function generateExcel(leads: LeadBusiness[]) {
  // A dependency of exceljs reads process.umask() while loading; Cloudflare's process stub throws there.
  // It only matters for writing files to disk, which this route never does.
  try { process.umask(); } catch { process.umask = () => 0o022; }
  const { default: ExcelJS } = await import("exceljs");

  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet("Leads");

  const headers = [
    "#",
    "Name",
    "Phone",
    "Email",
    "Website",
    "Facebook",
    "Instagram",
    "Telegram",
    "Address",
    "Opening Hours",
    "Site Year",
    "Mobile Friendly",
    "SSL",
    "Score",
    "Design Score",
    "Technologies",
    "Issues",
    "Status",
    "Notes",
    "Estimated Price",
    "Price Note",
    "Contact Date",
  ];

  const headerRow = worksheet.addRow(headers);
  headerRow.font = { bold: true, color: { argb: "FFFFFF" }, size: 11 };
  headerRow.fill = {
    type: "pattern",
    pattern: "solid",
    fgColor: { argb: "333333" },
  };
  headerRow.alignment = { horizontal: "center", vertical: "middle" };
  headerRow.eachCell((cell) => {
    cell.border = {
      top: { style: "thin" },
      left: { style: "thin" },
      bottom: { style: "thin" },
      right: { style: "thin" },
    };
  });

  // Neutralize formula injection: a cell starting with = + - @ (or tab/CR) is
  // executed as a formula by Excel. OSM names/addresses are attacker-editable,
  // so prefix any such string with an apostrophe to force it to plain text.
  const safe = (v: unknown): string => {
    const str = String(v ?? "");
    return /^[=+\-@\t\r]/.test(str) ? "'" + str : str;
  };

  leads.forEach((lead, idx) => {
    const score = lead.score;
    let fill: import("exceljs").FillPattern;

    if (score === "HOT") {
      fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF0000" },
      };
    } else if (score === "WARM") {
      fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FFFF00" },
      };
    } else {
      fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "00B050" },
      };
    }

    const issuesText = getIssuesText(lead);
    const price = estimatePrice(lead);
    const siteChecked = getWebsiteEvidence(lead) === "checked";

    const row = worksheet.addRow([
      idx + 1,
      safe(lead.name),
      safe(lead.phone),
      safe(lead.email || ""),
      safe(lead.website),
      safe(lead.facebook || ""),
      safe(lead.instagram || ""),
      safe(lead.telegram || ""),
      safe(lead.address),
      safe(lead.openingHours || ""),
      lead.copyrightYear ?? "N/A",
      siteChecked ? (lead.isMobileFriendly ? "Yes" : "No") : "",
      siteChecked ? (lead.hasSsl ? "Yes" : "No") : "",
      lead.score,
      lead.designScore,
      safe(lead.technologies.join("; ")),
      safe(issuesText.replace(/\n/g, " | ")),
      lead.status || "new",
      safe(lead.notes || ""),
      price.max ? `$${price.min}-$${price.max}` : "",
      price.note,
      safe(lead.contactDate || ""),
    ]);

    const fontColor =
      score === "HOT" || score === "COLD"
        ? { argb: "FFFFFF" }
        : { argb: "000000" };

    row.eachCell((cell) => {
      cell.fill = fill;
      cell.font = { bold: true, color: fontColor, size: 11 };
      cell.border = {
        top: { style: "thin" },
        left: { style: "thin" },
        bottom: { style: "thin" },
        right: { style: "thin" },
      };
    });
  });

  worksheet.columns = [
    { width: 5 },
    { width: 28 },
    { width: 18 },
    { width: 28 },
    { width: 32 },
    { width: 32 },
    { width: 28 },
    { width: 28 },
    { width: 30 },
    { width: 22 },
    { width: 10 },
    { width: 14 },
    { width: 8 },
    { width: 8 },
    { width: 14 },
    { width: 20 },
    { width: 40 },
    { width: 14 },
    { width: 30 },
    { width: 16 },
    { width: 30 },
    { width: 14 },
  ];

  const buffer = await workbook.xlsx.writeBuffer();

  return new NextResponse(Buffer.from(buffer), {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": 'attachment; filename="leads_output.xlsx"',
    },
  });
}

async function generateCSV(leads: LeadBusiness[]) {
  const headers = [
    "Name", "Phone", "Email", "Website", "Facebook", "Instagram", "Telegram",
    "Address", "Opening Hours", "Site Year", "Mobile Friendly", "SSL",
    "Score", "Design Score", "Technologies", "Issues",
    "Status", "Notes", "Estimated Price", "Price Note", "Contact Date",
  ];

  const rows = leads.map((lead) => {
    const issuesText = getIssuesText(lead);
    const price = estimatePrice(lead);
    const siteChecked = getWebsiteEvidence(lead) === "checked";
    return [
      lead.name, lead.phone, lead.email || "", lead.website,
      lead.facebook || "", lead.instagram || "", lead.telegram || "",
      lead.address, lead.openingHours || "",
      lead.copyrightYear ?? "",
      siteChecked ? (lead.isMobileFriendly ? "Yes" : "No") : "",
      siteChecked ? (lead.hasSsl ? "Yes" : "No") : "",
      lead.score, lead.designScore,
      lead.technologies.join("; "),
      issuesText.replace(/\n/g, " | "),
      lead.status || "new",
      lead.notes || "",
      price.max ? `$${price.min}-$${price.max}` : "",
      price.note,
      lead.contactDate || "",
    ];
  });

  // Neutralize CSV formula injection: a cell starting with = + - @ (or tab/CR)
  // is executed as a formula by Excel/Sheets. Prefix with ' to force text.
  const csvCell = (cell: unknown): string => {
    let s = String(cell ?? "");
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return `"${s.replace(/"/g, '""')}"`;
  };

  const csvContent = [
    headers.join(","),
    ...rows.map((row) => row.map(csvCell).join(",")),
  ].join("\n");

  return new NextResponse(csvContent, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8-sig",
      "Content-Disposition": 'attachment; filename="leads_output.csv"',
    },
  });
}
