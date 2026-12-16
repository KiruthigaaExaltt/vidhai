import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// The account a TDS amount is posted to. There is no default: the user picks
// it whenever the amount is above zero.
export function ChargeAccountSelect({
  label,
  coa,
  value,
  onChange,
  amount,
  exclude = [],
}: {
  label: string;
  coa: any[];
  value: string;
  onChange: (value: string) => void;
  amount: number;
  exclude?: (string | number)[];
}) {
  const skip = new Set(exclude.filter(Boolean).map(String));
  const accounts = coa
    .filter((account) => account.isActive !== false && !skip.has(String(account.id)))
    .sort((a, b) => String(a.accountCode).localeCompare(String(b.accountCode)));
  const required = amount > 0;
  return (
    <div className="space-y-1.5 text-sm">
      <Label>
        {label}
        {required ? " *" : ""}
      </Label>
      <Select value={value || undefined} onValueChange={onChange} disabled={!required}>
        <SelectTrigger className={`h-10 w-full bg-white shadow-sm ${required && !value ? "border-amber-400" : ""}`}>
          <SelectValue placeholder={required ? "Choose account" : "Enter an amount first"} />
        </SelectTrigger>
        <SelectContent>
          {accounts.map((account) => (
            <SelectItem key={account.id} value={String(account.id)}>
              {account.accountCode} - {account.accountName}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

// The system "Bank Charges" expense ledger every bank charge is debited to:
// the account tagged with its role, else the built-in 5150 account (as the
// server picks it). It cannot be the account the charges are paid from.
export const bankChargesLedgerId = (coa: any[]) =>
  String((coa.find((account) => account.systemRole === "bank_charges") || coa.find((account) => String(account.accountCode) === "5150"))?.id || "");

// The account the bank charges are paid from: the user's choice, else the
// account already chosen for the payment itself (prefilled, changeable).
export const chargesPaidFrom = (chosen: string, paymentAccountId: string | number | undefined | null) =>
  String(chosen || paymentAccountId || "");

// "Bank Charges Account": the account the charges are paid from. Every active
// account is listed, including the one chosen for the payment, which is shown
// until the user picks another. The charges themselves post to the Bank
// Charges ledger as their own lines, so the party's balance is untouched.
export function BankChargesAccountSelect({
  coa,
  value,
  paymentAccountId,
  onChange,
  amount,
  label = "Bank Charges Account",
}: {
  coa: any[];
  value: string;
  paymentAccountId?: string | number | null;
  onChange: (value: string) => void;
  amount: number;
  label?: string;
}) {
  const ledgerId = bankChargesLedgerId(coa);
  const effective = chargesPaidFrom(value, paymentAccountId);
  return (
    <div className="space-y-1.5 text-sm">
      <ChargeAccountSelect label={label} coa={coa} amount={amount} value={effective === ledgerId ? "" : effective} exclude={[ledgerId]} onChange={onChange} />
      {amount > 0 && <p className="text-xs text-muted-foreground">Paid from this account; posted to the Bank Charges ledger.</p>}
    </div>
  );
}

// Validation message for a charge amount without an account, or "".
export const chargeAccountError = (label: string, amount: number, accountId: string) =>
  amount > 0 && !accountId ? `${label}: choose the account for this amount.` : "";
