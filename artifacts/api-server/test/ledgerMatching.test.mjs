import assert from "node:assert/strict";
import test from "node:test";
import {
  AP_DOCUMENT_SOURCES, AP_ID_SOURCES, AR_DOCUMENT_SOURCES, AR_ID_SOURCES,
  customerPaymentJournalTargetsReceivable, referenceNamesDocument, rowForSource, sharedBillNumbers, vendorPaymentTargetsBill,
} from "../src/lib/ledgerMatching.ts";

// Every case below has a journal sourceId equal to an unrelated AR/AP row id.
const payables = [
  { id: 5, billNumber: "OB-000002", vendorName: "ANNAI", sourceType: "Opening Balance", sourceId: 77 },
  { id: 6, billNumber: "1430", vendorName: "JVP", sourceType: "Purchase Invoice", sourceId: 5 },
  { id: 7, billNumber: "DN-1", vendorName: "JVP", sourceType: "Purchase Return", sourceId: 5, entryType: "Debit Note" },
];
const receivables = [
  { id: 5, invoiceNumber: "INV-5", clientName: "Client A", sourceType: "Sales Invoice", sourceId: 9 },
  { id: 9, invoiceNumber: "INV-9", clientName: "Client B", sourceType: "Sales Invoice", sourceId: 5 },
  { id: 11, invoiceNumber: "CN-1", clientName: "Client B", sourceType: "Sales Credit Note", sourceId: 5 },
];
const ap = (line) => rowForSource(line, payables, AP_ID_SOURCES, AP_DOCUMENT_SOURCES);
const ar = (line) => rowForSource(line, receivables, AR_ID_SOURCES, AR_DOCUMENT_SOURCES);

test("bulk payments, advances and vendor payments do not borrow a bill by id", () => {
  for (const sourceType of ["Vendor Bulk Payment", "Vendor Advance", "Vendor Payment", "Manual AP Payment", "Party Set-off"])
    assert.equal(ap({ sourceType, sourceId: 5 }), undefined, sourceType);
  for (const sourceType of ["Customer Bulk Receipt", "Customer Advance", "Customer Payment", "Manual AR Receipt"])
    assert.equal(ar({ sourceType, sourceId: 5 }), undefined, sourceType);
});

test("document sources match the row carrying that document, not the row with that id", () => {
  assert.equal(ap({ sourceType: "Purchase Invoice", sourceId: 5 })?.billNumber, "1430");
  assert.equal(ap({ sourceType: "Purchase Return Debit Note", sourceId: 5 })?.billNumber, "DN-1");
  assert.equal(ar({ sourceType: "Sales Invoice", sourceId: 5 })?.invoiceNumber, "INV-9");
  assert.equal(ar({ sourceType: "Sales Credit Note", sourceId: 5 })?.invoiceNumber, "CN-1");
});

test("debit and credit note journals do carry the AR/AP row id", () => {
  assert.equal(ap({ sourceType: "AP Debit Note", sourceId: 7 })?.billNumber, "DN-1");
  assert.equal(ar({ sourceType: "AR Credit Note", sourceId: 11 })?.invoiceNumber, "CN-1");
});

test("a reference names a document only as a whole token", () => {
  assert.equal(referenceNamesDocument("AUTO:FLEX:PAY:1430:VP-0012", "1430"), true);
  assert.equal(referenceNamesDocument("PURCH:INVNO:175", "INVNO:175"), true);
  assert.equal(referenceNamesDocument("PURCH:2/11", "2/11"), true);
  assert.equal(referenceNamesDocument("INV-5 (AUTO:AR:1)", "INV-5"), true);
  assert.equal(referenceNamesDocument("AUTO:FLEX:PAY:1430:VP-0012", "1"), false);
  assert.equal(referenceNamesDocument("AUTO:FLEX:PAY:1430:VP-0012", "143"), false);
  assert.equal(referenceNamesDocument("INV-50", "INV-5"), false);
  assert.equal(referenceNamesDocument("", "INV-5"), false);
});

test("a vendor payment settles the bill it names, by payableId or bill number and vendor", () => {
  assert.equal(vendorPaymentTargetsBill({ payableId: 6, invoiceReference: "OB-000002" }, payables[0]), false);
  assert.equal(vendorPaymentTargetsBill({ payableId: 6 }, payables[1]), true);
  assert.equal(vendorPaymentTargetsBill({ invoiceReference: "1430", vendorName: "jvp" }, payables[1]), true);
  assert.equal(vendorPaymentTargetsBill({ invoiceReference: "1430", vendorName: "Other" }, payables[1]), false);
});

test("a customer payment journal settles its sales invoice's receivable, not the receivable with its id", () => {
  const salesPayments = [{ id: 5, invoiceId: 5 }];
  const journal = { sourceType: "Customer Payment", sourceId: 5, reference: "AUTO:SALES:PAY:5" };
  assert.equal(customerPaymentJournalTargetsReceivable(journal, receivables[0], salesPayments), false);
  assert.equal(customerPaymentJournalTargetsReceivable(journal, receivables[1], salesPayments), true);
  // Legacy AR receipts do carry the receivable id.
  const legacy = { sourceType: "Customer Payment", sourceId: 5, reference: "AUTO:AR:PAYMENT:5" };
  assert.equal(customerPaymentJournalTargetsReceivable(legacy, receivables[0], salesPayments), true);
  assert.equal(customerPaymentJournalTargetsReceivable(legacy, receivables[1], salesPayments), false);
});

test("a legacy vendor payment (no payableId) with a misspelt vendor still settles the only bill with its number", () => {
  const bills = [
    { id: 1, billNumber: "INV-7", vendorName: "Sri Murugan Traders" },
    { id: 2, billNumber: "100", vendorName: "Vendor A" },
    { id: 3, billNumber: "100", vendorName: "Vendor B" },
    { id: 4, billNumber: "100", vendorName: "Vendor B", entryType: "Debit Note" },
  ];
  const shared = sharedBillNumbers(bills);
  assert.deepEqual([...shared], ["100"]);
  const typo = { invoiceReference: "INV-7", vendorName: "Sri Murugan Trader" };
  assert.equal(vendorPaymentTargetsBill(typo, bills[0], shared), true);
  // Without the organization's bills, the vendor must match.
  assert.equal(vendorPaymentTargetsBill(typo, bills[0]), false);
  // A shared number goes only to the bill of the payment's vendor.
  const payB = { invoiceReference: "100", vendorName: "vendor b" };
  assert.equal(vendorPaymentTargetsBill(payB, bills[1], shared), false);
  assert.equal(vendorPaymentTargetsBill(payB, bills[2], shared), true);
  assert.equal(vendorPaymentTargetsBill({ invoiceReference: "100", vendorName: "Vendor C" }, bills[1], shared), false);
});

test("part-payment references with a -suffix still name their bill", () => {
  assert.equal(referenceNamesDocument("LIVE-AP-PARTIAL-003-P2", "LIVE-AP-PARTIAL-003"), true);
  assert.equal(referenceNamesDocument("INV-5-P1", "INV-5"), true);
  assert.equal(referenceNamesDocument("INV-50", "INV-5"), false);
  assert.equal(referenceNamesDocument("INV-5", "5"), false);
});

test("GST history lines find their document", () => {
  assert.equal(ap({ sourceType: "Payables", sourceId: 5 })?.billNumber, "1430");
  assert.equal(ar({ sourceType: "Receivables", sourceId: 9 })?.invoiceNumber, "INV-9");
});
