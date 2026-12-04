import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

// The account a TDS amount or bank charge is posted to. There is no default:
// the user picks it whenever the amount is above zero.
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

// Validation message for a charge amount without an account, or "".
export const chargeAccountError = (label: string, amount: number, accountId: string) =>
  amount > 0 && !accountId ? `${label}: choose the account for this amount.` : "";
