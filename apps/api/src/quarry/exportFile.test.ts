import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";
import { buildTable, safeCell, toCsv, toXlsx, type ExportColumn, type ExportLead } from "./exportFile.js";

const columns: ExportColumn[] = [
  { key: "company_name", label: "Company" },
  { key: "website", label: "Website" },
];
const leads: ExportLead[] = [
  {
    fields: { company_name: "Acme, Dairy \"Pvt\" Ltd", website: "https://acme.test" },
    fit_score: 88,
    fit_reason: "Runs 14 chilling centres",
    qualified: true,
    sources: { company_name: [{ url: "https://acme.test/about", evidence: "e", confidence: 0.9 }] },
  },
  { fields: { company_name: "=HYPERLINK(\"http://evil\",\"x\")" }, fit_score: null, fit_reason: null, qualified: false, sources: {} },
];

describe("spreadsheet-safe cells", () => {
  it("neutralises anything a spreadsheet would run as a formula", () => {
    for (const bad of ["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\tx", "\rx"]) expect(String(safeCell(bad))).toMatch(/^'/);
    expect(safeCell("normal")).toBe("normal");
    expect(safeCell(14)).toBe(14);
    expect(safeCell(null)).toBe("");
    expect(safeCell(["a", "b"])).toBe("a, b");
  });
});

describe("the export table", () => {
  it("puts fit first and a source beside every column", () => {
    const t = buildTable(columns, leads);
    expect(t[0]).toEqual(["Fit score", "Why", "Fits profile", "Company", "Company (source)", "Website", "Website (source)"]);
    expect(t[1]).toEqual([88, "Runs 14 chilling centres", "Yes", "Acme, Dairy \"Pvt\" Ltd", "https://acme.test/about", "https://acme.test", ""]);
    expect(t[2]![3]).toBe("'=HYPERLINK(\"http://evil\",\"x\")");
  });

  it("writes CSV that quotes commas and quotes, with a byte-order mark", () => {
    const csv = toCsv(buildTable(columns, leads)).toString("utf8");
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    expect(csv).toContain('"Acme, Dairy ""Pvt"" Ltd"');
    expect(csv.split("\r\n")).toHaveLength(4); // header, 2 rows, trailing newline
  });

  it("writes an Excel file that opens and holds the same rows", async () => {
    const buf = await toXlsx(buildTable(columns, leads));
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
    const ws = wb.worksheets[0]!;
    expect(ws.rowCount).toBe(3);
    expect(ws.getRow(2).getCell(4).value).toBe("Acme, Dairy \"Pvt\" Ltd");
    expect(ws.getRow(1).font?.bold).toBe(true);
  });
});
