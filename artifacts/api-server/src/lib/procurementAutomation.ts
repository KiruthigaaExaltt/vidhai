import { and, db, eq } from "@workspace/db";
import {
  accountsPayableTable,
  chartOfAccountsTable,
  journalEntriesTable,
  journalLinesTable,
  purchaseInvoicesTable,
} from "@workspace/db";

const round = (value: unknown) => Math.round(Number(value || 0) * 100) / 100;

const postingAccounts = [
  ["5100", "Purchase Expense", "Expense"],
  ["2100", "Accounts Payable", "Liability"],
] as const;

export function isPurchaseInvoiceMatched(matchStatus: unknown) {
  return ["2-Way Match", "3-Way Match", "Matched"].includes(
    String(matchStatus || ""),
  );
}

// An invoice reaches the ledger, Payables and payments when it matches its
// PO/GRN, or when posting was approved regardless of the match: every invoice
// created since the match gate was lifted, or an older one marked complete.
export function isPurchaseInvoicePostable(invoice: any) {
  // A deleted (reversed) invoice must never be re-posted by reconciliation.
  if (invoice?.status === "Cancelled") return false;
  return (
    isPurchaseInvoiceMatched(invoice?.matchStatus) ||
    invoice?.postingApproved === true
  );
}

async function ensurePayable(
  tx: any,
  organizationId: number,
  invoice: any,
  journalEntryId: number,
  userId?: number,
) {
  const existingPayables = await tx
    .select()
    .from(accountsPayableTable)
    .where(
      and(
        eq(accountsPayableTable.organizationId, organizationId),
        eq(accountsPayableTable.sourceType, "Purchase Invoice"),
        eq(accountsPayableTable.sourceId, invoice.id),
      ),
    );
  if (existingPayables.length) return;
  const total = round(invoice.amount);
  await tx.insert(accountsPayableTable).values({
    organizationId,
    vendorId: Number(invoice.vendorId) || null,
    vendorName: invoice.vendorName,
    billNumber: invoice.invoiceNumber,
    billDate: invoice.invoiceDate,
    dueDate: invoice.dueDate || invoice.invoiceDate,
    amount: total,
    paidAmount: invoice.status === "Paid" ? total : 0,
    adjustedAmount: 0,
    status: invoice.status === "Paid" ? "Paid" : "Pending",
    approvalStatus: "Approved",
    approvalLevel: 1,
    requiredApprovals: 1,
    approvedByUserIds: JSON.stringify(userId ? [userId] : []),
    entryType: "Bill",
    notes: `From matched purchase invoice ${invoice.invoiceNumber}`,
    journalEntryId,
    sourceType: "Purchase Invoice",
    sourceId: invoice.id,
  });
}

export async function postMatchedPurchaseInvoice(
  organizationId: number,
  invoiceId: number,
  userId?: number,
) {
  const [invoice] = await db
    .select()
    .from(purchaseInvoicesTable)
    .where(
      and(
        eq(purchaseInvoicesTable.organizationId, organizationId),
        eq(purchaseInvoicesTable.id, invoiceId),
      ),
    )
    .limit(1);
  if (!invoice || !isPurchaseInvoicePostable(invoice)) return null;
  const findPayable = async () => {
    const [payable] = await db
      .select()
      .from(accountsPayableTable)
      .where(
        and(
          eq(accountsPayableTable.organizationId, organizationId),
          eq(accountsPayableTable.sourceType, "Purchase Invoice"),
          eq(accountsPayableTable.sourceId, invoice.id),
        ),
      )
      .limit(1);
    return payable;
  };
  // Fast path (reconcile calls this for every invoice): the invoice's own
  // journal and its payable both exist, so there is nothing to do.
  if (invoice.isPostedToLedger && invoice.journalEntryId) {
    const [linked] = await db
      .select()
      .from(journalEntriesTable)
      .where(
        and(
          eq(journalEntriesTable.organizationId, organizationId),
          eq(journalEntriesTable.id, Number(invoice.journalEntryId)),
        ),
      )
      .limit(1);
    if (
      linked &&
      linked.sourceType === "Purchase Invoice" &&
      Number(linked.sourceId) === Number(invoice.id) &&
      (await findPayable())
    )
      return invoice;
  }
  const existingJournals = await db
    .select()
    .from(journalEntriesTable)
    .where(eq(journalEntriesTable.organizationId, organizationId));
  // Invoice numbers have not always been unique across vendors, so a journal
  // belongs to this invoice only via sourceId. The PURCH:<invoiceNumber> reference is a
  // fallback for legacy journals that never recorded a sourceId; a journal that
  // already names another invoice must never be reused.
  const ownsInvoice = (entry: any) =>
    entry.sourceType === "Purchase Invoice" &&
    Number(entry.sourceId) === Number(invoice.id);
  const isUnlinkedLegacy = (entry: any) =>
    !entry.sourceId && entry.reference === `PURCH:${invoice.invoiceNumber}`;
  const existingJournal =
    existingJournals.find(ownsInvoice) ||
    existingJournals.find(
      (entry: any) =>
        isUnlinkedLegacy(entry) &&
        Number(entry.id) === Number(invoice.journalEntryId),
    ) ||
    (invoice.journalEntryId ? undefined : existingJournals.find(isUnlinkedLegacy));
  if (existingJournal) {
    const payable = await findPayable();
    if (
      payable &&
      invoice.isPostedToLedger &&
      Number(invoice.journalEntryId) === Number(existingJournal.id)
    )
      return invoice;
    // Already journaled: make sure the payable exists too, since earlier
    // versions could mark an invoice posted without ever creating its bill.
    return db.transaction(async (tx) => {
      if (!existingJournal.sourceId)
        await tx
          .update(journalEntriesTable)
          .set({ sourceType: "Purchase Invoice", sourceId: invoice.id })
          .where(eq(journalEntriesTable.id, existingJournal.id));
      await ensurePayable(tx, organizationId, invoice, existingJournal.id, userId);
      const [updated] = await tx
        .update(purchaseInvoicesTable)
        .set({ isPostedToLedger: true, journalEntryId: existingJournal.id })
        .where(eq(purchaseInvoicesTable.id, invoice.id))
        .returning();
      return updated;
    });
  }

  let existingAccounts = await db
    .select()
    .from(chartOfAccountsTable)
    .where(eq(chartOfAccountsTable.organizationId, organizationId));
  for (const [accountCode, accountName, accountType] of postingAccounts) {
    const existing = existingAccounts.find((entry: any) => entry.accountCode === accountCode || String(entry.accountName || "").trim().toLowerCase() === accountName.toLowerCase());
    if (existing && existing.accountCode !== accountCode) {
      await db.update(chartOfAccountsTable).set({ accountCode, accountName, accountType, normalizedAccountCode: accountCode.toLowerCase(), normalizedAccountName: accountName.toLowerCase(), groupName: accountType, tallyLedgerName: accountName, tallyGroupName: accountType } as any).where(eq(chartOfAccountsTable.id, existing.id));
      existing.accountCode = accountCode;
      existing.accountName = accountName;
      existing.accountType = accountType;
    }
    if (!existing) {
      const [created] = await db.insert(chartOfAccountsTable).values({
        organizationId,
        accountCode,
        accountName,
        accountType,
        normalizedAccountCode: accountCode.toLowerCase(),
        normalizedAccountName: accountName.toLowerCase(),
        groupName: accountType,
        tallyLedgerName: accountName,
        tallyGroupName: accountType,
        currentBalance: 0,
        isActive: true,
      } as any).returning();
      existingAccounts = [...existingAccounts, created];
    }
  }
  
  const account = (code: string) => {
    const found = existingAccounts.find((entry: any) => entry.accountCode === code);
    if (!found) throw new Error(`Required account ${code} not configured`);
    return found;
  };
  const total = round(invoice.amount);
  const lines = [
    [account("5100"), total, 0],
    [account("2100"), 0, total],
  ].filter(([, debit, credit]) => Number(debit) > 0 || Number(credit) > 0) as any[];
  const debitTotal = round(lines.reduce((sum, line) => sum + Number(line[1]), 0));
  if (Math.abs(debitTotal - total) > 0.01) {
    throw new Error("Purchase invoice tax breakdown does not balance");
  }

  return db.transaction(async (tx) => {
    const [journal] = await tx
      .insert(journalEntriesTable)
      .values({
        organizationId,
        entryDate: invoice.invoiceDate,
        reference: `PURCH:${invoice.invoiceNumber}`,
        description: `Purchase invoice ${invoice.invoiceNumber}`,
        totalDebit: total,
        totalCredit: total,
        status: "Posted",
        sourceType: "Purchase Invoice",
        sourceId: invoice.id,
        createdByUserId: userId,
      })
      .returning();
    for (const [ledgerAccount, debit, credit] of lines) {
      await tx.insert(journalLinesTable).values({
        organizationId,
        journalEntryId: journal.id,
        accountId: ledgerAccount.id,
        accountCode: ledgerAccount.accountCode,
        accountName: ledgerAccount.accountName,
        debit,
        credit,
        memo: invoice.invoiceNumber,
      });
      await tx
        .update(chartOfAccountsTable)
        .set({
          currentBalance: round(
            Number(ledgerAccount.currentBalance || 0) + debit - credit,
          ),
        })
        .where(eq(chartOfAccountsTable.id, ledgerAccount.id));
    }
    await ensurePayable(tx, organizationId, invoice, journal.id, userId);
    const [updated] = await tx
      .update(purchaseInvoicesTable)
      .set({ isPostedToLedger: true, journalEntryId: journal.id })
      .where(eq(purchaseInvoicesTable.id, invoice.id))
      .returning();
    return updated;
  });
}
