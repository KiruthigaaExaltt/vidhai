import type { DeletableDocumentType } from "@/components/DeleteDocumentDialog";

export type DeleteTarget = { type: DeletableDocumentType; id: number; permission: string; label: string };

// The document a journal entry (or one of its lines) belongs to, so the
// Delete button deletes that document (reversing every journal it posted)
// rather than the journal alone. Reversed entries and reversals have none.
export function deleteTargetForJournal(entry: any): DeleteTarget | null {
  if (!entry || entry.reversed || entry.reversal || entry.reversedByEntryId || entry.reversalOfEntryId) return null;
  const sourceType = String(entry.sourceType || "");
  const sourceId = Number(entry.sourceId || 0);
  const journalId = Number(entry.journalEntryId || entry.id || 0);
  const bulkId = Number(entry.bulkPaymentId || entry.metadata?.bulkPaymentId || 0);
  if (bulkId) {
    const vendor = sourceType === "Vendor Bulk Payment";
    return { type: "bulk_payment", id: bulkId, permission: vendor ? "accounts.accounts_payable.delete" : "accounts.accounts_receivable.delete", label: entry.metadata?.bulkNumber ? `Delete ${entry.metadata.bulkNumber}` : "Delete bulk" };
  }
  const bySource: Record<string, [DeletableDocumentType, number, string]> = {
    "Manual AR Receipt": ["manual_ar_receipt", journalId, "accounts.accounts_receivable.delete"],
    "Manual AP Payment": ["manual_ap_payment", journalId, "accounts.accounts_payable.delete"],
    "Bank Cash Transaction": ["bank_cash", sourceId, "accounts.bank_cash.delete"],
    "Bank Cash Transaction Charges": ["bank_cash", sourceId, "accounts.bank_cash.delete"],
    "Sales Invoice": ["sales_invoice", sourceId, "sales.invoices.delete"],
    "Customer Payment": ["sales_payment", sourceId, "sales.payments.delete"],
    "AR Adjustment": ["receivable_adjustment", sourceId, "sales.invoices.delete"],
    "Sales Credit Note": ["sales_return", sourceId, "sales.returns.delete"],
    "Purchase Invoice": ["purchase_invoice", sourceId, "flex.purchase_invoices.delete"],
    "Vendor Payment": ["vendor_payment", sourceId, "flex.vendor_payments.delete"],
    "AR Credit Note": ["ar_entry", sourceId, "accounts.accounts_receivable.delete"],
    "AP Debit Note": ["ap_entry", sourceId, "accounts.accounts_payable.delete"],
    "Credit Note": ["ar_entry", sourceId, "accounts.accounts_receivable.delete"],
    "Debit Note": ["ap_entry", sourceId, "accounts.accounts_payable.delete"],
    // A purchase return's debit note journal carries the purchase return id.
    "Purchase Return Debit Note": ["purchase_return", sourceId, "flex.purchase_returns.delete"],
  };
  // Hand-made journals the server reverses on their own (any case / spacing).
  if (["", "manual", "journal", "tally import"].includes(sourceType.trim().toLowerCase()))
    return journalId ? { type: "journal_entry", id: journalId, permission: "accounts.journal_entries.delete", label: "Delete" } : null;
  // Legacy AR receipts were posted as "Customer Payment" against the
  // receivable (not a sales payment); they are deleted as manual receipts.
  if (sourceType === "Customer Payment" && String(entry.reference || "").startsWith("AUTO:AR:PAYMENT:"))
    return { type: "manual_ar_receipt", id: journalId, permission: "accounts.accounts_receivable.delete", label: "Delete" };
  const match = bySource[sourceType];
  if (!match || !match[1]) return null;
  return { type: match[0], id: match[1], permission: match[2], label: "Delete" };
}

// A payment shown in an AR/AP payment history.
export function deleteTargetForPayment(payment: any, side: "ar" | "ap"): DeleteTarget | null {
  if (!payment) return null;
  if (payment.bulkPaymentId)
    return { type: "bulk_payment", id: Number(payment.bulkPaymentId), permission: side === "ar" ? "accounts.accounts_receivable.delete" : "accounts.accounts_payable.delete", label: payment.bulkNumber ? `Delete bulk ${payment.bulkNumber}` : "Delete bulk payment" };
  if (payment.salesPaymentId) return { type: "sales_payment", id: Number(payment.salesPaymentId), permission: "sales.payments.delete", label: "Delete receipt" };
  if (payment.vendorPaymentId) return { type: "vendor_payment", id: Number(payment.vendorPaymentId), permission: "flex.vendor_payments.delete", label: "Delete payment" };
  if (payment.sourceType === "Manual AR Receipt" || (side === "ar" && payment.sourceType === "Customer Payment" && !payment.sourceId && !String(payment.reference || "").startsWith("AUTO:SALES:"))) return { type: "manual_ar_receipt", id: Number(payment.journalEntryId), permission: "accounts.accounts_receivable.delete", label: "Delete receipt" };
  if (payment.sourceType === "Manual AP Payment") return { type: "manual_ap_payment", id: Number(payment.journalEntryId), permission: "accounts.accounts_payable.delete", label: "Delete payment" };
  // Journal history lines (COA payment events) carry their journal's source.
  return payment.journalEntryId && payment.sourceId !== undefined ? deleteTargetForJournal(payment) : null;
}

// A Payables / Receivables row (bill, invoice, debit or credit note). Manual
// entries are deleted here; rows another document created are deleted as that
// document, which reverses the row with it. Opening balances are cleared from
// the party ledger, and pending entries are rejected instead.
export function deleteTargetForEntry(row: any, side: "ar" | "ap"): DeleteTarget | null {
  if (!row || row.approvalStatus !== "Approved") return null;
  const sourceId = Number(row.sourceId || 0);
  const isNote = row.entryType === (side === "ar" ? "Credit Note" : "Debit Note");
  switch (String(row.sourceType || "Manual")) {
    case "Manual":
      return side === "ar"
        ? { type: "ar_entry", id: Number(row.id), permission: "accounts.accounts_receivable.delete", label: "Delete" }
        : { type: "ap_entry", id: Number(row.id), permission: "accounts.accounts_payable.delete", label: "Delete" };
    case "Sales Invoice":
      return side === "ar" && sourceId ? { type: "sales_invoice", id: sourceId, permission: "sales.invoices.delete", label: "Delete invoice" } : null;
    case "Sales Credit Note":
      return side === "ar" && sourceId ? { type: "sales_return", id: sourceId, permission: "sales.returns.delete", label: "Delete return" } : null;
    case "Purchase Invoice":
      return side === "ap" && sourceId && !isNote ? { type: "purchase_invoice", id: sourceId, permission: "flex.purchase_invoices.delete", label: "Delete invoice" } : null;
    case "Purchase Return":
      return side === "ap" && sourceId ? { type: "purchase_return", id: sourceId, permission: "flex.purchase_returns.delete", label: "Delete return" } : null;
    default:
      return null;
  }
}
