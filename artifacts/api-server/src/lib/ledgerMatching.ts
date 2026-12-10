// Which receivable/payable a journal line or payment belongs to. A journal's
// sourceId points into the table its sourceType names (sales_payments,
// vendor_payments, bulk_payments, contacts, ...), so it is compared with an
// accounts_receivable / accounts_payable id only for the source types whose
// sourceId is that id. Matching ids across tables put payments, receipts and
// party names on unrelated documents whenever two ids happened to be equal.

export const norm = (value: unknown) => String(value ?? "").replace(/[\uFEFF\u200B\u00A0]/g, " ").trim().replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ").toLowerCase();

// Source types whose sourceId is the accounts_receivable / accounts_payable row id.
export const AR_ID_SOURCES = new Set(["Credit Note", "AR Credit Note", "Receivables"]);
export const AP_ID_SOURCES = new Set(["Debit Note", "AP Debit Note"]);
// Source types whose sourceId is the source document the AR/AP row carries
// (row.sourceType / row.sourceId), keyed by the journal's source type.
export const AR_DOCUMENT_SOURCES: Record<string, string> = { "Sales Invoice": "Sales Invoice", "Sales Credit Note": "Sales Credit Note" };
export const AP_DOCUMENT_SOURCES: Record<string, string> = { "Purchase Invoice": "Purchase Invoice", "Purchase Return Debit Note": "Purchase Return", Payables: "Purchase Invoice" };

// Payments by id, indexed once per list (lookups run per bill x journal).
const indexes = new WeakMap<any[], Map<number, any>>();
const byId = (rows: any[]) => {
  let index = indexes.get(rows);
  if (!index) indexes.set(rows, (index = new Map(rows.map((row) => [Number(row.id), row]))));
  return index;
};

const BEFORE = new Set([" ", ":", "(", ")", ","]);
const AFTER = new Set([" ", ":", "(", ")", ",", "-"]);

// Whether a journal reference names a document number as a whole token, e.g.
// "AUTO:FLEX:PAY:1430:VP-0012" names bill 1430 but not bill 1 or 143, and
// "INV-5-P2" (a part payment) names INV-5 but "INV-50" does not.
export function referenceNamesDocument(reference: unknown, documentNumber: unknown) {
  const ref = norm(reference);
  const doc = norm(documentNumber);
  if (!ref || !doc) return false;
  // Runs per journal line x document: plain string scans, no regex.
  for (let at = ref.indexOf(doc); at !== -1; at = ref.indexOf(doc, at + 1)) {
    const before = at === 0 ? "" : ref[at - 1];
    const after = ref[at + doc.length] ?? "";
    if ((before === "" || BEFORE.has(before)) && (after === "" || AFTER.has(after))) return true;
  }
  return false;
}

// The AR/AP row a journal line's sourceId points to, when it points to one.
export function rowForSource(line: any, rows: any[], idSources: Set<string>, documentSources: Record<string, string>) {
  const sourceType = String(line?.sourceType || "");
  const documentType = documentSources[sourceType];
  if (documentType) return rows.find((row) => row.sourceType === documentType && Number(row.sourceId) === Number(line.sourceId));
  if (idSources.has(sourceType)) return rows.find((row) => Number(row.id) === Number(line.sourceId));
  return undefined;
}

// Bill numbers carried by more than one AP bill (debit notes aside) across the
// whole organization: a legacy payment naming one of them needs its vendor.
export function sharedBillNumbers(bills: any[]) {
  const seen = new Set<string>();
  const shared = new Set<string>();
  for (const bill of bills) {
    if (bill?.entryType === "Debit Note") continue;
    const number = norm(bill?.billNumber);
    if (!number) continue;
    if (seen.has(number)) shared.add(number);
    seen.add(number);
  }
  return shared;
}

// Whether a vendor payment settled this AP bill: its payableId when it has one
// (every payment since payableId was added). A legacy payment without it names
// the bill by number: the bill with that number and the payment's vendor, or,
// when its vendor is spelled differently, the only bill with that number
// (shared = sharedBillNumbers of all the organization's bills). Without
// shared, a legacy payment needs its vendor to match.
export function vendorPaymentTargetsBill(payment: any, bill: any, shared?: Set<string>) {
  if (!payment || !bill) return false;
  if (Number(payment.payableId)) return Number(payment.payableId) === Number(bill.id);
  if (norm(payment.invoiceReference) !== norm(bill.billNumber)) return false;
  if (!payment.vendorName || !bill.vendorName || norm(payment.vendorName) === norm(bill.vendorName)) return true;
  return Boolean(shared) && !shared!.has(norm(bill.billNumber));
}

// Whether a "Customer Payment" journal settled this receivable. Its sourceId is
// the sales_payments id; only legacy AR receipts (AUTO:AR:PAYMENT:) carry the
// receivable id.
export function customerPaymentJournalTargetsReceivable(journal: any, receivable: any, salesPayments: any[]) {
  if (journal?.sourceType !== "Customer Payment") return false;
  if (String(journal.reference || "").startsWith("AUTO:AR:PAYMENT:")) return Number(journal.sourceId) === Number(receivable.id);
  const payment = byId(salesPayments).get(Number(journal.sourceId));
  return Boolean(payment) && receivable.sourceType === "Sales Invoice" && Number(payment.invoiceId) === Number(receivable.sourceId);
}

const FLEX_PAY_PREFIX = "AUTO:FLEX:PAY:";

// The vendor payment a Flex "Vendor Payment" journal posted. Its sourceId is
// the vendor_payments id, never an accounts_payable id.
export function vendorPaymentForJournal(journal: any, vendorPayments: any[]) {
  if (journal?.sourceType !== "Vendor Payment") return null;
  return byId(vendorPayments).get(Number(journal.sourceId)) || null;
}

// Whether a Flex "Vendor Payment" journal settled this AP bill. The bill comes
// from the vendor payment itself: its payableId, else its invoice reference
// (and vendor, since bill numbers repeat across vendors). Comparing the
// journal's sourceId with the bill's id matched unrelated payments whose ids
// happened to collide. A journal whose payment record is gone still names the
// bill in its reference (AUTO:FLEX:PAY:<bill>:<payment number>).
export function vendorPaymentJournalTargetsBill(journal: any, bill: any, vendorPayments: any[], shared?: Set<string>) {
  if (journal?.sourceType !== "Vendor Payment") return false;
  const payment = vendorPaymentForJournal(journal, vendorPayments);
  if (payment) return vendorPaymentTargetsBill(payment, bill, shared);
  const reference = String(journal.reference || "");
  const named = journal.metadata?.invoiceReference
    || (reference.startsWith(FLEX_PAY_PREFIX) ? reference.slice(FLEX_PAY_PREFIX.length, reference.lastIndexOf(":")) : "");
  return Boolean(norm(named)) && norm(named) === norm(bill.billNumber);
}
