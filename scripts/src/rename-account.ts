/**
 * Renames a Chart of Accounts account without touching its transactions, and
 * marks accounts as Bank / Cash accounts.
 *
 * Every posting (journal line) and Bank & Cash entry references an account by
 * its id, so a rename keeps all of them; the copy of the name stored on each
 * journal line is refreshed so reports and exports show the new name. The
 * account id, code, type, opening balance and balances do not change.
 *
 * List accounts (find the code or id):
 *   pnpm --filter @workspace/scripts run production:account:rename -- list [--search=cash]
 *
 * Rename (dry run, then apply):
 *   pnpm --filter @workspace/scripts run production:account:rename -- rename --account=1030 --to="Cash Annur"
 *   pnpm --filter @workspace/scripts run production:account:rename -- rename --account=1030 --to="Cash Annur" --apply
 *   --account takes the account code, its id (id:12) or its exact current name.
 *
 * Mark bank/cash accounts (listed first in Bank & Cash "Account Name"):
 *   ... -- bank-cash --accounts="KVB,Canara 9,Canara,Cash Annur,Cash Ooty" [--off] [--apply]
 *
 * Undo a run:
 *   ... -- rollback --run=<run id> [--apply]
 *
 * All commands take --org=<id> (default 1). Names that differ only in letter
 * case, spaces or punctuation count as the same name and are refused.
 */
import { chartOfAccountsTable, db, eq, journalLinesTable } from "@workspace/db";
import { accountNameKey, validateAccountRename } from "../../artifacts/api-server/src/lib/accountNames";
import { BACKUP_COLLECTION, RUNS_COLLECTION, backupDocuments, finishRun, newRunId, rawDb, restoreRun, startRun } from "./lib/migrationBackup";

const SCRIPT = "rename-account";
const args = process.argv.slice(2);
const command = args.find((arg) => !arg.startsWith("--")) || "";
const option = (name: string) => {
  const found = args.find((arg) => arg.startsWith(`--${name}=`));
  return found ? found.slice(name.length + 3).replace(/^"(.*)"$/, "$1") : "";
};
const apply = args.includes("--apply");
const org = Number(option("org") || 1);
if (!Number.isInteger(org) || org < 1) throw new Error("--org must be a positive whole number");

async function accounts() {
  return (await db.select().from(chartOfAccountsTable).where(eq(chartOfAccountsTable.organizationId, org))) as any[];
}

// Finds one account by code, "id:<n>", or exact name (case/space/punctuation-insensitive).
function findAccount(rows: any[], wanted: string) {
  const text = wanted.trim();
  if (!text) throw new Error("Pass --account=<code | id:<n> | name>");
  const idMatch = text.match(/^id:(\d+)$/i);
  if (idMatch) {
    const row = rows.find((account) => Number(account.id) === Number(idMatch[1]));
    if (!row) throw new Error(`No account with id ${idMatch[1]} in org ${org}`);
    return row;
  }
  const byCode = rows.filter((account) => String(account.accountCode).trim().toLowerCase() === text.toLowerCase());
  if (byCode.length === 1) return byCode[0];
  const byName = rows.filter((account) => accountNameKey(account.accountName) === accountNameKey(text));
  if (byName.length === 1) return byName[0];
  if (byCode.length + byName.length > 1) throw new Error(`"${text}" matches more than one account; use id:<n> (see the list command)`);
  throw new Error(`No account matches "${text}" in org ${org} (see the list command)`);
}

async function list() {
  const search = accountNameKey(option("search"));
  const lines = (await db.select().from(journalLinesTable).where(eq(journalLinesTable.organizationId, org))) as any[];
  const counts = new Map<number, number>();
  for (const line of lines) counts.set(Number(line.accountId), (counts.get(Number(line.accountId)) || 0) + 1);
  const rows = (await accounts())
    .filter((account) => !search || accountNameKey(`${account.accountCode} ${account.accountName}`).includes(search))
    .sort((a, b) => String(a.accountCode).localeCompare(String(b.accountCode)));
  console.log(`org ${org} · ${rows.length} account(s)\n`);
  console.log("id".padEnd(6) + "code".padEnd(10) + "type".padEnd(11) + "bank/cash".padEnd(11) + "lines".padEnd(8) + "name");
  for (const account of rows)
    console.log(
      String(account.id).padEnd(6) + String(account.accountCode).padEnd(10) + String(account.accountType).padEnd(11) +
      (account.isBankCash ? "yes" : "").padEnd(11) + String(counts.get(Number(account.id)) || 0).padEnd(8) +
      account.accountName + (account.isActive === false ? "  (inactive)" : ""),
    );
}

async function rename() {
  const rows = await accounts();
  const account = findAccount(rows, option("account"));
  const newName = validateAccountRename(account, option("to"), rows);
  if (newName === account.accountName) {
    console.log(`Account ${account.accountCode} is already named "${newName}". Nothing to do.`);
    return;
  }
  const lines = ((await db.select().from(journalLinesTable).where(eq(journalLinesTable.accountId, Number(account.id)))) as any[])
    .filter((line) => Number(line.organizationId ?? org) === org);
  const oldTally = String(account.tallyLedgerName || "");
  const tallyFollows = !oldTally || accountNameKey(oldTally) === accountNameKey(account.accountName);
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to rename)"} · org ${org}`);
  console.log(`  account id ${account.id}, code ${account.accountCode} (${account.accountType}) — id, code, type and balances stay the same`);
  console.log(`  name:              "${account.accountName}" → "${newName}"`);
  console.log(`  Tally ledger name: "${oldTally}" → "${tallyFollows ? newName : oldTally}"${tallyFollows ? "" : " (set separately; kept)"}`);
  console.log(`  journal lines whose stored name is refreshed: ${lines.length}`);
  console.log("  Bank & Cash entries, invoices and payments reference the account by id and need no change.");
  if (!apply) return;

  const runId = newRunId("rename-account");
  await startRun(runId, SCRIPT, { org, accountId: account.id, from: account.accountName, to: newName });
  try {
    await backupDocuments(runId, "chart_of_accounts", { organizationId: org, id: Number(account.id) }, "renamed account");
    await backupDocuments(runId, "journal_lines", { accountId: Number(account.id) }, "name copy refreshed");
    await db.transaction(async (tx: any) => {
      await tx.update(chartOfAccountsTable).set({
        accountName: newName,
        normalizedAccountName: newName.toLowerCase(),
        ...(tallyFollows ? { tallyLedgerName: newName } : {}),
      } as any).where(eq(chartOfAccountsTable.id, Number(account.id)));
      await tx.update(journalLinesTable).set({ accountName: newName } as any).where(eq(journalLinesTable.accountId, Number(account.id)));
    });
    const after = (await accounts()).find((row) => Number(row.id) === Number(account.id));
    if (after?.accountName !== newName) throw new Error("Verification failed: the account name did not change");
    await finishRun(runId, "completed", { lines: lines.length });
    console.log(`\nRenamed. Run id: ${runId}. Undo with: rollback --run=${runId} --apply`);
  } catch (error: any) {
    const restored = await restoreRun(runId, []);
    await finishRun(runId, "rolled_back", { reason: error.message, ...restored });
    console.error(`${error.message}. Restored ${restored.restored} document(s) from the backup.`);
    process.exit(1);
  }
}

async function bankCash() {
  const wanted = option("accounts").split(",").map((value) => value.trim()).filter(Boolean);
  if (!wanted.length) throw new Error('Pass --accounts="code or name, code or name, ..."');
  const on = !args.includes("--off");
  const rows = await accounts();
  const chosen = wanted.map((value) => findAccount(rows, value));
  const changes = chosen.filter((account) => Boolean(account.isBankCash) !== on);
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to save)"} · org ${org} · mark as ${on ? "Bank / Cash" : "not Bank / Cash"}`);
  for (const account of chosen)
    console.log(`  ${account.accountCode} ${account.accountName}${Boolean(account.isBankCash) === on ? "  (already)" : ""}`);
  if (!apply || !changes.length) return;
  const runId = newRunId("bank-cash-flag");
  await startRun(runId, SCRIPT, { org, flag: on, accountIds: changes.map((account) => account.id) });
  await backupDocuments(runId, "chart_of_accounts", { organizationId: org, id: { $in: changes.map((account) => Number(account.id)) } }, "bank/cash flag");
  for (const account of changes)
    await db.update(chartOfAccountsTable).set({ isBankCash: on } as any).where(eq(chartOfAccountsTable.id, Number(account.id)));
  await finishRun(runId, "completed", { changed: changes.length });
  console.log(`\nUpdated ${changes.length} account(s). Run id: ${runId}`);
}

async function rollback() {
  const runId = option("run");
  if (!runId) throw new Error("Pass the run id: --run=<run id>");
  const database = rawDb();
  const run = await database.collection(RUNS_COLLECTION).findOne({ runId });
  if (!run || run.script !== SCRIPT) throw new Error(`Run ${runId} of ${SCRIPT} not found in ${RUNS_COLLECTION}`);
  const backups = await database.collection(BACKUP_COLLECTION).countDocuments({ runId });
  console.log(`${apply ? "APPLYING" : "DRY RUN (add --apply to restore)"} · run ${runId} (${run.status}) · ${backups} document(s) to restore`);
  if (run.to) console.log(`  puts the name back: "${run.to}" → "${run.from}"`);
  if (!apply) return;
  if (run.from) {
    const clash = (await accounts()).find((account) => Number(account.id) !== Number(run.accountId) && accountNameKey(account.accountName) === accountNameKey(run.from));
    if (clash) throw new Error(`Cannot restore: another account is now named "${clash.accountName}" (${clash.accountCode})`);
  }
  const result = await restoreRun(runId, []);
  // Lines posted after the rename carry the new name: bring them in line too.
  if (run.from && run.accountId)
    await db.update(journalLinesTable).set({ accountName: String(run.from) } as any).where(eq(journalLinesTable.accountId, Number(run.accountId)));
  await finishRun(runId, "rolled_back", { reason: "manual rollback", rolledBackAt: new Date(), ...result });
  console.log(`Restored ${result.restored} document(s).`);
}

try {
  if (command === "list") await list();
  else if (command === "rename") await rename();
  else if (command === "bank-cash") await bankCash();
  else if (command === "rollback") await rollback();
  else {
    console.log('Usage: rename-account list [--search=] | rename --account=<code|id:n|name> --to="<new name>" [--apply] | bank-cash --accounts="a,b" [--off] [--apply] | rollback --run=<id> [--apply]   (all take --org=<id>)');
    process.exit(1);
  }
} catch (error: any) {
  console.error(error.message || error);
  process.exit(1);
}
process.exit(0);
