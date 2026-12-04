// Shared Excel / PDF export for tabular account reports (ledger histories,
// group statements, financial-statement schedules, Tally reports). Excel uses
// SheetJS and PDF uses @react-pdf/renderer; both are loaded on demand.

export type ReportColumn = {
  key: string;
  label: string;
  // Money columns are right-aligned and formatted with Indian grouping.
  money?: boolean;
  // Relative width in the PDF (default 1).
  width?: number;
};
export type ReportRow = Record<string, unknown> & { _style?: "total" | "heading" | "subtotal" };
export type ReportSection = {
  // Sheet name in Excel / section heading in PDF.
  name: string;
  title?: string;
  columns: ReportColumn[];
  rows: ReportRow[];
};
export type ReportDocument = {
  title: string;
  subtitle?: string; // e.g. "Period: 01 Nov 2026 to 30 Nov 2026"
  organization?: string;
  sections: ReportSection[];
  landscape?: boolean;
};

const toNumber = (value: unknown) => {
  const parsed = Number((value as any)?.$numberDecimal ?? value ?? 0);
  return Number.isFinite(parsed) ? parsed : 0;
};
export const formatAmount = (value: unknown) => {
  if (value === "" || value === null || value === undefined) return "";
  return new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(toNumber(value));
};
const safeFileName = (value: string) => value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "report";
const sheetName = (value: string, used: Set<string>) => {
  let base = value.replace(/[\\/?*[\]:]/g, " ").trim().slice(0, 31) || "Sheet";
  let name = base;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base.slice(0, 27)} (${n})`;
  used.add(name.toLowerCase());
  return name;
};

export async function exportReportExcel(doc: ReportDocument, fileName: string) {
  const XLSX = await import("xlsx");
  const workbook = XLSX.utils.book_new();
  const used = new Set<string>();
  for (const section of doc.sections) {
    const header = [
      [doc.organization ? `${doc.organization} – ${doc.title}` : doc.title],
      ...(doc.subtitle ? [[doc.subtitle]] : []),
      ...(section.title && section.title !== doc.title ? [[section.title]] : []),
      [],
      section.columns.map((column) => column.label),
    ];
    const body = section.rows.map((row) =>
      section.columns.map((column) => {
        const value = row[column.key];
        if (column.money) return value === "" || value === null || value === undefined ? "" : Math.round(toNumber(value) * 100) / 100;
        return value === null || value === undefined ? "" : String(value);
      }),
    );
    const sheet = XLSX.utils.aoa_to_sheet([...header, ...body]);
    sheet["!cols"] = section.columns.map((column) => ({ wch: column.money ? 16 : Math.max(10, Math.min(48, column.label.length + 6) * (column.width || 1)) }));
    // Money cells as numbers with two decimals.
    const firstDataRow = header.length;
    section.columns.forEach((column, columnIndex) => {
      if (!column.money) return;
      for (let rowIndex = 0; rowIndex < body.length; rowIndex++) {
        const ref = XLSX.utils.encode_cell({ r: firstDataRow + rowIndex, c: columnIndex });
        if (sheet[ref] && typeof sheet[ref].v === "number") sheet[ref].z = "#,##0.00";
      }
    });
    XLSX.utils.book_append_sheet(workbook, sheet, sheetName(section.name, used));
  }
  XLSX.writeFile(workbook, `${safeFileName(fileName)}.xlsx`);
}

export async function exportReportPdf(doc: ReportDocument, fileName: string) {
  const { Document, Page, StyleSheet, Text, View, pdf } = await import("@react-pdf/renderer");
  const styles = StyleSheet.create({
    page: { fontFamily: "Helvetica", fontSize: 7.5, padding: 24, color: "#1f2937" },
    org: { fontSize: 11, fontFamily: "Helvetica-Bold", marginBottom: 2 },
    title: { fontSize: 13, fontFamily: "Helvetica-Bold", marginBottom: 2 },
    subtitle: { fontSize: 8.5, color: "#4b5563", marginBottom: 8 },
    section: { fontSize: 9.5, fontFamily: "Helvetica-Bold", marginTop: 10, marginBottom: 4 },
    headRow: { flexDirection: "row", backgroundColor: "#e5e7eb", borderBottomWidth: 0.8, borderBottomColor: "#6b7280" },
    row: { flexDirection: "row", borderBottomWidth: 0.4, borderBottomColor: "#d1d5db" },
    totalRow: { flexDirection: "row", borderTopWidth: 0.8, borderTopColor: "#374151", borderBottomWidth: 0.8, borderBottomColor: "#374151", backgroundColor: "#f3f4f6" },
    headingRow: { flexDirection: "row", backgroundColor: "#f9fafb" },
    cell: { paddingVertical: 2.5, paddingHorizontal: 3 },
    headCell: { paddingVertical: 3, paddingHorizontal: 3, fontFamily: "Helvetica-Bold" },
    bold: { fontFamily: "Helvetica-Bold" },
    footer: { position: "absolute", bottom: 12, left: 24, right: 24, fontSize: 7, color: "#6b7280", flexDirection: "row", justifyContent: "space-between" },
  });
  const generated = new Date().toLocaleString("en-IN");
  const Report = (
    <Document title={doc.title}>
      <Page size="A4" orientation={doc.landscape === false ? "portrait" : "landscape"} style={styles.page} wrap>
        {doc.organization ? <Text style={styles.org}>{doc.organization}</Text> : null}
        <Text style={styles.title}>{doc.title}</Text>
        <Text style={styles.subtitle}>{[doc.subtitle, "Amounts in INR"].filter(Boolean).join("  ·  ")}</Text>
        {doc.sections.map((section, sectionIndex) => {
          const totalWidth = section.columns.reduce((sum, column) => sum + (column.width || 1), 0);
          const widthOf = (column: ReportColumn) => `${((column.width || 1) / totalWidth) * 100}%`;
          return (
            <View key={sectionIndex} wrap>
              {doc.sections.length > 1 || section.title ? <Text style={styles.section}>{section.title || section.name}</Text> : null}
              <View style={styles.headRow} fixed>
                {section.columns.map((column) => (
                  <Text key={column.key} style={[styles.headCell, { width: widthOf(column), textAlign: column.money ? "right" : "left" }]}>
                    {column.label}
                  </Text>
                ))}
              </View>
              {section.rows.map((row, rowIndex) => {
                const kind = row._style;
                const rowStyle = kind === "total" || kind === "subtotal" ? styles.totalRow : kind === "heading" ? styles.headingRow : styles.row;
                return (
                  <View key={rowIndex} style={rowStyle} wrap={false}>
                    {section.columns.map((column) => {
                      const value = row[column.key];
                      const text = column.money ? formatAmount(value) : value === null || value === undefined ? "" : String(value);
                      return (
                        <Text
                          key={column.key}
                          style={[styles.cell, { width: widthOf(column), textAlign: column.money ? "right" : "left" }, kind ? styles.bold : {}]}
                        >
                          {text}
                        </Text>
                      );
                    })}
                  </View>
                );
              })}
            </View>
          );
        })}
        <View style={styles.footer} fixed>
          <Text>Generated {generated}</Text>
          <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
        </View>
      </Page>
    </Document>
  );
  const blob = await pdf(Report).toBlob();
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${safeFileName(fileName)}.pdf`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
