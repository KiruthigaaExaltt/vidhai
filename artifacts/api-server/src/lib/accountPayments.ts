// Accounts-only validation shared by manual entry and Excel import.
// The system expense ledger every new bank charge is debited to; the user picks
// only the account the charges are paid from. (Kept here, import-free, so the
// tests can load this module directly.)
export const BANK_CHARGES_ROLE = "bank_charges";
export const BANK_CHARGES_NAME = "Bank Charges";
// The built-in expense account coa() keeps; it becomes the ledger when none is tagged.
export const BANK_CHARGES_CODE = "5150";
// The system expense ledger every transaction fee is debited to (coa() keeps
// it); the fee is paid from the payment's own bank/cash account.
export const TRANSACTION_FEES_ROLE = "transaction_fees";
export const TRANSACTION_FEES_NAME = "Transaction Fees";
export const paymentMethods = ["Bank Transfer", "UPI", "Cheque", "Cash"];
const norm = (value: unknown) => String(value ?? "").trim().replace(/[\u2013\u2014]/g, "-").replace(/\s+/g, " ").toLowerCase();
const supplied = (value: unknown) => value != null && String(value).trim() !== "";
const validId = (value: unknown) => (typeof value === "string" || typeof value === "number") && /^\d+$/.test(String(value).trim()) && Number.isSafeInteger(Number(value)) && Number(value) > 0;
export function paymentMoney(value: unknown, label: string, optional = false) {
  if (!supplied(value) && optional) return 0;
  if ((typeof value !== "string" && typeof value !== "number") ||
    !/^\d*(?:\.\d+)?$/.test(String(value).trim()) || !supplied(value))
    throw new Error(`${label} must be a valid non-negative number`);
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount < 0 || !Number.isSafeInteger(Math.round(amount * 100)))
    throw new Error(`${label} must be a valid non-negative number`);
  return Math.round(amount * 100) / 100;
}
export function paymentDetails(body: Record<string, any>, defaultDate?: string) {
  const transactionDate = String(body.transactionDate || body.paymentDate || body.entryDate || body.date || defaultDate || "").trim();
  const parsed = new Date(`${transactionDate}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(transactionDate) || !Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== transactionDate)
    throw new Error("Payment Date must be a valid YYYY-MM-DD date");
  const method = body.paymentMethod ?? body.paymentMode;
  const paymentMethod = supplied(method) ? paymentMethods.find((item) => norm(item) === norm(method)) : "";
  if (paymentMethod === undefined) throw new Error("Payment Method must be Bank Transfer, UPI, Cheque, or Cash");
  return {
    transactionDate, paymentMethod,
    reference: String(body.reference || body.referenceId || body.invoiceNumber || body.documentReference || "").trim(),
    remarks: String(body.remarks || body.notes || ""),
    period: String(body.period || "").trim(),
    bankCharges: paymentMoney(body.bankCharges, "Bank Charges", true),
    transactionFees: paymentMoney(body.transactionFees, "Transaction Fees", true),
  };
}
// An account the user chose for an amount such as TDS or bank charges: there
// is no default account, so a non-zero amount needs one.
export function chosenAccount(accounts: any[], id: unknown, label: string, amount: number) {
  if (!(amount > 0)) return null;
  if (!supplied(id)) throw new Error(`${label}: choose the account for this amount`);
  // An id from the screens; imports may give the code, the name or "code - name".
  const active = accounts.filter((item) => item.isActive !== false);
  const text = norm(id);
  const account = (validId(id) ? active.find((item) => Number(item.id) === Number(id)) : null)
    || active.find((item) => norm(item.accountCode) === text || norm(item.accountName) === text || norm(`${item.accountCode} - ${item.accountName}`) === text);
  if (!account) throw new Error(`${label}: choose a valid active Chart of Accounts account`);
  return account;
}
// The system "Bank Charges" expense ledger, by role (callers create it first).
export function bankChargesLedger(accounts: any[]) {
  return accounts.find((account) => account.systemRole === BANK_CHARGES_ROLE)
    || accounts.find((account) => String(account.accountCode) === BANK_CHARGES_CODE) || null;
}
// Bank charges are debited to the system "Bank Charges" ledger and credited to
// the account the user says they were paid from; it defaults to the entry's
// own bank/cash account and may be any active account except that ledger.
export function bankChargeAccounts(accounts: any[], paidFrom: unknown, fallbackId: unknown, charges: number) {
  if (!(charges > 0)) return { expense: null, paidFrom: null };
  const expense = bankChargesLedger(accounts);
  if (!expense) throw new Error(`The "${BANK_CHARGES_NAME}" ledger is not configured`);
  if (expense.isActive === false) throw new Error(`The "${expense.accountName}" ledger is inactive: reactivate it in the Chart of Accounts`);
  const source = chosenAccount(accounts, supplied(paidFrom) ? paidFrom : fallbackId, "Bank Charges Account", charges)!;
  if (Number(source.id) === Number(expense.id)) throw new Error(`Bank Charges Account: choose the account the charges were paid from, not "${expense.accountName}"`);
  return { expense, paidFrom: source };
}
export function transactionFeesLedger(accounts: any[]) {
  return accounts.find((account) => account.systemRole === TRANSACTION_FEES_ROLE) || null;
}
// Dr the Transaction Fees ledger, Cr the account the payment moved through.
export function transactionFeeLines(accounts: any[], fees: number, paidFromId: unknown) {
  if (!(fees > 0)) return [];
  const ledger = transactionFeesLedger(accounts);
  if (!ledger) throw new Error(`The "${TRANSACTION_FEES_NAME}" ledger is not configured`);
  if (ledger.isActive === false) throw new Error(`The "${ledger.accountName}" ledger is inactive: reactivate it in the Chart of Accounts`);
  if (Number(paidFromId) === Number(ledger.id)) throw new Error(`Transaction Fees cannot be paid from "${ledger.accountName}"`);
  return [
    { accountId: Number(ledger.id), debit: fees, credit: 0 },
    { accountId: Number(paidFromId), debit: 0, credit: fees },
  ];
}
export function prepareBankCash(body: Record<string, any>, accounts: any[], clients: any[], defaultDate?: string) {
  const details = paymentDetails(body, defaultDate);
  const amount = paymentMoney(body.amount, "Amount");
  if (amount <= 0) throw new Error("Amount must be greater than zero");
  const mode = ["Credit", "Debit", "Transfer"].find((value) => norm(value) === norm(body.mode || body.type || "Credit"));
  if (!mode) throw new Error("Type must be Credit, Debit, or Transfer");
  const resolve = (value: unknown, label: string, required = false, idOnly = false) => {
    if (!supplied(value) && !required) return null;
    if (!supplied(value)) throw new Error(`${label}: choose a valid active COA account`);
    const activeAccounts = accounts.filter((account) => account.isActive !== false);
 
    // Tier 1: Explicit Numeric ID Match (when idOnly is true)
    if (idOnly && validId(value)) {
      const idMatches = activeAccounts.filter((a) => Number(a.id) === Number(value));
      if (idMatches.length === 1) return Number(idMatches[0].id);
    }
 
    const normVal = norm(value);
 
    // Tier 2: Full Label Match ("accountCode - accountName" or "accountCode-accountName")
    const labelMatches = activeAccounts.filter((a) =>
      [
        `${a.accountCode} - ${a.accountName}`,
        `${a.accountCode}-${a.accountName}`,
      ].some((opt) => norm(opt) === normVal)
    );
    if (labelMatches.length === 1) return Number(labelMatches[0].id);
 
    // Tier 3: Account Code Match
    const codeMatches = activeAccounts.filter((a) => norm(a.accountCode) === normVal);
    if (codeMatches.length === 1) return Number(codeMatches[0].id);
 
    // Tier 4: Account Name Match
    const nameMatches = activeAccounts.filter((a) => norm(a.accountName) === normVal);
    if (nameMatches.length === 1) return Number(nameMatches[0].id);
 
    // Tier 5: Account ID Fallback
    if (validId(value)) {
      const idMatches = activeAccounts.filter((a) => Number(a.id) === Number(value));
      if (idMatches.length === 1) return Number(idMatches[0].id);
    }
 
    throw new Error(`${label}: choose a valid active COA account`);
  };
  const resolveField = (id: unknown, fallback: unknown, label: string, required = false) =>
    resolve(supplied(id) ? id : fallback, label, required, supplied(id));
  const bankCashAccountId = resolveField(body.bankCashAccountId, body.bankCashAccount || body.fromChartOfAccount || body.accountName, "Account Name", true)!;
  const transferToAccountId = mode !== "Transfer" ? null : supplied(body.transferToAccountId) || supplied(body.transferToAccount)
    ? resolveField(body.transferToAccountId, body.transferToAccount, "Transfer destination", true)
    : resolveField(body.counterAccountId, body.counterAccount, "Transfer destination", true);
  // The other side of a Credit/Debit entry comes from its group's linked
  // account at approval; an explicit Counter Account (imports, older clients)
  // is optional and overrides it.
  const counterAccountId = mode === "Transfer" ? null : resolveField(body.counterAccountId, body.counterAccount, "Counter Account", false);
  if (counterAccountId !== null && counterAccountId === bankCashAccountId) throw new Error("Counter Account must be different from Account Name");
  if (transferToAccountId === bankCashAccountId) throw new Error("Transfer accounts must be different");
 
  const hasClientId = supplied(body.clientId);
  if (hasClientId) {
    if (!validId(body.clientId)) throw new Error("Client Name: choose a valid existing client ID");
    const activeClients = clients.filter((client) => Boolean(client));
    if (!activeClients.some((c) => Number(c.id) === Number(body.clientId))) {
      throw new Error("Client Name: choose a valid existing client ID");
    }
  }
 
  const resolveContact = (value: unknown, label: string, required = false) => {
    if (!supplied(value) && !required) return null;
    if (!supplied(value)) throw new Error(`${label}: choose a valid existing client`);
 
    const normVal = norm(value);
    const activeClients = clients.filter((client) => Boolean(client));
 
    if (validId(value)) {
      const idMatches = activeClients.filter((c) => Number(c.id) === Number(value));
      if (idMatches.length === 1) return Number(idMatches[0].id);
    }
 
    const matches = activeClients.filter((client) => {
      const options = [
        client.name,
        client.contactCode ? `${client.name} - ${client.contactCode}` : client.name,
        client.contactCode ? `${client.contactCode} - ${client.name}` : client.name,
        client.contactCode,
        client.displayName,
      ].filter(Boolean);
      return options.some((opt) => norm(opt) === normVal);
    });
 
    if (matches.length === 1) return Number(matches[0].id);
    if (validId(value)) {
      const idMatches = activeClients.filter((c) => Number(c.id) === Number(value));
      if (idMatches.length === 1) return Number(idMatches[0].id);
    }
 
    throw new Error(`${label}: choose a valid, unambiguous existing client`);
  };
 
  const hasCreditName = supplied(body.creditContactId) || supplied(body.creditContactName) || supplied(body.creditName);
  const creditVal = (mode === "Credit" || mode === "Transfer")
    ? (hasCreditName ? (body.creditContactId || body.creditContactName || body.creditName) : (mode === "Credit" && hasClientId ? body.clientId : body.clientName || body.client))
    : (supplied(body.creditContactId) ? body.creditContactId : "");
 
  const hasDebitName = supplied(body.debitContactId) || supplied(body.debitContactName) || supplied(body.debitName);
  const debitVal = (mode === "Debit" || mode === "Transfer")
    ? (hasDebitName ? (body.debitContactId || body.debitContactName || body.debitName) : (mode === "Debit" && hasClientId ? body.clientId : body.clientName || body.client))
    : (supplied(body.debitContactId) ? body.debitContactId : "");
 
  // Credit/Debit Name are optional: an entry need not involve a customer or vendor.
  const creditContactId = resolveContact(creditVal, "Credit Name");
  const debitContactId = resolveContact(debitVal, "Debit Name");
  const clientId = creditContactId || debitContactId || (hasClientId ? Number(body.clientId) : null);
 
  if (mode === "Credit" && details.bankCharges > amount) throw new Error("Bank Charges cannot exceed the receipt amount");
  // "Bank Charges Account" names the account the charges are paid from (the
  // screens prefill the bank/cash account; imports may leave it empty).
  const charge = bankChargeAccounts(accounts, body.bankChargesPaidFromAccountId || body.bankChargesAccount || body["Bank Charges Account"], bankCashAccountId, details.bankCharges);
  return { ...details, bankChargesAccountId: charge.expense ? Number(charge.expense.id) : null, bankChargesPaidFromAccountId: charge.paidFrom ? Number(charge.paidFrom.id) : null, amount, mode, bankCashAccountId, transferToAccountId, counterAccountId, clientId, creditContactId, debitContactId };
}
export function addBankChargeLines(lines: any[], entry: any, accounts: any[]) {
  const charges = paymentMoney(String(entry.bankCharges ?? 0), "Bank Charges", true);
  if (!charges) return lines;
  if (entry.transactionTypeName === "Opening Balance") throw new Error("Bank Charges cannot be applied to an opening balance");
  const chargeAccount = chosenAccount(accounts, entry.bankChargesAccountId, "Bank Charges Account", charges);
  const paidFromId = Number(entry.bankChargesPaidFromAccountId || entry.bankCashAccountId);
  const result = lines.map((line) => ({ ...line }));
  if (paidFromId !== Number(entry.bankCashAccountId)) {
    result.push({ accountId: paidFromId, credit: charges });
  } else if (norm(entry.mode) === "credit") {
    if (charges > Number(entry.amount)) throw new Error("Bank Charges cannot exceed the receipt amount");
    const bankLine = result.find((line) => Number(line.accountId) === Number(entry.bankCashAccountId) && line.debit > 0);
    if (!bankLine) throw new Error("Receipt bank entry is missing");
    bankLine.debit = Math.round((bankLine.debit - charges) * 100) / 100;
  } else {
    // Outgoing charges are paid from the source account, in addition to the principal.
    result.push({ accountId: entry.bankCashAccountId, credit: charges });
  }
  result.push({ accountId: chargeAccount!.id, debit: charges });
  // Transaction fees are informational until a posting rule is established.
  // The shared poster updates each account from its starting balance, so combine
  // repeated accounts before posting the principal and its charge together.
  const combined = new Map<number, { accountId: number; debit: number; credit: number }>();
  for (const line of result) {
    const id = Number(line.accountId);
    const total = combined.get(id) || { accountId: id, debit: 0, credit: 0 };
    total.debit = Math.round((total.debit + Number(line.debit || 0)) * 100) / 100;
    total.credit = Math.round((total.credit + Number(line.credit || 0)) * 100) / 100;
    combined.set(id, total);
  }
  return [...combined.values()].filter((line) => line.debit > 0 || line.credit > 0);
}
// The separate journal for a Bank & Cash entry's bank charges and transaction
// fees (both paid from the entry's accounts, never the counter side).
export function buildBankChargeJournalLines(entry: any, accounts: any[]) {
  const fees = paymentMoney(String(entry.transactionFees ?? 0), "Transaction Fees", true);
  if (fees && entry.transactionTypeName === "Opening Balance") throw new Error("Transaction Fees cannot be applied to an opening balance");
  const feeLines = transactionFeeLines(accounts, fees, entry.bankCashAccountId);
  return [...chargeJournalLines(entry, accounts), ...feeLines];
}
function chargeJournalLines(entry: any, accounts: any[]) {
  const charges = paymentMoney(String(entry.bankCharges ?? 0), "Bank Charges", true);
  if (!charges) return [];
  if (entry.transactionTypeName === "Opening Balance") throw new Error("Bank Charges cannot be applied to an opening balance");
  // Older entries hold only the expense account and paid from the bank/cash account.
  const chargeAccount = chosenAccount(accounts, entry.bankChargesAccountId, "Bank Charges Account", charges)!;
  const paidFrom = entry.bankChargesPaidFromAccountId
    ? chosenAccount(accounts, entry.bankChargesPaidFromAccountId, "Bank Charges Account", charges)!
    : { id: Number(entry.bankCashAccountId) };
  if (Number(paidFrom.id) === Number(chargeAccount.id)) throw new Error("Bank Charges Account: choose the account the charges were paid from");
  return [
    { accountId: chargeAccount.id, debit: charges, credit: 0 },
    { accountId: Number(paidFrom.id), debit: 0, credit: charges },
  ];
}
export function bankCashExportRow(row: any) {
  return {
    "Type *": row.mode,
    "Account Name": row.accountDisplay || "",
    "Counter Account": row.counterAccountDisplay || "",
    "Amount *": Number(row.amount),
    "Payment Date *": row.transactionDate,
    "Reference": row.reference || "",
    "Notes": row.remarks || "",
    "Credit Name": row.creditContactDisplay || row.creditContactName || (row.mode === "Credit" ? row.clientDisplay || row.clientName : "") || "",
    "Debit Name": row.debitContactDisplay || row.debitContactName || (row.mode === "Debit" ? row.clientDisplay || row.clientName : "") || "",
    "Payment Method": row.paymentMethod || "",
    "Period": row.period || "",
    "Bank Charges": Number(row.bankCharges || 0),
    "Bank Charges Account": row.bankChargesAccountDisplay || "",
    "Transaction Fees": Number(row.transactionFees || 0),
    "Group": row.groupName || "",
  };
}