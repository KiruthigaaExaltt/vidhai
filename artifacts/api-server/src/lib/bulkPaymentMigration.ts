// Pure planning rules for merging historical ledger-dialog payments (one
// journal per invoice) into bulk payments (one journal per submission).
// The migration script reads the database, feeds candidates here, and applies
// the plan with backups; keeping the rules pure makes them testable.

import { round2 } from "./bulkPayments";

export type CandidateType =
  | "sales_payment"
  | "manual_ar"
  | "customer_advance"
  | "vendor_payment"
  | "manual_ap"
  | "vendor_advance";

export type MigrationCandidate = {
  key: string; // e.g. "sales_payment:12"
  kind: "customer" | "vendor";
  type: CandidateType;
  recordId: number | null; // sales_payments / vendor_payments / party_ledger_entries id
  journalEntryId: number;
  partyId: number | null;
  partyName: string;
  date: string;
  settlementAccountId: number | null;
  method: string;
  reference: string;
  documentNumber: string; // "Advance" for advances
  itemId: number | null; // accounts_receivable / accounts_payable id
  sourceType: string; // "Sales Invoice" | "Purchase Invoice" | "Manual" | "Advance"
  sourceId: number | null;
  amount: number;
  tds: number;
  charges: number;
  // Reasons this candidate must not be touched.
  alreadyBulk?: boolean;
  journalMissing?: boolean;
  journalReversed?: boolean;
  journalShared?: boolean;
};

export type PlannedGroup = {
  id: string;
  rule: "batch-tag" | "typed-reference";
  label: string; // LP tag or typed prefix
  kind: "customer" | "vendor";
  partyId: number;
  partyName: string;
  date: string;
  settlementAccountId: number;
  method: string;
  typedReference: string;
  members: MigrationCandidate[];
  allocated: number;
  advance: number;
  tds: number;
  charges: number;
};
export type AmbiguousGroup = { label: string; reason: string; members: MigrationCandidate[] };

const norm = (value: unknown) => String(value ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const BATCH_TAG = /\bLP-[0-9A-Z]+\b/i;

// What a historical reference says about the submission it came from.
//   "<doc> / LP-K3J9"   or "Advance / LP-K3J9"   -> batch tag LP-K3J9
//   "<typed> / <doc>"   or "<typed> / Advance"    -> typed prefix
//   "<typed>"                                     -> single payment, nothing to merge
// Manual AR/AP journals wrap it as "<reference> (AUTO:...)".
export function parseBatchReference(reference: string, documentNumber: string): { tag?: string; prefix?: string } {
  const text = String(reference || "").split(" (AUTO:")[0].trim();
  const tag = text.match(BATCH_TAG)?.[0];
  if (tag) return { tag: tag.toUpperCase() };
  const doc = String(documentNumber || "").trim();
  if (!doc) return {};
  const suffix = ` / ${doc}`;
  if (text.length > suffix.length && text.toLowerCase().endsWith(suffix.toLowerCase())) {
    const prefix = text.slice(0, text.length - suffix.length).trim();
    if (prefix) return { prefix };
  }
  return {};
}

function blocked(candidate: MigrationCandidate) {
  if (candidate.alreadyBulk) return "already part of a bulk payment";
  if (candidate.journalMissing) return "journal entry missing";
  if (candidate.journalReversed) return "journal entry reversed";
  if (candidate.journalShared) return "journal entry shared with another record";
  if (!candidate.partyId) return "party not identified";
  if (!candidate.settlementAccountId) return "bank/cash account not identified";
  return "";
}

const sameValue = (members: MigrationCandidate[], pick: (row: MigrationCandidate) => unknown) =>
  new Set(members.map((row) => norm(pick(row)))).size === 1;

function toGroup(id: string, rule: PlannedGroup["rule"], label: string, members: MigrationCandidate[], typedReference: string): PlannedGroup {
  const sorted = [...members].sort((a, b) => a.journalEntryId - b.journalEntryId);
  const first = sorted[0];
  const documents = sorted.filter((row) => !row.type.endsWith("advance"));
  return {
    id, rule, label, kind: first.kind, partyId: Number(first.partyId), partyName: first.partyName,
    date: first.date, settlementAccountId: Number(first.settlementAccountId), method: first.method, typedReference,
    members: sorted,
    allocated: round2(documents.reduce((sum, row) => sum + row.amount, 0)),
    advance: round2(sorted.filter((row) => row.type.endsWith("advance")).reduce((sum, row) => sum + row.amount, 0)),
    tds: round2(sorted.reduce((sum, row) => sum + row.tds, 0)),
    charges: round2(sorted.reduce((sum, row) => sum + row.charges, 0)),
  };
}

// Groups candidates into bulk payments.
//  - Same LP batch tag (one dialog submission): one bulk payment, provided
//    party, date, bank account and method agree.
//  - Typed reference "<typed> / <doc>": grouped only when party, date, bank
//    account, method and the typed prefix all match.
// Anything that does not meet the rule exactly is reported, never merged.
export function planBulkGroups(candidates: MigrationCandidate[]) {
  const groups: PlannedGroup[] = [];
  const ambiguous: AmbiguousGroup[] = [];
  const byTag = new Map<string, MigrationCandidate[]>();
  const byPrefix = new Map<string, MigrationCandidate[]>();
  for (const candidate of candidates) {
    const parsed = parseBatchReference(candidate.reference, candidate.documentNumber);
    if (parsed.tag) {
      const key = `${candidate.kind}|${parsed.tag}`;
      byTag.set(key, [...(byTag.get(key) || []), candidate]);
    } else if (parsed.prefix) {
      const key = `${candidate.kind}|${candidate.partyId ?? candidate.partyName}|${norm(parsed.prefix)}`;
      byPrefix.set(key, [...(byPrefix.get(key) || []), candidate]);
    }
  }
  for (const [key, members] of byTag) {
    const label = key.split("|")[1];
    if (members.length < 2) continue;
    const reason = members.map(blocked).find(Boolean);
    if (reason) { ambiguous.push({ label, reason, members }); continue; }
    const mismatch = [
      ["party", (row: MigrationCandidate) => row.partyId],
      ["date", (row: MigrationCandidate) => row.date],
      ["bank/cash account", (row: MigrationCandidate) => row.settlementAccountId],
      ["payment method", (row: MigrationCandidate) => row.method],
    ].find(([, pick]) => !sameValue(members, pick as any))?.[0];
    if (mismatch) { ambiguous.push({ label, reason: `batch tag shared but ${mismatch} differs`, members }); continue; }
    if (new Set(members.map((row) => row.journalEntryId)).size !== members.length) {
      ambiguous.push({ label, reason: "two records share one journal", members }); continue;
    }
    groups.push(toGroup(`tag:${label}`, "batch-tag", label, members, ""));
  }
  for (const [key, members] of byPrefix) {
    const prefix = members[0] ? parseBatchReference(members[0].reference, members[0].documentNumber).prefix || "" : "";
    if (members.length < 2) continue;
    // Split by the fields that must match; a prefix seen with different
    // dates/accounts/methods is ambiguous as a whole.
    const strict = new Map<string, MigrationCandidate[]>();
    for (const row of members) {
      const strictKey = [row.date, row.settlementAccountId, norm(row.method)].join("|");
      strict.set(strictKey, [...(strict.get(strictKey) || []), row]);
    }
    if (strict.size > 1) {
      ambiguous.push({ label: prefix, reason: "same typed reference used on different dates, accounts or methods", members });
      continue;
    }
    const reason = members.map(blocked).find(Boolean);
    if (reason) { ambiguous.push({ label: prefix, reason, members }); continue; }
    const docs = members.map((row) => norm(row.documentNumber));
    if (new Set(docs).size !== docs.length) {
      ambiguous.push({ label: prefix, reason: "same document paid twice under one typed reference", members });
      continue;
    }
    if (new Set(members.map((row) => row.journalEntryId)).size !== members.length) {
      ambiguous.push({ label: prefix, reason: "two records share one journal", members }); continue;
    }
    groups.push(toGroup(`ref:${key}`, "typed-reference", prefix, members, prefix));
  }
  return { groups, ambiguous };
}

export type JournalLineRow = { id: number; journalEntryId: number; accountId: number; debit: number; credit: number; memo?: string };
export type LineMergePlan = {
  survivorJournalId: number;
  removedJournalIds: number[];
  updates: { id: number; journalEntryId: number; debit: number; credit: number; memo: string; metadata: Record<string, unknown> }[];
  deletes: number[];
  totalDebit: number;
  totalCredit: number;
};

// Folds the members' journals into the lowest-numbered one: each document
// keeps its own receivable/payable line (tagged with the document), while
// bank, TDS and charge lines are combined to one line per account. Every
// account's net movement is unchanged by construction.
export function planLineMerge(group: PlannedGroup, lines: JournalLineRow[], controlAccountId: number): LineMergePlan {
  const journalIds = [...new Set(group.members.map((row) => row.journalEntryId))].sort((a, b) => a - b);
  const survivorJournalId = journalIds[0];
  const memberByJournal = new Map(group.members.map((row) => [row.journalEntryId, row]));
  const idKey = group.kind === "customer" ? "arId" : "apId";
  const updates: LineMergePlan["updates"] = [];
  const deletes: number[] = [];
  const others = new Map<number, JournalLineRow[]>();
  for (const line of [...lines].sort((a, b) => a.id - b.id)) {
    if (!memberByJournal.has(line.journalEntryId)) continue;
    if (Number(line.accountId) === Number(controlAccountId)) {
      const member = memberByJournal.get(line.journalEntryId)!;
      const advance = member.type.endsWith("advance");
      updates.push({
        id: line.id, journalEntryId: survivorJournalId, debit: round2(line.debit), credit: round2(line.credit),
        memo: member.documentNumber,
        metadata: advance
          ? { documentReference: "Advance", advance: true }
          : { [idKey]: member.itemId, documentReference: member.documentNumber, sourceType: member.sourceType, sourceId: member.sourceId },
      });
    } else {
      others.set(Number(line.accountId), [...(others.get(Number(line.accountId)) || []), line]);
    }
  }
  for (const [, accountLines] of others) {
    const net = round2(accountLines.reduce((sum, line) => sum + round2(line.debit) - round2(line.credit), 0));
    const [keep, ...rest] = accountLines;
    deletes.push(...rest.map((line) => line.id));
    if (Math.abs(net) < 0.005) { deletes.push(keep.id); continue; }
    updates.push({
      id: keep.id, journalEntryId: survivorJournalId,
      debit: net > 0 ? net : 0, credit: net < 0 ? -net : 0,
      memo: keep.memo || "",
      metadata: {},
    });
  }
  const totalDebit = round2(updates.reduce((sum, line) => sum + line.debit, 0));
  const totalCredit = round2(updates.reduce((sum, line) => sum + line.credit, 0));
  return { survivorJournalId, removedJournalIds: journalIds.slice(1), updates, deletes, totalDebit, totalCredit };
}

export type Snapshot = Record<string, Record<string, unknown>>;
// Lists every value that differs between two snapshots (same sections and
// keys expected). Money values compare to the paisa.
export function compareSnapshots(before: Snapshot, after: Snapshot, limit = 50) {
  const diffs: string[] = [];
  const sections = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const section of sections) {
    const left = before[section] || {};
    const right = after[section] || {};
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const a = left[key];
      const b = right[key];
      const equal = typeof a === "number" || typeof b === "number"
        ? Math.abs(round2(a) - round2(b)) < 0.005
        : JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
      if (!equal) {
        diffs.push(`${section}[${key}]: before ${JSON.stringify(a ?? null)}, after ${JSON.stringify(b ?? null)}`);
        if (diffs.length >= limit) return diffs;
      }
    }
  }
  return diffs;
}
