# Re-mapping transactions to other accounts

Use this guide to move posted journal lines from one Chart of Accounts (COA) account to another. Typical uses: undoing a "Misc Expense" catch-all, splitting an account, or fixing a wrong counter account.

The amounts, dates and journals never change. Only the account of each chosen line changes.

Run these from the `scripts` folder. Swap the prefix for your environment:
- `remap` / `balances:recalc` use `.env`;
- `staging:remap` / `staging:balances:recalc` use `.env.staging`;
- `production:remap` / `production:balances:recalc` use `.env.production`.

All commands take `--org=<id>`; the default is 1.

## 1. Export the transactions

```
pnpm run production:remap -- export --out=remap.csv
pnpm run production:remap -- export --out=remap.csv --from=2026-04-01 --to=2027-03-31 --accounts=5200
```

The CSV has one row per journal line. Its columns are:
- Line Id, Journal Entry Id, Date, Reference;
- Voucher Type, Source Type, Description;
- Account Code, Account Name, Debit, Credit;
- Party, Status, **New Account** (empty).

## 2. Fill "New Account"

Edit the CSV as follows:
- Enter the target account's **code** (for example `5300`) or its exact name, and only on the lines to move.
- Leave every other row empty.
- Do not edit the other columns. The script checks them against the database and refuses rows that changed since the export.

## 3. Dry run, then apply

```
pnpm run production:remap -- apply --in=remap.csv            # dry run
pnpm run production:remap -- apply --in=remap.csv --apply    # move
```

The dry run prints every move and each account's movement before and after. It also writes `remap-plan-<time>.json`. Nothing is changed.

`--apply` does the following, in order:
1. Creates a run id and records it in `migration_runs`.
2. Copies every journal line, Bank & Cash entry and COA account it will touch into `migration_backups` under that run id.
3. Moves the lines. When a Bank & Cash entry's line moves, the entry's bank/cash, counter or transfer account moves with it.
4. Recalculates the stored account balances.
5. Verifies the result:
   - the trial-balance debit and credit totals are unchanged;
   - each journal's totals are unchanged;
   - each line's amount is unchanged;
   - each moved line is on its new account;
   - each account moved by exactly the planned amount.

If verification fails or anything errors, the backup is restored automatically and the run is marked `rolled_back`.

### What is refused

The script refuses a file when any of these is true:
- A line moves into or out of **1100 Accounts Receivable** or **2100 Accounts Payable**. Their balances come from the AR/AP documents, so moving journal lines would not change them.
- The target account is inactive, or no account has that code or name.
- One line of a **deleted (reversed) document** moves but its mirror line in the reversal does not, or the mirror goes to another account. Re-map both lines to the same account.
- The row no longer matches the database (account, amounts or journal). Export again.

### What is warned about but allowed

- Moving between account types, for example Expense to Asset.
- Lines posted automatically by a document, such as a Sales Invoice or Vendor Payment. The journal moves, but the document itself still names the old account.

## 4. Undo a run

```
pnpm run production:remap -- rollback --run=<run id>            # dry run
pnpm run production:remap -- rollback --run=<run id> --apply
```

The rollback puts every backed-up line, Bank & Cash entry and account back exactly as it was, then recalculates the balances.

Roll back before making later edits to the same lines. Otherwise the restore overwrites those edits.

## Recalculating balances

The API recalculates each account's stored balance whenever it loads the COA. Use this script after editing journal lines directly in the Mongo shell:

```
pnpm run production:balances:recalc                    # list differences
pnpm run production:balances:recalc -- --apply         # back up, then write
pnpm run production:balances:recalc -- --rollback --run=<run id>
```

The balance is the opening balance plus debits minus credits of the account's journal lines.

The script lists these accounts but does not change them, because the API derives their balances from documents:
- 1100 and 2100;
- 4100 and 5100;
- the Input/Output CGST/SGST/IGST accounts.

## Mongo shell reference

Connect with `mongosh "<MONGODB_URI>"`. Organization 1 is shown; change `organizationId` as needed.

```js
// An account and its lines
const acc = db.chart_of_accounts.findOne({ organizationId: 1, accountCode: "5200" });
db.journal_lines.find({ organizationId: 1, accountId: acc.id }).sort({ journalEntryId: 1 });

// Balance from lines (debit positive) vs the stored balance
db.journal_lines.aggregate([
  { $match: { organizationId: 1, accountId: acc.id } },
  { $group: { _id: "$accountId", debit: { $sum: { $toDouble: "$debit" } }, credit: { $sum: { $toDouble: "$credit" } } } },
]);
acc.openingBalance; acc.currentBalance;

// Trial-balance totals (must be equal)
db.journal_lines.aggregate([
  { $match: { organizationId: 1 } },
  { $group: { _id: null, debit: { $sum: { $toDouble: "$debit" } }, credit: { $sum: { $toDouble: "$credit" } } } },
]);

// Journals that do not balance (should return nothing)
db.journal_lines.aggregate([
  { $match: { organizationId: 1 } },
  { $group: { _id: "$journalEntryId", debit: { $sum: { $toDouble: "$debit" } }, credit: { $sum: { $toDouble: "$credit" } } } },
  { $match: { $expr: { $gt: [{ $abs: { $subtract: ["$debit", "$credit"] } }, 0.009] } } },
]);

// Runs and their backups
db.migration_runs.find().sort({ startedAt: -1 }).limit(10);
db.migration_backups.find({ runId: "<run id>" }, { collection: 1, docId: 1, note: 1 });

// Manual restore of one run (what the rollback commands do)
db.migration_backups.find({ runId: "<run id>" }).forEach((b) =>
  db.getCollection(b.collection).replaceOne({ _id: b.docId }, b.doc, { upsert: true }));
```

After any manual edit, run `balances:recalc` (dry run first) or reload the COA in the app.

Edits made in the shell or by these scripts are **not** written to the in-app audit log. The backups, `migration_runs` and the JSON plan files are the record.
