// Deleting a posted document = reversing it.
//
// Every posted document (sales, purchase, accounts, inventory) is deleted by
// posting the opposite of what it did, dated the day the deletion executes:
//  - its journal entries get a mirror (reversing) journal; the originals stay,
//  - the stock / vault quantities it moved are moved back,
//  - the open-item records it changed (invoice / bill paid amounts, statuses)
//    are put back, and anything it created automatically is undone too.
// Documents that something else depends on are refused with the list of
// those dependents ("blockers"), which must be deleted first.
//
// Each handler describes one document type: how to load it, which permission
// scope governs it, what deleting it will do (preview) and how to do it
// (execute, always inside one transaction).

import {
  accountsPayableTable,
  accountsReceivableTable,
  and,
  bankCashTransactionsTable,
  bulkPaymentsTable,
  casingSoilInventorySourcesTable,
  casingSoilTransactionsTable,
  db,
  deliveryChallanItemsTable,
  deliveryChallansTable,
  eq,
  goodsReceiptsTable,
  growBagInventorySourcesTable,
  inventoryAdjustmentsTable,
  inventoryLocationsTable,
  inventoryMovementsTable,
  inventoryTable,
  journalEntriesTable,
  materialsTable,
  partyLedgerEntriesTable,
  purchaseInvoicesTable,
  purchaseOrdersTable,
  purchaseReturnsTable,
  salesInvoicesTable,
  salesPaymentsTable,
  salesReceivableAdjustmentsTable,
  salesReturnItemsTable,
  salesReturnsTable,
  spawnEntriesTable,
  spawnVaultTransactionsTable,
  vaultSalesReservationsTable,
  vendorPaymentsTable,
} from "@workspace/db";
import { round2 as m, payableStatuses, receivableStatus } from "./bulkPayments";
import { recalculateInvoiceAccounting } from "./salesAccounting";
import { growBagExternalSourceKey } from "./growBagVault";
import { postReversalJournal } from "../routes/accounts";

export type ReversalContext = {
  org: number;
  userId: number;
  date: string; // YYYY-MM-DD, the deletion date
  reason: string;
};
export type ReversalPreview = {
  documentNumber: string;
  summary: string;
  effects: string[];
  blockers: string[];
};
export type ReversalResult = { description: string; reversalJournalIds: number[]; details: string[] };
export type ReversalHandler = {
  label: string;
  moduleName: string;
  scope: (doc: any) => string;
  load: (database: any, org: number, id: number) => Promise<any | null>;
  preview: (database: any, org: number, doc: any) => Promise<ReversalPreview>;
  execute: (tx: any, ctx: ReversalContext, doc: any) => Promise<ReversalResult>;
};

const norm = (value: unknown) => String(value ?? "").trim().toLowerCase();
const qty = (value: unknown) => Math.round(Number(value ?? 0) * 10000) / 10000 || 0;
const fail = (message: string, status = 409) => Object.assign(new Error(message), { status });
const first = async (query: any) => ((await query.limit(1)) as any[])[0];
const all = async (database: any, table: any, org?: number) =>
  (org === undefined || !(table as any).organizationId
    ? await database.select().from(table)
    : await database.select().from(table).where(eq((table as any).organizationId, org))) as any[];
const isDead = (status: unknown) => ["cancelled", "rejected", "reversed", "deleted"].includes(norm(status));
const formatMoney = (value: unknown) => m(value).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Mirror a journal entry unless it is missing or already reversed.
async function reverseJournal(tx: any, ctx: ReversalContext, journalId: unknown, what: string, out: ReversalResult) {
  const id = Number(journalId || 0);
  if (!id) return null;
  const [entry] = await tx.select().from(journalEntriesTable)
    .where(and(eq(journalEntriesTable.organizationId, ctx.org), eq(journalEntriesTable.id, id))).limit(1);
  if (!entry || entry.reversedByEntryId || entry.reversalOfEntryId) return null;
  const reversal = await postReversalJournal(tx, ctx.org, id, {
    date: ctx.date, reason: ctx.reason, userId: ctx.userId,
    description: `Reversal of ${entry.description || entry.reference} (deleted ${what})`,
  });
  out.reversalJournalIds.push(Number(reversal.id));
  out.details.push(`reversed journal ${entry.reference} with ${reversal.reference}`);
  return reversal;
}

async function journalLabel(database: any, org: number, journalId: unknown) {
  const id = Number(journalId || 0);
  if (!id) return "";
  const entry = await first(database.select().from(journalEntriesTable)
    .where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.id, id))));
  if (!entry) return "";
  return entry.reversedByEntryId ? "" : entry.reference;
}

// ── Advances applied to invoices / bills ────────────────────────────────────
const ADVANCE_ADJUSTMENT = "Advance Adjustment";
const appliedPiecesFor = async (database: any, org: number, kind: "ar" | "ap", documentRowIds: number[]) => {
  const ids = new Set(documentRowIds.map(Number));
  return (await all(database, partyLedgerEntriesTable, org))
    .filter((row) => row.appliedJournalEntryId && ids.has(Number(kind === "ar" ? row.linkedArId : row.linkedApId)));
};
const appliedTotal = (pieces: any[]) => m(pieces.reduce((sum, row) => sum + m(row.amount), 0));

// Undoes advances the user applied to documents: reverses each "Advance
// Adjustment" journal (dated the deletion date), removes the receipt/payment
// record it created, reopens the document by that amount and makes the
// advance available again (merged back into what is left of it).
async function releaseAppliedAdvances(tx: any, ctx: ReversalContext, pieces: any[], out: ReversalResult) {
  for (const piece of pieces) {
    const journalId = Number(piece.appliedJournalEntryId || 0);
    if (!journalId) continue;
    const amount = m(piece.amount);
    const isClient = norm(piece.partyType) !== "vendor";
    const journal = await first(tx.select().from(journalEntriesTable)
      .where(and(eq(journalEntriesTable.organizationId, ctx.org), eq(journalEntriesTable.id, journalId))));
    const documentNumber = journal?.metadata?.documentNumber || "the document";
    await reverseJournal(tx, ctx, journalId, `advance application ${journal?.reference || ""}`.trim(), out);
    if (isClient) {
      const payments = (await tx.select().from(salesPaymentsTable)).filter((row: any) => Number(row.journalEntryId) === journalId);
      for (const payment of payments) await tx.delete(salesPaymentsTable).where(eq(salesPaymentsTable.id, payment.id));
      for (const invoiceId of new Set<number>(payments.map((row: any) => Number(row.invoiceId)))) await recalculateInvoiceAccounting(invoiceId, ctx.org, tx);
      if (!payments.length) {
        const [ar] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, Number(piece.linkedArId))).limit(1);
        if (ar) {
          const receivedAmount = Math.max(0, m(m(ar.receivedAmount) - amount));
          await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(ar, receivedAmount) }).where(eq(accountsReceivableTable.id, ar.id));
        }
      }
    } else {
      const [bill] = await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.id, Number(piece.linkedApId))).limit(1);
      if (bill) {
        const paidAmount = Math.max(0, m(m(bill.paidAmount) - amount));
        const statuses = payableStatuses(bill, paidAmount, ctx.date);
        await tx.update(accountsPayableTable).set({ paidAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
        if (bill.sourceType === "Purchase Invoice" && bill.sourceId)
          await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, Number(bill.sourceId)));
      }
      const payments = (await tx.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, ctx.org)))
        .filter((row: any) => Number(row.journalEntryId) === journalId);
      for (const payment of payments) await tx.delete(vendorPaymentsTable).where(eq(vendorPaymentsTable.id, payment.id));
    }
    const rest = (await tx.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, ctx.org)))
      .find((row: any) => Number(row.id) !== Number(piece.id) && row.entryType === piece.entryType && !row.linkedArId && !row.linkedApId
        && Number(row.journalEntryId || 0) === Number(piece.journalEntryId || 0) && Number(row.bulkPaymentId || 0) === Number(piece.bulkPaymentId || 0));
    if (rest) {
      await tx.update(partyLedgerEntriesTable).set({ amount: String(m(m(rest.amount) + amount)), updatedAt: new Date() }).where(eq(partyLedgerEntriesTable.id, rest.id));
      await tx.delete(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.id, piece.id));
    } else {
      await tx.update(partyLedgerEntriesTable).set({ linkedArId: null, linkedApId: null, appliedJournalEntryId: null, updatedAt: new Date() }).where(eq(partyLedgerEntriesTable.id, piece.id));
    }
    out.details.push(`${documentNumber} reopened by ${formatMoney(amount)}; advance ${piece.reference} available again`);
  }
}

// "Undo" on an applied advance in the Customer / Vendor Ledger.
const advanceApplication: ReversalHandler = {
  label: "Advance Application",
  moduleName: "Accounts",
  scope: (doc) => (norm(doc?.partyType) === "vendor" ? "accounts.vendor_ledger" : "accounts.customer_ledger"),
  load: (database, org, id) => first(database.select().from(partyLedgerEntriesTable)
    .where(and(eq(partyLedgerEntriesTable.organizationId, org), eq(partyLedgerEntriesTable.id, id)))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (!doc.appliedJournalEntryId) blockers.push("This advance is not applied to an invoice or bill");
    const journal = doc.appliedJournalEntryId
      ? await first(database.select().from(journalEntriesTable).where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.id, Number(doc.appliedJournalEntryId)))))
      : null;
    if (journal?.reversedByEntryId) blockers.push(`${journal.reference} is already undone`);
    const documentNumber = journal?.metadata?.documentNumber || "the document";
    return {
      documentNumber: journal?.metadata?.applicationNumber || journal?.reference || `ADVANCE-${doc.id}`,
      summary: `${formatMoney(doc.amount)} of advance ${doc.reference} applied to ${documentNumber} – ${doc.clientName || doc.vendorName} on ${journal?.entryDate || ""}`,
      blockers,
      effects: [
        ...(journal ? [`Post a reversing journal for ${journal.reference}, dated the deletion date`] : []),
        `${documentNumber}: ${formatMoney(doc.amount)} becomes outstanding again`,
        `${formatMoney(doc.amount)} of advance ${doc.reference} becomes available to apply again`,
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    await releaseAppliedAdvances(tx, ctx, [doc], out);
    out.description = `application of advance ${doc.reference} (${formatMoney(doc.amount)}, ${doc.clientName || doc.vendorName})`;
    return out;
  },
};

// ── Stock helpers ───────────────────────────────────────────────────────────
async function stockRow(database: any, materialId: number, locationId: number | null) {
  const rows = (await database.select().from(inventoryTable).where(eq(inventoryTable.materialId, materialId))) as any[];
  return locationId
    ? rows.find((row) => Number(row.locationId) === Number(locationId))
    : rows[0];
}

async function changeStock(tx: any, materialId: number, locationId: number | null, delta: number, label: string) {
  const row = await stockRow(tx, materialId, locationId);
  const current = qty(row?.quantityOnHand);
  const next = qty(current + delta);
  if (next < -0.00005) throw fail(`Not enough stock to reverse ${label}: ${current} on hand, ${-delta} needed`);
  if (row) {
    await tx.update(inventoryTable).set({ quantityOnHand: String(next), lastUpdated: new Date() }).where(eq(inventoryTable.id, row.id));
  } else {
    await tx.insert(inventoryTable).values({ materialId, locationId, quantityOnHand: String(next) });
  }
}

async function stockShortfall(database: any, needs: Map<string, { materialId: number; locationId: number | null; quantity: number; label: string }>) {
  const blockers: string[] = [];
  for (const need of needs.values()) {
    const row = await stockRow(database, need.materialId, need.locationId);
    const onHand = qty(row?.quantityOnHand);
    if (onHand + 0.00005 < need.quantity)
      blockers.push(`${need.label}: only ${onHand} in stock, ${need.quantity} must be taken back out. Issue or transfer the stock back first.`);
  }
  return blockers;
}

const addNeed = (needs: Map<string, any>, materialId: number, locationId: number | null, quantity: number, label: string) => {
  const key = `${materialId}:${locationId ?? ""}`;
  const existing = needs.get(key);
  if (existing) existing.quantity = qty(existing.quantity + quantity);
  else needs.set(key, { materialId, locationId, quantity: qty(quantity), label });
};

async function warehouseByName(database: any) {
  const rows = (await database.select().from(inventoryLocationsTable)) as any[];
  return new Map(rows.map((row) => [norm(row.locationName), row]));
}

// ── Accounts: bulk receipts / payments ──────────────────────────────────────
const bulkPayment: ReversalHandler = {
  label: "Bulk Payment",
  moduleName: "Accounts",
  // A set-off touches both ledgers; deleting it is checked against payables.
  scope: (doc) => (doc?.partyType === "vendor" || doc?.partyType === "setoff" ? "accounts.accounts_payable" : "accounts.accounts_receivable"),
  load: (database, org, id) => first(database.select().from(bulkPaymentsTable)
    .where(and(eq(bulkPaymentsTable.organizationId, org), eq(bulkPaymentsTable.id, id)))),
  async preview(database, org, doc) {
    const isClient = doc.partyType !== "vendor";
    const blockers: string[] = [];
    if (doc.status === "Reversed") blockers.push(`${doc.bulkNumber} is already deleted`);
    const advances = (await all(database, partyLedgerEntriesTable, org)).filter((row) => Number(row.bulkPaymentId) === Number(doc.id));
    for (const row of advances)
      if (row.linkedArId || row.linkedApId)
        blockers.push(`The advance of ${formatMoney(row.amount)} in this ${isClient ? "receipt" : "payment"} has been applied to another document. Delete that application first.`);
    const allocations: any[] = Array.isArray(doc.allocations) ? doc.allocations : [];
    const journal = await journalLabel(database, org, doc.journalEntryId);
    if (doc.partyType === "setoff")
      return {
        documentNumber: doc.bulkNumber,
        summary: `Set-off for ${doc.partyName}, ${formatMoney(doc.totalAmount)} on ${doc.paymentDate}`,
        blockers,
        effects: [
          journal ? `Post a reversing journal for ${journal}, dated the deletion date` : "No journal to reverse",
          ...allocations.map((row) => `${row.side === "payable" ? "Bill" : "Invoice"} ${row.documentNumber}: ${formatMoney(row.amount)} becomes outstanding again`),
          "Remove the set-off receipts and vendor payments created for each document",
        ],
      };
    return {
      documentNumber: doc.bulkNumber,
      summary: `${isClient ? "Bulk receipt from" : "Bulk payment to"} ${doc.partyName}, ${formatMoney(doc.totalAmount)} on ${doc.paymentDate}`,
      blockers,
      effects: [
        journal ? `Post a reversing journal for ${journal}, dated the deletion date` : "No journal to reverse",
        ...allocations.map((row) => `${row.documentNumber}: ${formatMoney(row.amount)} becomes outstanding again`),
        ...(m(doc.advanceAmount) > 0 ? [`Remove the advance of ${formatMoney(doc.advanceAmount)}`] : []),
        `${isClient ? "Remove the receipts" : "Remove the vendor payments"} created for each ${isClient ? "invoice" : "bill"}`,
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const isClient = doc.partyType !== "vendor";
    const isSetOff = doc.partyType === "setoff";
    const what = isSetOff ? "set-off" : `bulk ${isClient ? "receipt" : "payment"}`;
    const reversal = await reverseJournal(tx, ctx, doc.journalEntryId, `${what} ${doc.bulkNumber}`, out);
    const allAllocations: any[] = Array.isArray(doc.allocations) ? doc.allocations : [];
    // A set-off holds invoices (receivable side) and bills (payable side).
    const receivableSide = isSetOff ? allAllocations.filter((row) => row.side === "receivable") : isClient ? allAllocations : [];
    const payableSide = isSetOff ? allAllocations.filter((row) => row.side === "payable") : isClient ? [] : allAllocations;
    if (isClient) {
      const allocations = receivableSide;
      const payments = (await tx.select().from(salesPaymentsTable)).filter((row: any) => Number(row.bulkPaymentId) === Number(doc.id));
      for (const payment of payments) await tx.delete(salesPaymentsTable).where(eq(salesPaymentsTable.id, payment.id));
      for (const allocation of allocations) {
        if (allocation.sourceType === "Sales Invoice" && allocation.sourceId) {
          await recalculateInvoiceAccounting(Number(allocation.sourceId), ctx.org, tx);
        } else {
          const [ar] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, Number(allocation.itemId))).limit(1);
          if (!ar) continue;
          const receivedAmount = Math.max(0, m(m(ar.receivedAmount) - m(allocation.amount)));
          await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(ar, receivedAmount) }).where(eq(accountsReceivableTable.id, ar.id));
        }
        out.details.push(`${allocation.documentNumber} reopened by ${formatMoney(allocation.amount)}`);
      }
    }
    if (payableSide.length) {
      const allocations = payableSide;
      const today = ctx.date;
      for (const allocation of allocations) {
        const [bill] = await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.id, Number(allocation.itemId))).limit(1);
        if (!bill) continue;
        const paidAmount = Math.max(0, m(m(bill.paidAmount) - m(allocation.amount)));
        const statuses = payableStatuses(bill, paidAmount, today);
        await tx.update(accountsPayableTable).set({ paidAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
        if (allocation.sourceType === "Purchase Invoice" && allocation.sourceId)
          await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, Number(allocation.sourceId)));
        out.details.push(`${allocation.documentNumber} reopened by ${formatMoney(allocation.amount)}`);
      }
      const payments = (await tx.select().from(vendorPaymentsTable).where(eq(vendorPaymentsTable.organizationId, ctx.org)))
        .filter((row: any) => Number(row.bulkPaymentId) === Number(doc.id));
      for (const payment of payments) await tx.delete(vendorPaymentsTable).where(eq(vendorPaymentsTable.id, payment.id));
    }
    const advances = (await tx.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, ctx.org)))
      .filter((row: any) => Number(row.bulkPaymentId) === Number(doc.id));
    for (const row of advances) await tx.delete(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.id, row.id));
    await tx.update(bulkPaymentsTable).set({
      status: "Reversed", reversalJournalEntryId: reversal?.id ?? null, reversedAt: new Date(), reversedByUserId: ctx.userId,
    }).where(eq(bulkPaymentsTable.id, doc.id));
    const allocations = allAllocations;
    out.description = `${what} ${doc.bulkNumber} (${doc.partyName}, ${formatMoney(doc.totalAmount)}) covering ${allocations.map((row) => row.documentNumber).join(", ") || "advance only"}`;
    return out;
  },
};

// ── Accounts: manual journal entries ────────────────────────────────────────
const MANUAL_JOURNAL_SOURCES = new Set(["", "manual", "journal", "tally import"]);
const journalEntry: ReversalHandler = {
  label: "Journal Entry",
  moduleName: "Accounts",
  scope: () => "accounts.journal_entries",
  load: (database, org, id) => first(database.select().from(journalEntriesTable)
    .where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.id, id)))),
  async preview(_database, _org, doc) {
    const blockers: string[] = [];
    if (doc.reversedByEntryId) blockers.push(`${doc.reference} is already reversed`);
    if (doc.reversalOfEntryId) blockers.push(`${doc.reference} is itself a reversal and cannot be deleted`);
    if (!MANUAL_JOURNAL_SOURCES.has(norm(doc.sourceType)))
      blockers.push(`${doc.reference} was posted automatically by ${doc.sourceType}. Delete that ${doc.sourceType} instead; its journal is reversed with it.`);
    return {
      documentNumber: doc.reference,
      summary: `${doc.description || "Journal"} dated ${doc.entryDate}, ${formatMoney(doc.totalDebit)}`,
      blockers,
      effects: [`Post a reversing journal REV:${doc.reference}, dated the deletion date. The original stays and nets to zero.`],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    await reverseJournal(tx, ctx, doc.id, `journal ${doc.reference}`, out);
    out.description = `journal entry ${doc.reference} (${doc.description || ""}, ${formatMoney(doc.totalDebit)})`;
    return out;
  },
};

// ── Accounts: manual AR receipts / AP payments (journal only) ───────────────
function manualPaymentHandler(kind: "ar" | "ap"): ReversalHandler {
  const sourceType = kind === "ar" ? "Manual AR Receipt" : "Manual AP Payment";
  // Older AR receipts were posted as "Customer Payment" against the
  // receivable itself (reference AUTO:AR:PAYMENT:..., sourceId = AR id).
  const isLegacy = (doc: any) => kind === "ar" && doc.sourceType === "Customer Payment" && String(doc.reference || "").startsWith("AUTO:AR:PAYMENT:");
  const isManualPayment = (doc: any) => doc.sourceType === sourceType || isLegacy(doc);
  const rowIdOf = (doc: any) => Number(kind === "ar" ? doc.metadata?.arId || (isLegacy(doc) ? doc.sourceId : 0) : doc.metadata?.apId) || 0;
  const amountOf = (doc: any) => m(doc.metadata?.amount ?? (kind === "ar" ? doc.totalCredit : doc.totalDebit));
  return {
    label: kind === "ar" ? "Customer Receipt" : "Vendor Payment",
    moduleName: "Accounts",
    scope: () => (kind === "ar" ? "accounts.accounts_receivable" : "accounts.accounts_payable"),
    load: (database, org, id) => first(database.select().from(journalEntriesTable)
      .where(and(eq(journalEntriesTable.organizationId, org), eq(journalEntriesTable.id, id)))),
    async preview(database, org, doc) {
      const blockers: string[] = [];
      const meta = (doc.metadata || {}) as any;
      if (!isManualPayment(doc)) blockers.push(`${doc.reference} is not a ${sourceType}`);
      if (doc.reversedByEntryId) blockers.push(`${doc.reference} is already reversed`);
      if (meta.bulkPaymentId) blockers.push(`${doc.reference} is part of bulk payment ${meta.bulkNumber || meta.bulkPaymentId}. Delete the bulk payment instead.`);
      const table = kind === "ar" ? accountsReceivableTable : accountsPayableTable;
      const rowId = rowIdOf(doc);
      const row = rowId ? await first(database.select().from(table).where(eq((table as any).id, rowId))) : null;
      const docNumber = row ? (kind === "ar" ? row.invoiceNumber : row.billNumber) : meta.documentReference || "";
      return {
        documentNumber: doc.reference,
        summary: `${kind === "ar" ? "Receipt" : "Payment"} of ${formatMoney(amountOf(doc))} for ${docNumber} on ${meta.paymentDate || doc.entryDate}`,
        blockers,
        effects: [
          `Post a reversing journal for ${doc.reference}, dated the deletion date`,
          row ? `${docNumber}: ${formatMoney(amountOf(doc))} becomes outstanding again` : "The linked document no longer exists; only the journal is reversed",
        ],
      };
    },
    async execute(tx, ctx, doc) {
      const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
      const meta = (doc.metadata || {}) as any;
      await reverseJournal(tx, ctx, doc.id, sourceType.toLowerCase(), out);
      const amount = amountOf(doc);
      if (kind === "ar" && rowIdOf(doc)) {
        const [row] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, rowIdOf(doc))).limit(1);
        if (row) {
          const receivedAmount = Math.max(0, m(m(row.receivedAmount) - amount));
          await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(row, receivedAmount) }).where(eq(accountsReceivableTable.id, row.id));
          out.details.push(`${row.invoiceNumber} reopened by ${formatMoney(amount)}`);
        }
      }
      if (kind === "ap" && rowIdOf(doc)) {
        const [row] = await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.id, rowIdOf(doc))).limit(1);
        if (row) {
          const paidAmount = Math.max(0, m(m(row.paidAmount) - amount));
          await tx.update(accountsPayableTable).set({ paidAmount, status: payableStatuses(row, paidAmount, ctx.date).billStatus }).where(eq(accountsPayableTable.id, row.id));
          out.details.push(`${row.billNumber} reopened by ${formatMoney(amount)}`);
        }
      }
      out.description = `${sourceType.toLowerCase()} ${doc.reference} of ${formatMoney(amount)}`;
      return out;
    },
  };
}

// ── Accounts: manual AR / AP entries (invoices, bills, credit/debit notes) ──
function manualEntryHandler(kind: "ar" | "ap"): ReversalHandler {
  const table: any = kind === "ar" ? accountsReceivableTable : accountsPayableTable;
  const numberOf = (row: any) => (kind === "ar" ? row.creditNoteNumber || row.invoiceNumber : row.billNumber);
  const isNote = (row: any) => row.entryType === (kind === "ar" ? "Credit Note" : "Debit Note");
  return {
    label: kind === "ar" ? "Receivable Entry" : "Payable Entry",
    moduleName: "Accounts",
    scope: () => (kind === "ar" ? "accounts.accounts_receivable" : "accounts.accounts_payable"),
    load: (database, org, id) => first(database.select().from(table).where(and(eq(table.organizationId, org), eq(table.id, id)))),
    async preview(database, org, doc) {
      const blockers: string[] = [];
      if (doc.sourceType === "Opening Balance") blockers.push(`Opening balances are cleared from the ${kind === "ar" ? "Customer" : "Vendor"} Ledger`);
      else if (doc.sourceType && doc.sourceType !== "Manual")
        blockers.push(`${numberOf(doc)} was created by ${doc.sourceType}. Delete that ${doc.sourceType} instead.`);
      const applied = isNote(doc) ? [] : await appliedPiecesFor(database, org, kind, [Number(doc.id)]);
      if (!isNote(doc)) {
        const paid = m(m(kind === "ar" ? doc.receivedAmount : doc.paidAmount) - appliedTotal(applied));
        if (paid > 0.009) blockers.push(`${formatMoney(paid)} has been ${kind === "ar" ? "received" : "paid"} against ${numberOf(doc)}. Delete those ${kind === "ar" ? "receipts" : "payments"} first.`);
        if (m(doc.adjustedAmount) > 0.009) blockers.push(`${formatMoney(doc.adjustedAmount)} of ${kind === "ar" ? "credit notes" : "debit notes"} is adjusted against ${numberOf(doc)}. Delete those first.`);
      }
      if (kind === "ap" && isNote(doc) && m(doc.availableCredit) < m(doc.amount) - 0.009 && m(doc.appliedAmount) <= 0.009)
        blockers.push(`Part of debit note ${numberOf(doc)} has been used. Reverse that use first.`);
      const journal = await journalLabel(database, org, doc.journalEntryId);
      const linkedNumber = kind === "ar" ? doc.linkedInvoiceNumber : doc.againstBillNumber;
      return {
        documentNumber: numberOf(doc),
        summary: `${doc.entryType || (kind === "ar" ? "Invoice" : "Bill")} ${numberOf(doc)} – ${kind === "ar" ? doc.clientName : doc.vendorName}, ${formatMoney(doc.amount)}`,
        blockers,
        effects: [
          ...(journal ? [`Post a reversing journal for ${journal}, dated the deletion date`] : []),
          ...(isNote(doc) && linkedNumber ? [`${linkedNumber}: the ${formatMoney(kind === "ar" ? doc.adjustedAmount || doc.amount : doc.appliedAmount)} adjusted by this note becomes outstanding again`] : []),
          ...(applied.length ? [`Release ${formatMoney(appliedTotal(applied))} of advance applied to it (it becomes available to apply again)`] : []),
          `Remove ${numberOf(doc)} from ${kind === "ar" ? "Accounts Receivable" : "Accounts Payable"}`,
        ],
      };
    },
    async execute(tx, ctx, doc) {
      const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
      if (!isNote(doc)) await releaseAppliedAdvances(tx, ctx, await appliedPiecesFor(tx, ctx.org, kind, [Number(doc.id)]), out);
      await reverseJournal(tx, ctx, doc.journalEntryId, `${doc.entryType || "entry"} ${numberOf(doc)}`, out);
      if (isNote(doc)) {
        const linkedNumber = norm(kind === "ar" ? doc.linkedInvoiceNumber : doc.againstBillNumber);
        const rows = (await tx.select().from(table).where(eq(table.organizationId, ctx.org))) as any[];
        const linked = rows.find((row) => !isNote(row) && norm(kind === "ar" ? row.invoiceNumber : row.billNumber) === linkedNumber
          && (kind === "ar" || norm(row.vendorName) === norm(doc.vendorName)));
        const applied = kind === "ar" ? m(doc.adjustedAmount || doc.amount) : m(doc.appliedAmount);
        if (linked && applied > 0) {
          const adjustedAmount = Math.max(0, m(m(linked.adjustedAmount) - applied));
          if (kind === "ar") {
            await tx.update(table).set({ adjustedAmount, status: receivableStatus({ ...linked, adjustedAmount }, m(linked.receivedAmount)) }).where(eq(table.id, linked.id));
            if (linked.sourceType === "Sales Invoice" && linked.sourceId) await recalculateInvoiceAccounting(Number(linked.sourceId), ctx.org, tx);
          } else {
            const statuses = payableStatuses({ ...linked, adjustedAmount }, m(linked.paidAmount), ctx.date);
            await tx.update(table).set({ adjustedAmount, status: statuses.billStatus }).where(eq(table.id, linked.id));
            if (linked.sourceType === "Purchase Invoice" && linked.sourceId)
              await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, Number(linked.sourceId)));
          }
          out.details.push(`${kind === "ar" ? linked.invoiceNumber : linked.billNumber} reopened by ${formatMoney(applied)}`);
        }
      }
      await tx.delete(table).where(eq(table.id, doc.id));
      out.description = `${(doc.entryType || "entry").toLowerCase()} ${numberOf(doc)} (${kind === "ar" ? doc.clientName : doc.vendorName}, ${formatMoney(doc.amount)})`;
      return out;
    },
  };
}

// ── Accounts: customer / vendor advances recorded from the ledger ───────────
function ledgerAdvanceHandler(): ReversalHandler {
  return {
    label: "Ledger Advance",
    moduleName: "Accounts",
    scope: (doc) => (norm(doc?.partyType) === "vendor" ? "accounts.vendor_ledger" : "accounts.customer_ledger"),
    load: (database, org, id) => first(database.select().from(partyLedgerEntriesTable)
      .where(and(eq(partyLedgerEntriesTable.organizationId, org), eq(partyLedgerEntriesTable.id, id)))),
    async preview(database, org, doc) {
      const blockers: string[] = [];
      const isClient = norm(doc.partyType) !== "vendor";
      if (!["Advance Receipt", "Advance Payment"].includes(doc.entryType)) blockers.push(`Only advances can be deleted here (this is ${doc.entryType})`);
      if (doc.bulkPaymentId) blockers.push(`This advance is part of a bulk payment. Delete the bulk payment instead.`);
      if (!doc.journalEntryId) blockers.push(`This is an opening advance; clear it from the ledger's opening balance instead.`);
      const pieces = (await all(database, partyLedgerEntriesTable, org)).filter((row) => doc.journalEntryId && Number(row.journalEntryId) === Number(doc.journalEntryId) && row.entryType === doc.entryType);
      const applied = pieces.filter((row) => row.linkedArId || row.linkedApId);
      const appliedTotal = m(applied.reduce((sum, row) => sum + m(row.amount), 0));
      if (!isClient && applied.length) blockers.push(`This advance has been applied to bills. Reverse those applications first.`);
      else if (applied.some((row) => row.appliedJournalEntryId)) blockers.push(`This advance has been applied to invoices. Undo those applications first.`);
      const journal = await journalLabel(database, org, doc.journalEntryId);
      return {
        documentNumber: doc.reference,
        summary: `${doc.entryType} of ${formatMoney(pieces.reduce((sum, row) => sum + m(row.amount), 0) || doc.amount)} – ${isClient ? doc.clientName : doc.vendorName} on ${doc.entryDate}`,
        blockers,
        effects: [
          ...(journal ? [`Post a reversing journal for ${journal}, dated the deletion date`] : []),
          ...(isClient && appliedTotal > 0 ? [`Undo the automatic application of ${formatMoney(appliedTotal)} of this advance to the customer's invoices (they become outstanding again)`] : []),
          "Remove the advance from the party ledger",
        ],
      };
    },
    async execute(tx, ctx, doc) {
      const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
      const pieces = (await tx.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, ctx.org)))
        .filter((row: any) => Number(row.journalEntryId) === Number(doc.journalEntryId) && row.entryType === doc.entryType);
      // Automatic applications of a customer advance (sales payments that
      // point at the advance's journal, or manual receivables it settled).
      const adjustments = (await tx.select().from(salesPaymentsTable))
        .filter((row: any) => row.paymentMethod === "Advance Adjustment" && Number(row.journalEntryId) === Number(doc.journalEntryId));
      const invoiceIds = new Set<number>();
      for (const payment of adjustments) {
        await tx.delete(salesPaymentsTable).where(eq(salesPaymentsTable.id, payment.id));
        invoiceIds.add(Number(payment.invoiceId));
        out.details.push(`removed advance adjustment ${payment.paymentNumber}`);
      }
      for (const invoiceId of invoiceIds) await recalculateInvoiceAccounting(invoiceId, ctx.org, tx);
      for (const piece of pieces) {
        if (piece.linkedArId) {
          const [ar] = await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.id, Number(piece.linkedArId))).limit(1);
          if (ar && ar.sourceType !== "Sales Invoice") {
            const receivedAmount = Math.max(0, m(m(ar.receivedAmount) - m(piece.amount)));
            await tx.update(accountsReceivableTable).set({ receivedAmount, status: receivableStatus(ar, receivedAmount) }).where(eq(accountsReceivableTable.id, ar.id));
            out.details.push(`${ar.invoiceNumber} reopened by ${formatMoney(piece.amount)}`);
          }
        }
        await tx.delete(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.id, piece.id));
      }
      await reverseJournal(tx, ctx, doc.journalEntryId, `advance ${doc.reference}`, out);
      const total = m(pieces.reduce((sum: number, row: any) => sum + m(row.amount), 0));
      out.description = `${doc.entryType.toLowerCase()} ${doc.reference} of ${formatMoney(total)} (${doc.clientName || doc.vendorName})`;
      return out;
    },
  };
}

// ── Accounts: bank & cash ───────────────────────────────────────────────────
const bankCash: ReversalHandler = {
  label: "Bank & Cash Entry",
  moduleName: "Accounts",
  scope: () => "accounts.bank_cash",
  load: (database, org, id) => first(database.select().from(bankCashTransactionsTable)
    .where(and(eq(bankCashTransactionsTable.organizationId, org), eq(bankCashTransactionsTable.id, id)))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (doc.approvalStatus === "Reversed" || doc.status === "Reversed") blockers.push("This entry is already deleted");
    else if (doc.approvalStatus !== "Approved") blockers.push("Only approved (posted) entries are deleted by reversal. Reject a pending entry instead.");
    const journals = (await all(database, journalEntriesTable, org)).filter((row) =>
      !row.reversedByEntryId && !row.reversalOfEntryId && (Number(row.id) === Number(doc.journalEntryId)
        || (["Bank Cash Transaction", "Bank Cash Transaction Charges"].includes(row.sourceType) && Number(row.sourceId) === Number(doc.id))));
    return {
      documentNumber: doc.reference || `BC-${doc.id}`,
      summary: `${doc.transactionTypeName || doc.mode} of ${formatMoney(doc.amount)} on ${doc.transactionDate}`,
      blockers,
      effects: [
        ...journals.map((row) => `Post a reversing journal for ${row.reference}, dated the deletion date`),
        "Mark the entry Reversed (it stays in the list for reference)",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const journals = (await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, ctx.org))).filter((row: any) =>
      !row.reversedByEntryId && !row.reversalOfEntryId && (Number(row.id) === Number(doc.journalEntryId)
        || (["Bank Cash Transaction", "Bank Cash Transaction Charges"].includes(row.sourceType) && Number(row.sourceId) === Number(doc.id))));
    for (const journal of journals) await reverseJournal(tx, ctx, journal.id, `bank/cash entry ${doc.reference || doc.id}`, out);
    await tx.update(bankCashTransactionsTable).set({ status: "Reversed", approvalStatus: "Reversed", updatedAt: new Date() }).where(eq(bankCashTransactionsTable.id, doc.id));
    out.description = `bank/cash entry ${doc.reference || doc.id} (${doc.transactionTypeName || doc.mode}, ${formatMoney(doc.amount)} on ${doc.transactionDate})`;
    return out;
  },
};

// ── Sales ───────────────────────────────────────────────────────────────────
const isInvoiceAdvance = (payment: any, invoice: any) => payment.paymentNumber === `ADV-${invoice.invoiceNumber}-${invoice.id}`;

const salesPayment: ReversalHandler = {
  label: "Sales Payment",
  moduleName: "Sales",
  scope: () => "sales.payments",
  load: (database, _org, id) => first(database.select().from(salesPaymentsTable).where(eq(salesPaymentsTable.id, id))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    const invoice = await first(database.select().from(salesInvoicesTable).where(eq(salesInvoicesTable.id, Number(doc.invoiceId))));
    if (doc.bulkPaymentId) {
      const bulk = await first(database.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.id, Number(doc.bulkPaymentId))));
      blockers.push(`This receipt is part of bulk receipt ${bulk?.bulkNumber || doc.bulkPaymentId}. Delete the bulk receipt instead.`);
    }
    if (doc.paymentMethod === ADVANCE_ADJUSTMENT) {
      const applied = doc.journalEntryId && (await first(database.select().from(journalEntriesTable).where(eq(journalEntriesTable.id, Number(doc.journalEntryId)))))?.sourceType === ADVANCE_ADJUSTMENT;
      blockers.push(applied
        ? "This is a customer advance applied to the invoice. Undo it from the Customer Ledger (Undo on the applied advance) instead."
        : "This is a customer advance applied automatically. Delete the advance from the Customer Ledger instead.");
    }
    if (invoice && isInvoiceAdvance(doc, invoice))
      blockers.push(`This advance was recorded automatically when ${invoice.invoiceNumber} was approved. Delete the invoice instead.`);
    const journal = await journalLabel(database, org, doc.journalEntryId);
    return {
      documentNumber: doc.paymentNumber,
      summary: `Receipt of ${formatMoney(doc.amount)} for ${invoice?.invoiceNumber || "invoice"} on ${doc.paymentDate}`,
      blockers,
      effects: [
        ...(journal ? [`Post a reversing journal for ${journal}, dated the deletion date`] : []),
        `${invoice?.invoiceNumber || "The invoice"}: ${formatMoney(doc.amount)} becomes outstanding again`,
        "Remove the receipt",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    await reverseJournal(tx, ctx, doc.journalEntryId, `receipt ${doc.paymentNumber}`, out);
    await tx.delete(salesPaymentsTable).where(eq(salesPaymentsTable.id, doc.id));
    await recalculateInvoiceAccounting(Number(doc.invoiceId), ctx.org, tx);
    const [invoice] = await tx.select().from(salesInvoicesTable).where(eq(salesInvoicesTable.id, Number(doc.invoiceId))).limit(1);
    out.description = `sales receipt ${doc.paymentNumber} of ${formatMoney(doc.amount)} for ${invoice?.invoiceNumber || "invoice"}`;
    return out;
  },
};

const receivableAdjustment: ReversalHandler = {
  label: "Receivable Adjustment",
  moduleName: "Sales",
  scope: () => "sales.invoices",
  load: (database, _org, id) => first(database.select().from(salesReceivableAdjustmentsTable).where(eq(salesReceivableAdjustmentsTable.id, id))),
  async preview(database, org, doc) {
    const invoice = await first(database.select().from(salesInvoicesTable).where(eq(salesInvoicesTable.id, Number(doc.invoiceId))));
    const journal = await journalLabel(database, org, doc.journalEntryId);
    return {
      documentNumber: doc.adjustmentNumber,
      summary: `${doc.reason || "Adjustment"} of ${formatMoney(doc.amount)} on ${invoice?.invoiceNumber || "invoice"}`,
      blockers: [],
      effects: [
        ...(journal ? [`Post a reversing journal for ${journal}, dated the deletion date`] : []),
        `${invoice?.invoiceNumber || "The invoice"}: ${formatMoney(doc.amount)} becomes outstanding again`,
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    await reverseJournal(tx, ctx, doc.journalEntryId, `adjustment ${doc.adjustmentNumber}`, out);
    await tx.delete(salesReceivableAdjustmentsTable).where(eq(salesReceivableAdjustmentsTable.id, doc.id));
    await recalculateInvoiceAccounting(Number(doc.invoiceId), ctx.org, tx);
    out.description = `receivable adjustment ${doc.adjustmentNumber} of ${formatMoney(doc.amount)}`;
    return out;
  },
};

const salesInvoice: ReversalHandler = {
  label: "Sales Invoice",
  moduleName: "Sales",
  scope: () => "sales.invoices",
  load: (database, _org, id) => first(database.select().from(salesInvoicesTable).where(eq(salesInvoicesTable.id, id))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (doc.status === "Cancelled") blockers.push(`${doc.invoiceNumber} is already deleted`);
    else if (!["Approved", "Paid"].includes(doc.status)) blockers.push(`${doc.invoiceNumber} is not posted (status ${doc.status}). Use the normal delete or reject instead.`);
    const payments = (await database.select().from(salesPaymentsTable)).filter((row: any) => Number(row.invoiceId) === Number(doc.id)) as any[];
    const bulkIds = [...new Set(payments.filter((row) => row.bulkPaymentId).map((row) => Number(row.bulkPaymentId)))];
    const bulks = (await all(database, bulkPaymentsTable, org)).filter((row) => bulkIds.includes(Number(row.id)));
    for (const bulk of bulks) blockers.push(`Paid through bulk receipt ${bulk.bulkNumber}. Delete it first.`);
    for (const payment of payments)
      if (!payment.bulkPaymentId && payment.paymentMethod !== "Advance Adjustment" && !isInvoiceAdvance(payment, doc))
        blockers.push(`Receipt ${payment.paymentNumber} (${formatMoney(payment.amount)}) is recorded against it. Delete the receipt first.`);
    const adjustments = (await database.select().from(salesReceivableAdjustmentsTable)).filter((row: any) => Number(row.invoiceId) === Number(doc.id)) as any[];
    for (const adjustment of adjustments) blockers.push(`Adjustment ${adjustment.adjustmentNumber} is recorded against it. Delete it first.`);
    const returns = (await database.select().from(salesReturnsTable)).filter((row: any) => Number(row.invoiceId) === Number(doc.id) && !isDead(row.status) && !["draft"].includes(norm(row.status))) as any[];
    for (const row of returns) blockers.push(`Sales return ${row.returnNumber} (${row.status}) refers to it. Delete the return first.`);
    const creditNotes = (await all(database, accountsReceivableTable, org)).filter((row) => row.entryType === "Credit Note" && row.sourceType === "Manual" && norm(row.linkedInvoiceNumber) === norm(doc.invoiceNumber));
    for (const row of creditNotes) blockers.push(`Credit note ${row.creditNoteNumber || row.invoiceNumber} is linked to it. Delete it first.`);
    const advance = payments.find((row) => isInvoiceAdvance(row, doc));
    const applied = payments.filter((row) => row.paymentMethod === "Advance Adjustment");
    const journal = await journalLabel(database, org, doc.journalEntryId);
    return {
      documentNumber: doc.invoiceNumber,
      summary: `Invoice ${doc.invoiceNumber} – ${doc.clientName}, ${formatMoney(doc.grandTotal)} dated ${doc.invoiceDate}`,
      blockers,
      effects: [
        ...(journal ? [`Post a reversing journal for ${journal} (Dr Sales / Cr Receivable), dated the deletion date`] : []),
        ...(advance ? [`Reverse the advance ${advance.paymentNumber} of ${formatMoney(advance.amount)} recorded on approval`] : []),
        ...(applied.length ? [`Release ${formatMoney(applied.reduce((sum, row) => sum + m(row.amount), 0))} of customer advance applied to it (it becomes available for other invoices)`] : []),
        ...(applied.length ? ["Reverse the advance adjustment journals of those applications, dated the deletion date"] : []),
        `Remove ${doc.invoiceNumber} from Accounts Receivable and mark the invoice Cancelled`,
        "Delivery challans linked to the invoice stay dispatched (delete them separately to restore stock)",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const [ar] = (await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, ctx.org)))
      .filter((row: any) => row.sourceType === "Sales Invoice" && Number(row.sourceId) === Number(doc.id));
    // Advances the user applied: reverse their adjustment journals and free them.
    if (ar) await releaseAppliedAdvances(tx, ctx, await appliedPiecesFor(tx, ctx.org, "ar", [Number(ar.id)]), out);
    const payments = (await tx.select().from(salesPaymentsTable)).filter((row: any) => Number(row.invoiceId) === Number(doc.id));
    for (const payment of payments) {
      if (isInvoiceAdvance(payment, doc)) {
        await reverseJournal(tx, ctx, payment.journalEntryId, `invoice advance ${payment.paymentNumber}`, out);
        await tx.delete(salesPaymentsTable).where(eq(salesPaymentsTable.id, payment.id));
      } else if (payment.paymentMethod === "Advance Adjustment") {
        await tx.delete(salesPaymentsTable).where(eq(salesPaymentsTable.id, payment.id));
        out.details.push(`released advance applied through ${payment.paymentNumber}`);
      }
    }
    if (ar) {
      const linkedAdvances = (await tx.select().from(partyLedgerEntriesTable).where(eq(partyLedgerEntriesTable.organizationId, ctx.org)))
        .filter((row: any) => Number(row.linkedArId) === Number(ar.id));
      for (const row of linkedAdvances)
        await tx.update(partyLedgerEntriesTable).set({ linkedArId: null, notes: `${row.notes || ""} (released: ${doc.invoiceNumber} deleted)`.trim(), updatedAt: new Date() }).where(eq(partyLedgerEntriesTable.id, row.id));
      await tx.delete(accountsReceivableTable).where(eq(accountsReceivableTable.id, ar.id));
    }
    const journals = (await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, ctx.org)))
      .filter((row: any) => !row.reversedByEntryId && !row.reversalOfEntryId
        && (Number(row.id) === Number(doc.journalEntryId) || (row.sourceType === "Sales Invoice" && Number(row.sourceId) === Number(doc.id))));
    for (const journal of journals) await reverseJournal(tx, ctx, journal.id, `invoice ${doc.invoiceNumber}`, out);
    await tx.update(salesInvoicesTable).set({
      status: "Cancelled", paymentStatus: "Cancelled", amountPaid: "0", balanceDue: "0", journalEntryId: null, isLocked: true,
    }).where(eq(salesInvoicesTable.id, doc.id));
    out.description = `sales invoice ${doc.invoiceNumber} (${doc.clientName}, ${formatMoney(doc.grandTotal)})`;
    return out;
  },
};

const salesReturn: ReversalHandler = {
  label: "Sales Return / Credit Note",
  moduleName: "Sales",
  scope: () => "sales.returns",
  load: (database, _org, id) => first(database.select().from(salesReturnsTable).where(eq(salesReturnsTable.id, id))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    const credited = ["Credit Issued", "Credited"].includes(doc.status) || Boolean(doc.journalEntryId);
    if (doc.status === "Cancelled") blockers.push(`${doc.returnNumber} is already deleted`);
    else if (!credited && !doc.restocked) blockers.push(`${doc.returnNumber} has not been posted (status ${doc.status}). Use the normal delete or reject instead.`);
    const items = doc.restocked ? (await database.select().from(salesReturnItemsTable)).filter((row: any) => Number(row.returnId) === Number(doc.id)) as any[] : [];
    const needs = new Map<string, any>();
    for (const item of items) {
      if (item.serviceId || norm(item.itemType) === "service" || !(qty(item.returnedQty) > 0)) continue;
      addNeed(needs, Number(item.itemId || item.productId), Number(item.warehouseId) || null, qty(item.returnedQty), `${item.description} in ${item.warehouseName || "warehouse"}`);
    }
    blockers.push(...(await stockShortfall(database, needs)));
    const journal = await journalLabel(database, org, doc.journalEntryId);
    const invoice = doc.invoiceId ? await first(database.select().from(salesInvoicesTable).where(eq(salesInvoicesTable.id, Number(doc.invoiceId)))) : null;
    return {
      documentNumber: doc.creditNoteNumber || doc.returnNumber,
      summary: `Sales return ${doc.returnNumber} – ${doc.clientName}, ${formatMoney(doc.grandTotal)} dated ${doc.returnDate}`,
      blockers,
      effects: [
        ...(journal ? [`Post a reversing journal for ${journal}, dated the deletion date`] : []),
        ...(credited ? [`Remove the credit note from Accounts Receivable${invoice ? `; ${invoice.invoiceNumber} is recalculated` : ""}`] : []),
        ...[...needs.values()].map((need) => `Take ${need.quantity} of ${need.label} back out of stock`),
        "Mark the return Cancelled",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    await reverseJournal(tx, ctx, doc.journalEntryId, `credit note ${doc.creditNoteNumber || doc.returnNumber}`, out);
    const creditRows = (await tx.select().from(accountsReceivableTable).where(eq(accountsReceivableTable.organizationId, ctx.org)))
      .filter((row: any) => row.sourceType === "Sales Credit Note" && Number(row.sourceId) === Number(doc.id));
    for (const row of creditRows) await tx.delete(accountsReceivableTable).where(eq(accountsReceivableTable.id, row.id));
    await tx.update(salesReturnsTable).set({ status: "Cancelled", restocked: false, restockedAt: null }).where(eq(salesReturnsTable.id, doc.id));
    if (doc.invoiceId) await recalculateInvoiceAccounting(Number(doc.invoiceId), ctx.org, tx);
    if (doc.restocked) {
      const items = (await tx.select().from(salesReturnItemsTable)).filter((row: any) => Number(row.returnId) === Number(doc.id));
      for (const item of items) {
        if (item.serviceId || norm(item.itemType) === "service" || !(qty(item.returnedQty) > 0)) continue;
        const materialId = Number(item.itemId || item.productId);
        const warehouseId = Number(item.warehouseId) || null;
        await changeStock(tx, materialId, warehouseId, -qty(item.returnedQty), String(item.description));
        await tx.insert(inventoryMovementsTable).values({
          materialId, fromLocationId: warehouseId, toLocationId: null, quantityKg: String(qty(item.returnedQty)),
          reason: "Sales Return Reversal", notes: `Deleted Sales Return ${doc.returnNumber} (RETURN-${doc.id})`,
          createdByUserId: ctx.userId, movementDate: ctx.date,
        });
        out.details.push(`took ${qty(item.returnedQty)} of ${item.description} back out of stock`);
      }
    }
    out.description = `sales return ${doc.returnNumber} (${doc.clientName}, ${formatMoney(doc.grandTotal)})`;
    return out;
  },
};

const deliveryChallan: ReversalHandler = {
  label: "Delivery Challan",
  moduleName: "Sales",
  scope: () => "sales.delivery_challans",
  load: (database, _org, id) => first(database.select().from(deliveryChallansTable).where(eq(deliveryChallansTable.id, id))),
  async preview(database, _org, doc) {
    const blockers: string[] = [];
    if (doc.status === "Cancelled") blockers.push(`${doc.dcNumber} is already deleted`);
    else if (doc.status !== "Dispatched" && !doc.stockDeducted) blockers.push(`${doc.dcNumber} has not been dispatched. Use the normal delete instead.`);
    const invoices = (await database.select().from(salesInvoicesTable)).filter((row: any) =>
      row.status !== "Cancelled" && row.isLatestVersion !== false && (Array.isArray(row.dcIds) ? row.dcIds : []).map(Number).includes(Number(doc.id))) as any[];
    for (const invoice of invoices) blockers.push(`Invoiced in ${invoice.invoiceNumber}. Delete that invoice first.`);
    const returns = (await database.select().from(salesReturnsTable)).filter((row: any) => Number(row.dcId) === Number(doc.id) && !isDead(row.status)) as any[];
    for (const row of returns) blockers.push(`Sales return ${row.returnNumber} refers to it. Delete the return first.`);
    const items = (await database.select().from(deliveryChallanItemsTable)).filter((row: any) => Number(row.dcId) === Number(doc.id)) as any[];
    const goods = items.filter((item) => !item.serviceId && norm(item.itemType) !== "service");
    return {
      documentNumber: doc.dcNumber,
      summary: `Delivery challan ${doc.dcNumber} – ${doc.clientName} dated ${doc.dcDate}`,
      blockers,
      effects: [
        ...goods.map((item) => `Put ${qty(item.dispatchedQty || item.quantity)} ${item.uom || ""} of ${item.description || item.productName} back into ${item.vaultType ? `the vault (${item.vaultReference || item.vaultType})` : item.warehouseName || "its warehouse"}`),
        "Mark the challan Cancelled",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const items = (await tx.select().from(deliveryChallanItemsTable)).filter((row: any) => Number(row.dcId) === Number(doc.id));
    for (const item of items) {
      if (item.serviceId || norm(item.itemType) === "service") continue;
      const quantity = qty(item.dispatchedQty || item.quantity);
      if (!(quantity > 0)) continue;
      if (item.vaultType) {
        await restoreVaultDispatch(tx, ctx, doc, item, quantity);
      } else {
        const materialId = Number(item.itemId || item.productId);
        const warehouseId = Number(item.warehouseId) || null;
        await changeStock(tx, materialId, warehouseId, quantity, String(item.description || item.productName));
        await tx.insert(inventoryMovementsTable).values({
          materialId, fromLocationId: null, toLocationId: warehouseId, quantityKg: String(quantity),
          reason: "Sales Dispatch Reversal", notes: `Deleted Delivery Challan ${doc.dcNumber}`,
          createdByUserId: ctx.userId, movementDate: ctx.date,
        });
      }
      out.details.push(`returned ${quantity} of ${item.description || item.productName} to stock`);
    }
    // stockDeducted stays true so the challan can never be dispatched again.
    await tx.update(deliveryChallansTable).set({ status: "Cancelled" }).where(eq(deliveryChallansTable.id, doc.id));
    out.description = `delivery challan ${doc.dcNumber} (${doc.clientName})`;
    return out;
  },
};

async function restoreVaultDispatch(tx: any, ctx: ReversalContext, dc: any, item: any, quantity: number) {
  const reservation = item.vaultReservationId
    ? (await tx.select().from(vaultSalesReservationsTable).where(eq(vaultSalesReservationsTable.id, Number(item.vaultReservationId))).limit(1))[0]
    : null;
  const vaultType = reservation?.vaultType || item.vaultType;
  const stockId = Number(reservation?.vaultStockId || item.vaultStockId);
  if (vaultType === "spawn") {
    const [stock] = await tx.select().from(spawnEntriesTable).where(eq(spawnEntriesTable.id, stockId)).limit(1);
    if (!stock) throw fail(`Spawn batch ${item.vaultReference || stockId} no longer exists`);
    const balance = qty(qty(stock.quantityKg) + quantity);
    await tx.update(spawnEntriesTable).set({
      quantityKg: String(balance), status: "available",
      ...(reservation ? { reservedQuantityKg: String(qty(qty(stock.reservedQuantityKg) + quantity)) } : {}),
    }).where(eq(spawnEntriesTable.id, stock.id));
    await tx.insert(spawnVaultTransactionsTable).values({
      transactionKey: `sales-dc:${dc.id}:line:${item.id}:reversal`, spawnEntryId: stock.id, transactionType: "SALES_DISPATCH_REVERSAL",
      quantityInKg: String(quantity), quantityOutKg: "0", balanceAfterKg: String(balance), referenceType: "DELIVERY_CHALLAN",
      referenceId: dc.id, reference: dc.dcNumber, notes: `Deleted delivery challan ${dc.dcNumber}: ${ctx.reason}`, recordedByUserId: ctx.userId,
    });
  } else {
    const [stock] = await tx.select().from(casingSoilInventorySourcesTable).where(eq(casingSoilInventorySourcesTable.id, stockId)).limit(1);
    if (!stock) throw fail(`Casing soil lot ${item.vaultReference || stockId} no longer exists`);
    await tx.update(casingSoilInventorySourcesTable).set({
      availableQuantityKg: String(qty(qty(stock.availableQuantityKg) + quantity)),
      salesDispatchedQuantityKg: String(Math.max(0, qty(qty(stock.salesDispatchedQuantityKg) - quantity))),
      status: "available",
      ...(reservation ? { reservedQuantityKg: String(qty(qty(stock.reservedQuantityKg) + quantity)) } : {}),
    }).where(eq(casingSoilInventorySourcesTable.id, stock.id));
  }
  if (reservation) {
    const dispatched = Math.max(0, qty(qty(reservation.dispatchedQuantity) - quantity));
    await tx.update(vaultSalesReservationsTable).set({ dispatchedQuantity: String(dispatched), status: "active", updatedAt: new Date() })
      .where(eq(vaultSalesReservationsTable.id, reservation.id));
  }
}

// ── Purchase (Flex) ─────────────────────────────────────────────────────────
const goodsReceipt: ReversalHandler = {
  label: "Goods Receipt",
  moduleName: "Purchase",
  scope: () => "flex.goods_receipts",
  load: (database, org, id) => first(database.select().from(goodsReceiptsTable)
    .where(and(eq(goodsReceiptsTable.organizationId, org), eq(goodsReceiptsTable.id, id)))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (doc.status === "Cancelled") blockers.push(`${doc.grnNumber} is already deleted`);
    const invoices = (await all(database, purchaseInvoicesTable, org)).filter((row) => row.status !== "Cancelled"
      && (Number(row.goodsReceiptId) === Number(doc.id) || norm(row.grnReference).split(/[,\s]+/).includes(norm(doc.grnNumber))));
    for (const invoice of invoices) blockers.push(`Purchase invoice ${invoice.invoiceNumber} is based on it. Delete the invoice first.`);
    const returns = (await all(database, purchaseReturnsTable, org)).filter((row) => !isDead(row.status) && norm(row.grnReference) === norm(doc.grnNumber));
    for (const row of returns) blockers.push(`Purchase return ${row.returnNumber} refers to it. Delete the return first.`);
    const plan = await grnPlan(database, doc);
    blockers.push(...plan.errors, ...(await stockShortfall(database, plan.needs)), ...(await grnVaultShortfall(database, doc, plan)));
    return {
      documentNumber: doc.grnNumber,
      summary: `Goods receipt ${doc.grnNumber} – ${doc.vendorName} received ${doc.receivedDate}`,
      blockers,
      effects: [
        ...[...plan.needs.values()].map((need) => `Take ${need.quantity} of ${need.label} back out of stock`),
        ...plan.vaultLines.map((line) => `Remove ${line.quantity} from the ${line.vaultType.replace("_", " ")} vault (${line.reference || "lot"})`),
        "Purchase orders it completed go back to open",
        "Mark the receipt Cancelled",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const plan = await grnPlan(tx, doc);
    if (plan.errors.length) throw fail(plan.errors.join("; "));
    for (const line of plan.lines) {
      await changeStock(tx, line.materialId, line.locationId, -line.quantity, line.label);
      await tx.insert(inventoryMovementsTable).values({
        materialId: line.materialId, fromLocationId: line.locationId, toLocationId: null, quantityKg: String(line.quantity),
        reason: "Inward Reversal", notes: `Deleted Goods Receipt ${doc.grnNumber}${line.poNumber ? ` (${line.poNumber})` : ""}`,
        createdByUserId: ctx.userId, movementDate: ctx.date,
      });
      out.details.push(`took ${line.quantity} of ${line.label} back out of stock`);
    }
    for (const line of plan.vaultLines) await reverseGrnVaultLine(tx, ctx, doc, line);
    const poIds = new Set<number>([
      ...(Array.isArray(doc.purchaseOrderIds) ? doc.purchaseOrderIds.map(Number) : []),
      ...(doc.purchaseOrderId ? [Number(doc.purchaseOrderId)] : []),
    ].filter(Boolean));
    for (const poId of poIds) {
      const [po] = await tx.select().from(purchaseOrdersTable).where(eq(purchaseOrdersTable.id, poId)).limit(1);
      if (po?.status === "Completed") {
        await tx.update(purchaseOrdersTable).set({ status: po.sentAt ? "Sent" : "Approved" }).where(eq(purchaseOrdersTable.id, po.id));
        out.details.push(`reopened purchase order ${po.poNumber}`);
      }
      const siblings = (await tx.select().from(goodsReceiptsTable).where(eq(goodsReceiptsTable.organizationId, ctx.org))).filter((row: any) =>
        Number(row.id) !== Number(doc.id) && row.status === "Complete"
        && ([...(Array.isArray(row.purchaseOrderIds) ? row.purchaseOrderIds.map(Number) : []), Number(row.purchaseOrderId || 0)].includes(poId)));
      for (const sibling of siblings) await tx.update(goodsReceiptsTable).set({ status: "Partial" }).where(eq(goodsReceiptsTable.id, sibling.id));
    }
    await tx.update(goodsReceiptsTable).set({ status: "Cancelled" }).where(eq(goodsReceiptsTable.id, doc.id));
    out.description = `goods receipt ${doc.grnNumber} (${doc.vendorName})`;
    return out;
  },
};

type GrnLine = { materialId: number; locationId: number; quantity: number; label: string; poNumber: string };
type GrnVaultLine = { vaultType: string; quantity: number; reference: string; postingKey: string; itemId: number };
async function grnPlan(database: any, doc: any) {
  const warehouses = await warehouseByName(database);
  const materials = (await database.select().from(materialsTable)) as any[];
  const lines: GrnLine[] = [];
  const vaultLines: GrnVaultLine[] = [];
  const errors: string[] = [];
  const needs = new Map<string, any>();
  const spawnPostings = ((await database.select().from(spawnVaultTransactionsTable)) as any[])
    .filter((row) => row.referenceType === "GOODS_RECEIPT" && Number(row.referenceId) === Number(doc.id) && row.transactionType === "PURCHASE_IN");
  for (const line of (Array.isArray(doc.lineItems) ? doc.lineItems : []) as any[]) {
    const quantity = qty(line.receivedQty);
    if (!(quantity > 0)) continue;
    const warehouse = warehouses.get(norm(line.warehouse));
    const material = materials.find((row) => Number(row.id) === Number(line.itemId));
    const label = `${material?.name || line.description || "item"} in ${line.warehouse || "warehouse"}`;
    if (!warehouse) { errors.push(`Warehouse ${line.warehouse} of ${label} no longer exists`); continue; }
    lines.push({ materialId: Number(line.itemId), locationId: Number(warehouse.id), quantity, label, poNumber: line.poNumber || "" });
    addNeed(needs, Number(line.itemId), Number(warehouse.id), quantity, label);
    const postingKey = `grn:${doc.id}:line:${line.poLineId || line.itemId}`;
    if (spawnPostings.some((row) => row.transactionKey === postingKey))
      vaultLines.push({ vaultType: "spawn", quantity, reference: line.externalReference || doc.grnNumber, postingKey, itemId: Number(line.itemId) });
    else if (line.externalVaultType === "casing_soil" || line.externalVaultType === "grow_bag")
      vaultLines.push({ vaultType: line.externalVaultType, quantity, reference: String(line.externalReference || ""), postingKey, itemId: Number(line.itemId) });
  }
  return { lines, vaultLines, errors, needs };
}

async function grnVaultShortfall(database: any, doc: any, plan: Awaited<ReturnType<typeof grnPlan>>) {
  const blockers: string[] = [];
  for (const line of plan.vaultLines) {
    const stock = await grnVaultStock(database, line);
    if (!stock) { blockers.push(`The ${line.vaultType.replace("_", " ")} vault lot ${line.reference} no longer exists`); continue; }
    const free = line.vaultType === "spawn"
      ? qty(stock.quantityKg) - qty(stock.reservedQuantityKg)
      : line.vaultType === "casing_soil"
        ? qty(stock.availableQuantityKg) - qty(stock.reservedQuantityKg)
        : qty(stock.availableBags) - qty(stock.reservedBags);
    if (free + 0.00005 < line.quantity)
      blockers.push(`${line.vaultType.replace("_", " ")} lot ${line.reference}: only ${Math.max(0, free)} is free; ${line.quantity} received through ${doc.grnNumber} has been used or reserved`);
  }
  return blockers;
}

async function grnVaultStock(database: any, line: GrnVaultLine) {
  if (line.vaultType === "spawn") {
    const posting = await first(database.select().from(spawnVaultTransactionsTable).where(eq(spawnVaultTransactionsTable.transactionKey, line.postingKey)));
    return posting ? first(database.select().from(spawnEntriesTable).where(eq(spawnEntriesTable.id, Number(posting.spawnEntryId)))) : null;
  }
  if (line.vaultType === "casing_soil")
    return first(database.select().from(casingSoilInventorySourcesTable).where(eq(casingSoilInventorySourcesTable.sourceKey, `external-grn:${line.reference.toLowerCase()}`)));
  return first(database.select().from(growBagInventorySourcesTable).where(eq(growBagInventorySourcesTable.sourceKey, growBagExternalSourceKey(line.reference))));
}

async function reverseGrnVaultLine(tx: any, ctx: ReversalContext, doc: any, line: GrnVaultLine) {
  const stock = await grnVaultStock(tx, line);
  if (!stock) throw fail(`The ${line.vaultType} vault lot ${line.reference} no longer exists`);
  if (line.vaultType === "spawn") {
    const balance = qty(qty(stock.quantityKg) - line.quantity);
    if (balance - qty(stock.reservedQuantityKg) < -0.00005) throw fail(`Spawn lot ${line.reference} no longer holds ${line.quantity} kg`);
    await tx.update(spawnEntriesTable).set({
      quantityKg: String(balance), producedQuantityKg: String(Math.max(0, qty(qty(stock.producedQuantityKg) - line.quantity))),
      status: balance <= 0 ? "depleted" : stock.status,
    }).where(eq(spawnEntriesTable.id, stock.id));
    await tx.insert(spawnVaultTransactionsTable).values({
      transactionKey: `${line.postingKey}:reversal`, spawnEntryId: stock.id, transactionType: "PURCHASE_IN_REVERSAL",
      quantityInKg: "0", quantityOutKg: String(line.quantity), balanceAfterKg: String(balance), referenceType: "GOODS_RECEIPT",
      referenceId: doc.id, reference: doc.grnNumber, notes: `Deleted goods receipt ${doc.grnNumber}: ${ctx.reason}`, recordedByUserId: ctx.userId,
    });
  } else if (line.vaultType === "casing_soil") {
    const available = qty(qty(stock.availableQuantityKg) - line.quantity);
    if (available - qty(stock.reservedQuantityKg) < -0.00005) throw fail(`Casing soil lot ${line.reference} no longer holds ${line.quantity} kg`);
    await tx.update(casingSoilInventorySourcesTable).set({
      availableQuantityKg: String(available), originalQuantityKg: String(Math.max(0, qty(qty(stock.originalQuantityKg) - line.quantity))),
      status: available <= 0 ? "depleted" : stock.status,
    }).where(eq(casingSoilInventorySourcesTable.id, stock.id));
    await tx.insert(casingSoilTransactionsTable).values({
      transactionType: "buy", quantityKg: String(-line.quantity), counterparty: line.reference, transactionDate: ctx.date,
      notes: `Reversal: deleted goods receipt ${doc.grnNumber}`, recordedByUserId: ctx.userId,
    });
  } else {
    const available = Math.round(qty(stock.availableBags) - line.quantity);
    if (available - qty(stock.reservedBags) < 0) throw fail(`Grow bag lot ${line.reference} no longer holds ${line.quantity} bags`);
    await tx.update(growBagInventorySourcesTable).set({
      availableBags: available, originalBags: Math.max(0, Math.round(qty(stock.originalBags) - line.quantity)),
      status: available <= 0 ? "depleted" : stock.status,
    }).where(eq(growBagInventorySourcesTable.id, stock.id));
  }
}

async function payableForInvoice(database: any, org: number, invoice: any) {
  return (await all(database, accountsPayableTable, org)).filter((row) =>
    row.entryType !== "Debit Note" && ((row.sourceType === "Purchase Invoice" && Number(row.sourceId) === Number(invoice.id))
      || (!row.sourceId && norm(row.billNumber) === norm(invoice.invoiceNumber) && norm(row.vendorName) === norm(invoice.vendorName))));
}

const purchaseInvoice: ReversalHandler = {
  label: "Purchase Invoice",
  moduleName: "Purchase",
  scope: () => "flex.purchase_invoices",
  load: (database, org, id) => first(database.select().from(purchaseInvoicesTable)
    .where(and(eq(purchaseInvoicesTable.organizationId, org), eq(purchaseInvoicesTable.id, id)))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (doc.status === "Cancelled") blockers.push(`${doc.invoiceNumber} is already deleted`);
    const bills = await payableForInvoice(database, org, doc);
    const billIds = new Set(bills.map((row) => Number(row.id)));
    const payments = (await all(database, vendorPaymentsTable, org)).filter((row) => !isDead(row.status)
      && (billIds.has(Number(row.payableId)) || (!row.payableId && norm(row.invoiceReference) === norm(doc.invoiceNumber))));
    const bulkIds = new Set(payments.filter((row) => row.bulkPaymentId).map((row) => Number(row.bulkPaymentId)));
    for (const bulk of (await all(database, bulkPaymentsTable, org)).filter((row) => bulkIds.has(Number(row.id))))
      blockers.push(`Paid through bulk payment ${bulk.bulkNumber}. Delete it first.`);
    for (const payment of payments.filter((row) => !row.bulkPaymentId && row.paymentMode !== ADVANCE_ADJUSTMENT))
      blockers.push(`Vendor payment ${payment.paymentNumber} (${payment.status}) is recorded against it. Delete or reject it first.`);
    const appliedAdvances = await appliedPiecesFor(database, org, "ap", [...billIds]);
    for (const bill of bills) {
      const manualPaid = m(bill.paidAmount) - payments.reduce((sum, row) => sum + (row.status === "Approved" ? m(row.amount) : 0), 0);
      if (manualPaid > 0.009 && !payments.length) blockers.push(`${formatMoney(bill.paidAmount)} has been paid against ${bill.billNumber}. Delete those payments first.`);
    }
    const returns = (await all(database, purchaseReturnsTable, org)).filter((row) => !isDead(row.status) && norm(row.invoiceReference) === norm(doc.invoiceNumber));
    for (const row of returns) blockers.push(`Purchase return ${row.returnNumber} (${row.status}) refers to it. Delete the return first.`);
    const notes = (await all(database, accountsPayableTable, org)).filter((row) => row.entryType === "Debit Note" && norm(row.againstBillNumber) === norm(doc.invoiceNumber) && norm(row.vendorName) === norm(doc.vendorName));
    for (const row of notes) blockers.push(`Debit note ${row.billNumber} is linked to it. Delete it first.`);
    const journals = (await all(database, journalEntriesTable, org)).filter((row) => !row.reversedByEntryId && !row.reversalOfEntryId
      && (Number(row.id) === Number(doc.journalEntryId) || (row.sourceType === "Purchase Invoice" && Number(row.sourceId) === Number(doc.id))));
    return {
      documentNumber: doc.invoiceNumber,
      summary: `Purchase invoice ${doc.invoiceNumber} – ${doc.vendorName}, ${formatMoney(doc.amount)} dated ${doc.invoiceDate}`,
      blockers,
      effects: [
        ...journals.map((row) => `Post a reversing journal for ${row.reference}, dated the deletion date`),
        ...(appliedAdvances.length ? [`Release ${formatMoney(appliedTotal(appliedAdvances))} of vendor advance applied to it (it becomes available for other bills), reversing those adjustment journals`] : []),
        ...bills.map((row) => `Remove bill ${row.billNumber} from Accounts Payable`),
        "Mark the invoice Cancelled (the goods receipt stays; delete it separately to take the stock back out)",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const journals = (await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, ctx.org))).filter((row: any) =>
      !row.reversedByEntryId && !row.reversalOfEntryId
      && (Number(row.id) === Number(doc.journalEntryId) || (row.sourceType === "Purchase Invoice" && Number(row.sourceId) === Number(doc.id))));
    for (const journal of journals) await reverseJournal(tx, ctx, journal.id, `purchase invoice ${doc.invoiceNumber}`, out);
    const invoiceBills = await payableForInvoice(tx, ctx.org, doc);
    await releaseAppliedAdvances(tx, ctx, await appliedPiecesFor(tx, ctx.org, "ap", invoiceBills.map((row: any) => Number(row.id))), out);
    for (const bill of invoiceBills) {
      await tx.delete(accountsPayableTable).where(eq(accountsPayableTable.id, bill.id));
      out.details.push(`removed bill ${bill.billNumber} from Accounts Payable`);
    }
    await tx.update(purchaseInvoicesTable).set({ status: "Cancelled", isPostedToLedger: false }).where(eq(purchaseInvoicesTable.id, doc.id));
    out.description = `purchase invoice ${doc.invoiceNumber} (${doc.vendorName}, ${formatMoney(doc.amount)})`;
    return out;
  },
};

const vendorPayment: ReversalHandler = {
  label: "Vendor Payment",
  moduleName: "Purchase",
  scope: () => "flex.vendor_payments",
  load: (database, org, id) => first(database.select().from(vendorPaymentsTable)
    .where(and(eq(vendorPaymentsTable.organizationId, org), eq(vendorPaymentsTable.id, id)))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (doc.bulkPaymentId) {
      const bulk = await first(database.select().from(bulkPaymentsTable).where(eq(bulkPaymentsTable.id, Number(doc.bulkPaymentId))));
      blockers.push(`This payment is part of bulk payment ${bulk?.bulkNumber || doc.bulkPaymentId}. Delete the bulk payment instead.`);
    }
    if (doc.status !== "Approved" || !doc.journalEntryId) blockers.push(`${doc.paymentNumber} is not posted (status ${doc.status}). Use the normal delete or reject instead.`);
    if (doc.paymentMode === ADVANCE_ADJUSTMENT)
      blockers.push(`This is a vendor advance applied to ${doc.invoiceReference}. Undo it from the Vendor Ledger (Undo on the applied advance) instead.`);
    const journal = await journalLabel(database, org, doc.journalEntryId);
    return {
      documentNumber: doc.paymentNumber,
      summary: `Payment of ${formatMoney(doc.amount)} to ${doc.vendorName} for ${doc.invoiceReference} on ${doc.paymentDate}`,
      blockers,
      effects: [
        ...(journal ? [`Post a reversing journal for ${journal}, dated the deletion date`] : []),
        `${doc.invoiceReference}: ${formatMoney(doc.amount)} becomes outstanding again`,
        "Remove the payment",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    await reverseJournal(tx, ctx, doc.journalEntryId, `vendor payment ${doc.paymentNumber}`, out);
    const bills = (await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, ctx.org))) as any[];
    const bill = doc.payableId ? bills.find((row) => Number(row.id) === Number(doc.payableId)) : bills.find((row) => row.entryType !== "Debit Note" && norm(row.billNumber) === norm(doc.invoiceReference));
    if (bill) {
      const paidAmount = Math.max(0, m(m(bill.paidAmount) - m(doc.amount)));
      const statuses = payableStatuses(bill, paidAmount, ctx.date);
      await tx.update(accountsPayableTable).set({ paidAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
      if (bill.sourceType === "Purchase Invoice" && bill.sourceId)
        await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, Number(bill.sourceId)));
      out.details.push(`${bill.billNumber} reopened by ${formatMoney(doc.amount)}`);
    }
    await tx.delete(vendorPaymentsTable).where(eq(vendorPaymentsTable.id, doc.id));
    out.description = `vendor payment ${doc.paymentNumber} of ${formatMoney(doc.amount)} to ${doc.vendorName} for ${doc.invoiceReference}`;
    return out;
  },
};

const purchaseReturn: ReversalHandler = {
  label: "Purchase Return / Debit Note",
  moduleName: "Purchase",
  scope: () => "flex.purchase_returns",
  load: (database, org, id) => first(database.select().from(purchaseReturnsTable)
    .where(and(eq(purchaseReturnsTable.organizationId, org), eq(purchaseReturnsTable.id, id)))),
  async preview(database, org, doc) {
    const blockers: string[] = [];
    if (doc.status === "Cancelled") blockers.push(`${doc.returnNumber} is already deleted`);
    else if (doc.status !== "Product Dispatched") blockers.push(`${doc.returnNumber} has not been dispatched (status ${doc.status}). Use the normal delete or reject instead.`);
    const debitNotes = (await all(database, accountsPayableTable, org)).filter((row) => row.entryType === "Debit Note" && row.sourceType === "Purchase Return" && Number(row.sourceId) === Number(doc.id));
    for (const note of debitNotes)
      if (m(note.appliedAmount) > 0.009) blockers.push(`Debit note ${note.billNumber} has been applied (${formatMoney(note.appliedAmount)}). Reverse that application first.`);
    const plan = await purchaseReturnPlan(database, doc);
    blockers.push(...plan.errors);
    return {
      documentNumber: doc.returnNumber,
      summary: `Purchase return ${doc.returnNumber} – ${doc.vendorName}, ${formatMoney(doc.refundAmount)}`,
      blockers,
      effects: [
        ...plan.lines.map((line) => `Put ${line.quantity} of ${line.label} back into stock`),
        ...(debitNotes.length
          ? debitNotes.map((note) => `Reverse debit note ${note.billNumber} (its journal is mirrored) and remove it from Accounts Payable`)
          : doc.invoiceReference && m(doc.refundAmount) > 0 ? [`${doc.invoiceReference}: the ${formatMoney(doc.refundAmount)} adjusted by this return becomes payable again`] : []),
        "Mark the return Cancelled",
      ],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const plan = await purchaseReturnPlan(tx, doc);
    if (plan.errors.length) throw fail(plan.errors.join("; "));
    for (const line of plan.lines) {
      await changeStock(tx, line.materialId, line.locationId, line.quantity, line.label);
      await tx.insert(inventoryMovementsTable).values({
        materialId: line.materialId, fromLocationId: null, toLocationId: line.locationId, quantityKg: String(line.quantity),
        reason: "Purchase Return Reversal", notes: `Deleted ${doc.returnNumber}`, createdByUserId: ctx.userId, movementDate: ctx.date,
      });
      out.details.push(`put ${line.quantity} of ${line.label} back into stock`);
    }
    const payables = (await tx.select().from(accountsPayableTable).where(eq(accountsPayableTable.organizationId, ctx.org))) as any[];
    const debitNotes = payables.filter((row) => row.entryType === "Debit Note" && row.sourceType === "Purchase Return" && Number(row.sourceId) === Number(doc.id));
    if (debitNotes.length) {
      for (const note of debitNotes) {
        await reverseJournal(tx, ctx, note.journalEntryId, `debit note ${note.billNumber}`, out);
        const journals = (await tx.select().from(journalEntriesTable).where(eq(journalEntriesTable.organizationId, ctx.org))).filter((row: any) =>
          !row.reversedByEntryId && !row.reversalOfEntryId && row.sourceType === "Purchase Return Debit Note" && String(row.reference).endsWith(`:${doc.id}`));
        for (const journal of journals) await reverseJournal(tx, ctx, journal.id, `debit note ${note.billNumber}`, out);
        await tx.delete(accountsPayableTable).where(eq(accountsPayableTable.id, note.id));
      }
    } else if (doc.invoiceReference && m(doc.refundAmount) > 0) {
      const bill = payables.find((row) => row.entryType !== "Debit Note" && norm(row.billNumber) === norm(doc.invoiceReference) && norm(row.vendorName) === norm(doc.vendorName));
      if (bill) {
        const adjustedAmount = Math.max(0, m(m(bill.adjustedAmount) - Math.min(m(doc.refundAmount), m(bill.adjustedAmount))));
        const statuses = payableStatuses({ ...bill, adjustedAmount }, m(bill.paidAmount), ctx.date);
        await tx.update(accountsPayableTable).set({ adjustedAmount, status: statuses.billStatus }).where(eq(accountsPayableTable.id, bill.id));
        if (bill.sourceType === "Purchase Invoice" && bill.sourceId)
          await tx.update(purchaseInvoicesTable).set({ status: statuses.invoiceStatus }).where(eq(purchaseInvoicesTable.id, Number(bill.sourceId)));
        out.details.push(`${bill.billNumber} adjustment reduced to ${formatMoney(adjustedAmount)}`);
      }
    }
    await tx.update(purchaseReturnsTable).set({ status: "Cancelled" }).where(eq(purchaseReturnsTable.id, doc.id));
    out.description = `purchase return ${doc.returnNumber} (${doc.vendorName}, ${formatMoney(doc.refundAmount)})`;
    return out;
  },
};

async function purchaseReturnPlan(database: any, doc: any) {
  const warehouses = await warehouseByName(database);
  const materials = (await database.select().from(materialsTable)) as any[];
  const lines: { materialId: number; locationId: number; quantity: number; label: string }[] = [];
  const errors: string[] = [];
  for (const line of (Array.isArray(doc.lineItems) ? doc.lineItems : []) as any[]) {
    const quantity = qty(line.returnQty);
    if (!(quantity > 0)) continue;
    const material = Number(line.itemId)
      ? materials.find((row) => Number(row.id) === Number(line.itemId))
      : materials.find((row) => norm(row.name) === norm(line.item || line.description));
    const warehouse = warehouses.get(norm(line.warehouse));
    if (!material || !warehouse) { errors.push(`${line.item || "A returned item"} or warehouse ${line.warehouse || ""} no longer exists`); continue; }
    lines.push({ materialId: Number(material.id), locationId: Number(warehouse.id), quantity, label: `${material.name} in ${warehouse.locationName}` });
  }
  return { lines, errors };
}

// ── Inventory: manual adjustments and transfers ─────────────────────────────
// Stock written by other documents is deleted through that document.
const SYSTEM_ADJUSTMENT_REASONS = new Set([
  "batch consumption", "production", "casing soil production inward", "manual purchased casing soil inward",
  "vehicle fuel issue", "production_consumption", "casing run consumption",
]);
const SYSTEM_MOVEMENT_REASONS = new Set([
  "inward", "purchase return", "sales dispatch", "inward reversal", "purchase return reversal", "sales dispatch reversal", "sales return reversal",
]);

const inventoryAdjustment: ReversalHandler = {
  label: "Stock Adjustment",
  moduleName: "Inventory",
  scope: () => "inventory.stock",
  load: (database, _org, id) => first(database.select().from(inventoryAdjustmentsTable).where(eq(inventoryAdjustmentsTable.id, id))),
  async preview(database, _org, doc) {
    const blockers: string[] = [];
    const material = await first(database.select().from(materialsTable).where(eq(materialsTable.id, Number(doc.materialId))));
    if (doc.reversedById) blockers.push("This adjustment is already reversed");
    if (doc.reversalOfId) blockers.push("This is a reversal and cannot be deleted");
    if (SYSTEM_ADJUSTMENT_REASONS.has(norm(doc.reason)))
      blockers.push(`This stock entry was posted automatically (${doc.reason}${doc.reference ? `, ${doc.reference}` : ""}). Delete it from its source document.`);
    const delta = qty(doc.quantityDelta);
    const needs = new Map<string, any>();
    if (delta > 0) addNeed(needs, Number(doc.materialId), Number(doc.locationId) || null, delta, material?.name || "item");
    blockers.push(...(await stockShortfall(database, needs)));
    return {
      documentNumber: doc.reference || `ADJ-${doc.id}`,
      summary: `${delta >= 0 ? "Stock in" : "Stock out"} of ${Math.abs(delta)} ${material?.unit || ""} ${material?.name || ""} – ${doc.reason}`,
      blockers,
      effects: [`${delta >= 0 ? "Take" : "Put"} ${Math.abs(delta)} of ${material?.name || "the item"} ${delta >= 0 ? "back out of" : "back into"} stock with an opposite adjustment dated the deletion date`],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const delta = qty(doc.quantityDelta);
    const [material] = await tx.select().from(materialsTable).where(eq(materialsTable.id, Number(doc.materialId))).limit(1);
    await changeStock(tx, Number(doc.materialId), Number(doc.locationId) || null, -delta, material?.name || "item");
    const [reversal] = await tx.insert(inventoryAdjustmentsTable).values({
      materialId: doc.materialId, locationId: doc.locationId ?? null, quantityDelta: String(-delta),
      reason: `Reversal: ${doc.reason}`, reference: doc.reference ? `REV:${doc.reference}` : `REV:ADJ-${doc.id}`,
      notes: `Deleted adjustment #${doc.id}: ${ctx.reason}`, adjustedByUserId: ctx.userId, movementDate: ctx.date, reversalOfId: doc.id,
    }).returning();
    await tx.update(inventoryAdjustmentsTable).set({ reversedById: reversal.id }).where(eq(inventoryAdjustmentsTable.id, doc.id));
    out.description = `stock adjustment ${doc.reference || `#${doc.id}`} (${delta} of ${material?.name || "item"}, ${doc.reason})`;
    return out;
  },
};

const inventoryTransfer: ReversalHandler = {
  label: "Stock Transfer",
  moduleName: "Inventory",
  scope: () => "inventory.stock",
  load: (database, _org, id) => first(database.select().from(inventoryMovementsTable).where(eq(inventoryMovementsTable.id, id))),
  async preview(database, _org, doc) {
    const blockers: string[] = [];
    const material = await first(database.select().from(materialsTable).where(eq(materialsTable.id, Number(doc.materialId))));
    if (doc.reversedById) blockers.push("This transfer is already reversed");
    if (doc.reversalOfId) blockers.push("This is a reversal and cannot be deleted");
    if (SYSTEM_MOVEMENT_REASONS.has(norm(doc.reason)) || !doc.fromLocationId || !doc.toLocationId)
      blockers.push(`This stock movement was posted by ${doc.notes || doc.reason || "another document"}. Delete that document instead.`);
    const needs = new Map<string, any>();
    if (doc.toLocationId) addNeed(needs, Number(doc.materialId), Number(doc.toLocationId), qty(doc.quantityKg), `${material?.name || "item"} at the destination`);
    blockers.push(...(await stockShortfall(database, needs)));
    return {
      documentNumber: `TRF-${doc.id}`,
      summary: `Transfer of ${qty(doc.quantityKg)} ${material?.name || ""}${doc.reason ? ` – ${doc.reason}` : ""}`,
      blockers,
      effects: [`Move ${qty(doc.quantityKg)} of ${material?.name || "the item"} back to the source warehouse, dated the deletion date`],
    };
  },
  async execute(tx, ctx, doc) {
    const out: ReversalResult = { description: "", reversalJournalIds: [], details: [] };
    const quantity = qty(doc.quantityKg);
    const [material] = await tx.select().from(materialsTable).where(eq(materialsTable.id, Number(doc.materialId))).limit(1);
    await changeStock(tx, Number(doc.materialId), Number(doc.toLocationId), -quantity, material?.name || "item");
    await changeStock(tx, Number(doc.materialId), Number(doc.fromLocationId), quantity, material?.name || "item");
    const [reversal] = await tx.insert(inventoryMovementsTable).values({
      materialId: doc.materialId, fromLocationId: doc.toLocationId, toLocationId: doc.fromLocationId, quantityKg: String(quantity),
      reason: `Reversal of transfer TRF-${doc.id}`, notes: `Deleted: ${ctx.reason}`, createdByUserId: ctx.userId, movementDate: ctx.date, reversalOfId: doc.id,
    }).returning();
    await tx.update(inventoryMovementsTable).set({ reversedById: reversal.id }).where(eq(inventoryMovementsTable.id, doc.id));
    out.description = `stock transfer TRF-${doc.id} (${quantity} of ${material?.name || "item"})`;
    return out;
  },
};

export const reversalHandlers: Record<string, ReversalHandler> = {
  bulk_payment: bulkPayment,
  journal_entry: journalEntry,
  manual_ar_receipt: manualPaymentHandler("ar"),
  manual_ap_payment: manualPaymentHandler("ap"),
  ar_entry: manualEntryHandler("ar"),
  ap_entry: manualEntryHandler("ap"),
  ledger_advance: ledgerAdvanceHandler(),
  advance_application: advanceApplication,
  bank_cash: bankCash,
  sales_invoice: salesInvoice,
  sales_payment: salesPayment,
  receivable_adjustment: receivableAdjustment,
  sales_return: salesReturn,
  delivery_challan: deliveryChallan,
  goods_receipt: goodsReceipt,
  purchase_invoice: purchaseInvoice,
  vendor_payment: vendorPayment,
  purchase_return: purchaseReturn,
  inventory_adjustment: inventoryAdjustment,
  inventory_transfer: inventoryTransfer,
};

// Runs one deletion: re-reads the document inside the transaction, refuses if
// anything now blocks it, then reverses it.
export async function executeReversal(documentType: string, documentId: number, ctx: ReversalContext, database: any = db) {
  const handler = reversalHandlers[documentType];
  if (!handler) throw fail(`Unknown document type ${documentType}`, 400);
  return database.transaction(async (tx: any) => {
    const doc = await handler.load(tx, ctx.org, documentId);
    if (!doc) throw fail(`${handler.label} not found`, 404);
    const preview = await handler.preview(tx, ctx.org, doc);
    if (preview.blockers.length) throw Object.assign(fail(preview.blockers.join(" ")), { blockers: preview.blockers });
    const result = await handler.execute(tx, ctx, doc);
    return { ...result, preview };
  });
}
