import assert from "node:assert/strict";
import test from "node:test";
import { vendorPaymentForJournal, vendorPaymentJournalTargetsBill } from "../src/lib/ledgerMatching.ts";

// A Flex vendor payment journal's sourceId is the vendor_payments id. Here
// vendor payment #12 (JVP & SONS, bill 1430) shares its id with ANNAI's
// opening bill #12 (OB-000002): it must not show as a payment of that bill.
const annaiOpening = { id: 12, billNumber: "OB-000002", vendorName: "ANNAI PALASTIC&PACKAGING INDUSTRIES" };
const jvpBill = { id: 40, billNumber: "1430", vendorName: "M/S JVP & SONS" };
const vendorPayments = [
  { id: 12, payableId: 40, invoiceReference: "1430", vendorName: "M/S JVP & SONS", paymentNumber: "VP-0012", settlementAccountId: 3 },
  { id: 13, payableId: null, invoiceReference: "OB-000002", vendorName: "ANNAI PALASTIC&PACKAGING INDUSTRIES", paymentNumber: "VP-0013" },
  { id: 14, payableId: null, invoiceReference: "1430", vendorName: "Someone Else", paymentNumber: "VP-0014" },
];
const journal = (sourceId, extra = {}) => ({ id: 900 + sourceId, sourceType: "Vendor Payment", sourceId, reference: "", ...extra });

test("a vendor payment whose id equals a bill's id is not that bill's payment", () => {
  assert.equal(vendorPaymentJournalTargetsBill(journal(12), annaiOpening, vendorPayments), false);
  assert.equal(vendorPaymentJournalTargetsBill(journal(12), jvpBill, vendorPayments), true);
});

test("a vendor payment without payableId matches by bill number and vendor", () => {
  assert.equal(vendorPaymentJournalTargetsBill(journal(13), annaiOpening, vendorPayments), true);
  // Same bill number, different vendor: not this bill.
  assert.equal(vendorPaymentJournalTargetsBill(journal(14), jvpBill, vendorPayments), false);
});

test("a journal whose vendor payment is gone falls back to the bill named in its reference", () => {
  const orphan = journal(99, { reference: "AUTO:FLEX:PAY:OB-000002:VP-0099" });
  assert.equal(vendorPaymentJournalTargetsBill(orphan, annaiOpening, vendorPayments), true);
  assert.equal(vendorPaymentJournalTargetsBill(orphan, jvpBill, vendorPayments), false);
  // No bill named anywhere: matches nothing, even a bill with the same id.
  assert.equal(vendorPaymentJournalTargetsBill(journal(99), { id: 99, billNumber: "X" }, vendorPayments), false);
});

test("only Vendor Payment journals are considered", () => {
  assert.equal(vendorPaymentJournalTargetsBill({ sourceType: "Manual AP Payment", sourceId: 40 }, jvpBill, vendorPayments), false);
  assert.equal(vendorPaymentForJournal({ sourceType: "Manual AP Payment", sourceId: 12 }, vendorPayments), null);
  assert.equal(vendorPaymentForJournal(journal(12), vendorPayments)?.paymentNumber, "VP-0012");
});
