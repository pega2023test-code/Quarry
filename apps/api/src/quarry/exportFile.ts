import ExcelJS from "exceljs";

export interface ExportColumn {
  key: string;
  label: string;
  type?: string;
}

export interface ExportLead {
  fields: Record<string, unknown>;
  fit_score: number | null;
  fit_reason: string | null;
  qualified: boolean;
  /** field key -> the first source of that value */
  sources: Record<string, { url: string; evidence: string | null; confidence: number | null }[]>;
}

/**
 * A spreadsheet treats a cell starting with = + - @ (or a tab/CR) as a formula. Scraped text is untrusted, so such a value is
 * written with a leading apostrophe and opens as plain text instead of running anything.
 */
export function safeCell(value: unknown): string | number | boolean {
  if (value === null || value === undefined) return "";
  if (typeof value === "number" || typeof value === "boolean") return value;
  const text = Array.isArray(value) ? value.join(", ") : typeof value === "object" ? JSON.stringify(value) : String(value);
  return /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
}

/** One header row, then a row per lead: fit first, then every column with the address it came from beside it. */
export function buildTable(columns: ExportColumn[], leads: ExportLead[]): (string | number | boolean)[][] {
  const header = ["Fit score", "Why", "Fits profile", ...columns.flatMap((c) => [c.label, `${c.label} (source)`])];
  const rows = leads.map((l) => [
    l.fit_score ?? "",
    safeCell(l.fit_reason),
    l.qualified ? "Yes" : "No",
    ...columns.flatMap((c) => [safeCell(l.fields[c.key]), safeCell(l.sources[c.key]?.[0]?.url ?? "")]),
  ]);
  return [header, ...rows];
}

function csvField(v: string | number | boolean): string {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** UTF-8 with a byte-order mark so Excel opens non-English text correctly. */
export function toCsv(table: (string | number | boolean)[][]): Buffer {
  return Buffer.from("﻿" + table.map((r) => r.map(csvField).join(",")).join("\r\n") + "\r\n", "utf8");
}

export async function toXlsx(table: (string | number | boolean)[][], sheetName = "Leads"): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet(sheetName.slice(0, 31));
  for (const row of table) ws.addRow(row);
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: "frozen", ySplit: 1 }];
  ws.columns.forEach((col) => {
    col.width = 24;
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}
