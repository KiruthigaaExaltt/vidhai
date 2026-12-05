import { useCallback, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, FileSpreadsheet, FileText, Filter, Loader2, Pencil, Plus, Power, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { exportReportExcel, exportReportPdf, type ReportDocument, type ReportRow } from "@/lib/reportExport";

type Request = (path: string, options?: RequestInit) => Promise<any>;
type StatementHead = { name: string; parent: string | null; nature: string; statement: string };
type MasterGroup = { id: number; name: string; statementHead: string; description: string; isActive: boolean; usageCount: number };
type GroupSummary = {
  key: string; id: number | null; name: string; statementHead: string; isActive: boolean;
  count: number; pendingCount: number; inflow: number; outflow: number; transfer: number; net: number;
};
type GroupLine = {
  id: number; transactionDate: string; reference: string; mode: string; accountName: string; counterAccountDisplay: string;
  partyName: string; paymentMethod: string; notes: string; approvalStatus: string;
  inflow: number; outflow: number; transfer: number; runningNet: number | null;
};

const inr = (value: unknown) =>
  new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR", maximumFractionDigits: 2 }).format(Number(value || 0));
const localDay = (date = new Date()) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
const monthStart = () => {
  const d = new Date();
  return localDay(new Date(d.getFullYear(), d.getMonth(), 1));
};
const amountCell = (value: number) => (value ? inr(value) : "—");

const lineColumns = [
  { key: "transactionDate", label: "Date", width: 0.8 },
  { key: "reference", label: "Reference", width: 1 },
  { key: "mode", label: "Type", width: 0.6 },
  { key: "accountName", label: "Bank / Cash Account", width: 1.3 },
  { key: "counterAccountDisplay", label: "Counter Account", width: 1.4 },
  { key: "partyName", label: "Party", width: 1.2 },
  { key: "paymentMethod", label: "Method", width: 0.8 },
  { key: "notes", label: "Notes", width: 1.6 },
  { key: "inflow", label: "Receipt (In)", money: true },
  { key: "outflow", label: "Payment (Out)", money: true },
  { key: "transfer", label: "Transfer", money: true },
  { key: "runningNet", label: "Running Net", money: true },
  { key: "approvalStatus", label: "Status", width: 0.8 },
];

// Group statement as a report: a summary sheet, then one section per group
// with its transactions for the period.
function groupReport(groupsToExport: GroupSummary[], linesByKey: Record<string, GroupLine[]>, dateFrom: string, dateTo: string): ReportDocument {
  const summaryRows: ReportRow[] = groupsToExport.map((group) => ({
    name: group.name, statementHead: group.statementHead, count: group.count, pendingCount: group.pendingCount,
    inflow: group.inflow, outflow: group.outflow, transfer: group.transfer, net: group.net,
  }));
  const sum = (key: "inflow" | "outflow" | "transfer" | "net") => groupsToExport.reduce((total, group) => total + Number(group[key] || 0), 0);
  summaryRows.push({ _style: "total", name: "Total", inflow: sum("inflow"), outflow: sum("outflow"), transfer: sum("transfer"), net: sum("net") });
  return {
    title: groupsToExport.length === 1 ? `Group Statement - ${groupsToExport[0].name}` : "Group Statement",
    subtitle: `Period: ${dateFrom || "start"} to ${dateTo || "today"} · approved entries totalled; pending entries listed`,
    landscape: true,
    sections: [
      {
        name: "Summary",
        columns: [
          { key: "name", label: "Group", width: 1.8 },
          { key: "statementHead", label: "Statement Head", width: 1.4 },
          { key: "count", label: "Posted", width: 0.6 },
          { key: "pendingCount", label: "Pending", width: 0.6 },
          { key: "inflow", label: "Receipts (In)", money: true },
          { key: "outflow", label: "Payments (Out)", money: true },
          { key: "transfer", label: "Transfers", money: true },
          { key: "net", label: "Net", money: true },
        ],
        rows: summaryRows,
      },
      ...groupsToExport.map((group) => {
        const rows: ReportRow[] = (linesByKey[group.key] || []).map((line) => ({ ...line, runningNet: line.runningNet ?? "" }));
        rows.push({ _style: "total", transactionDate: "Total", inflow: group.inflow, outflow: group.outflow, transfer: group.transfer, runningNet: group.net });
        return { name: group.name, title: `${group.name}${group.statementHead ? ` (${group.statementHead})` : ""}`, columns: lineColumns, rows };
      }),
    ],
  };
}

function GroupStatement({ request, groups }: { request: Request; groups: MasterGroup[] }) {
  const [dateFrom, setDateFrom] = useState(monthStart());
  const [dateTo, setDateTo] = useState(localDay());
  const [selected, setSelected] = useState<string[]>([]);
  const [summary, setSummary] = useState<GroupSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  // Transactions load only when a group is expanded, once per date range.
  const [lines, setLines] = useState<Record<string, GroupLine[] | "loading" | { error: string }>>({});
  const range = `dateFrom=${dateFrom}&dateTo=${dateTo}`;

  const loadSummary = useCallback(async () => {
    if (dateFrom && dateTo && dateFrom > dateTo) {
      toast.error("From date must be on or before To date");
      return;
    }
    setLoading(true);
    setOpen({});
    setLines({});
    try {
      const groupIds = selected.length ? `&groupIds=${encodeURIComponent(selected.join(","))}` : "";
      setSummary(await request(`/groups/summary?${range}${groupIds}`));
    } catch (error: any) {
      toast.error(error.message || "Unable to load groups");
    } finally {
      setLoading(false);
    }
  }, [request, range, selected, dateFrom, dateTo]);
  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  const toggle = async (key: string) => {
    const next = !open[key];
    setOpen((o) => ({ ...o, [key]: next }));
    if (!next || Array.isArray(lines[key]) || lines[key] === "loading") return;
    setLines((l) => ({ ...l, [key]: "loading" }));
    try {
      const rows = await request(`/groups/${key}/transactions?${range}`);
      setLines((l) => ({ ...l, [key]: rows }));
    } catch (error: any) {
      setLines((l) => ({ ...l, [key]: { error: error.message || "Unable to load transactions" } }));
    }
  };

  const filterOptions = useMemo(
    () => [...groups.map((g) => ({ key: String(g.id), name: g.name + (g.isActive ? "" : " (inactive)") })), { key: "ungrouped", name: "Ungrouped" }],
    [groups],
  );
  const [exporting, setExporting] = useState("");
  const exportGroups = async (kind: "excel" | "pdf", only?: GroupSummary) => {
    const chosen = only ? [only] : summary;
    if (!chosen.length) return;
    setExporting(`${kind}-${only?.key || "all"}`);
    try {
      const linesByKey: Record<string, GroupLine[]> = {};
      for (const group of chosen) {
        const cached = lines[group.key];
        linesByKey[group.key] = Array.isArray(cached) ? cached : await request(`/groups/${group.key}/transactions?${range}`);
      }
      const doc = groupReport(chosen, linesByKey, dateFrom, dateTo);
      const file = `${doc.title}_${dateFrom}_${dateTo}`;
      if (kind === "excel") await exportReportExcel(doc, file);
      else await exportReportPdf(doc, file);
    } catch (error: any) {
      toast.error(error.message || "Unable to export");
    } finally {
      setExporting("");
    }
  };
  const exportButtons = (only?: GroupSummary) => (
    <span className="flex gap-1.5">
      {(["excel", "pdf"] as const).map((kind) => (
        <Button key={kind} type="button" size="sm" variant="outline" className="h-8 text-xs" disabled={Boolean(exporting) || loading}
          onClick={(event) => { event.stopPropagation(); void exportGroups(kind, only); }}>
          {exporting === `${kind}-${only?.key || "all"}` ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : kind === "excel" ? <FileSpreadsheet className="mr-1 h-3.5 w-3.5" /> : <FileText className="mr-1 h-3.5 w-3.5" />}
          {kind === "excel" ? "Excel" : "PDF"}
        </Button>
      ))}
    </span>
  );
  const totals = summary.reduce(
    (t, g) => ({ inflow: t.inflow + g.inflow, outflow: t.outflow + g.outflow }),
    { inflow: 0, outflow: 0 },
  );

  return (
    <div className="space-y-3">
      <Card className="rounded-md border bg-white shadow-sm">
        <CardContent className="flex flex-wrap items-end gap-3 p-4">
          <div className="space-y-1.5">
            <Label className="text-xs font-semibold text-slate-700">From</Label>
            <Input type="date" className="h-10 w-40" value={dateFrom} max={dateTo || undefined} onChange={(e) => setDateFrom(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label className="text-xs font-semibold text-slate-700">To</Label>
            <Input type="date" className="h-10 w-40" value={dateTo} min={dateFrom || undefined} onChange={(e) => setDateTo(e.target.value)} />
          </div>
          <Popover>
            <PopoverTrigger asChild>
              <Button variant="outline" className="h-10">
                <Filter className="mr-2 h-4 w-4" />
                Groups{selected.length ? ` (${selected.length})` : ": All"}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-72 p-0">
              <div className="flex items-center justify-between border-b px-3 py-2 text-xs">
                <span className="font-semibold">Filter groups</span>
                <button type="button" className="text-primary hover:underline" onClick={() => setSelected([])}>Show all</button>
              </div>
              <div className="max-h-72 space-y-1 overflow-y-auto p-2">
                {filterOptions.map((option) => (
                  <label key={option.key} className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted">
                    <Checkbox
                      checked={selected.includes(option.key)}
                      onCheckedChange={(checked) =>
                        setSelected((s) => (checked ? [...s, option.key] : s.filter((k) => k !== option.key)))
                      }
                    />
                    <span className="truncate">{option.name}</span>
                  </label>
                ))}
              </div>
            </PopoverContent>
          </Popover>
          <Button variant="ghost" className="h-10" onClick={() => void loadSummary()} disabled={loading}>
            <RefreshCw className={`mr-2 h-4 w-4 ${loading ? "animate-spin" : ""}`} />Refresh
          </Button>
          {summary.length > 0 && exportButtons()}
          <div className="ml-auto text-right text-xs text-muted-foreground">
            <div>Receipts <span className="font-semibold text-emerald-700">{inr(totals.inflow)}</span></div>
            <div>Payments <span className="font-semibold text-rose-700">{inr(totals.outflow)}</span></div>
          </div>
        </CardContent>
      </Card>
      <p className="px-1 text-xs text-muted-foreground">
        Totals count approved (posted) Bank &amp; Cash entries; pending entries are listed with their status but not totalled.
      </p>
      {loading ? (
        <div className="flex justify-center py-12"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
      ) : !summary.length ? (
        <div className="rounded-md border bg-white p-8 text-center text-sm text-muted-foreground">No groups yet. Add groups in Group Master.</div>
      ) : (
        <div className="space-y-2">
          {summary.map((group) => {
            const isOpen = Boolean(open[group.key]);
            const state = lines[group.key];
            return (
              <div key={group.key} className="overflow-hidden rounded-md border bg-white shadow-sm">
                <button
                  type="button"
                  onClick={() => void toggle(group.key)}
                  className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-left hover:bg-muted/30"
                >
                  {isOpen ? <ChevronDown className="h-4 w-4 shrink-0" /> : <ChevronRight className="h-4 w-4 shrink-0" />}
                  <span className={`font-semibold ${group.key === "ungrouped" ? "italic text-muted-foreground" : ""}`}>{group.name}</span>
                  {group.statementHead && <Badge variant="outline" className="text-[10px]">{group.statementHead}</Badge>}
                  {!group.isActive && <Badge variant="secondary" className="text-[10px]">Inactive</Badge>}
                  <span className="ml-auto flex flex-wrap gap-x-4 text-xs">
                    <span className="text-muted-foreground">{group.count} posted{group.pendingCount ? ` · ${group.pendingCount} pending` : ""}</span>
                    <span>In <b className="text-emerald-700">{inr(group.inflow)}</b></span>
                    <span>Out <b className="text-rose-700">{inr(group.outflow)}</b></span>
                    <span>Net <b>{inr(group.net)}</b></span>
                  </span>
                </button>
                {isOpen && (
                  <div className="border-t bg-muted/10 p-3">
                    <div className="mb-2 flex justify-end">{exportButtons(group)}</div>
                    {state === "loading" || state === undefined ? (
                      <div className="flex justify-center py-6"><Loader2 className="h-4 w-4 animate-spin text-muted-foreground" /></div>
                    ) : "error" in (state as any) ? (
                      <p className="text-sm text-rose-600">{(state as any).error}</p>
                    ) : !(state as GroupLine[]).length ? (
                      <p className="py-4 text-center text-xs text-muted-foreground">No transactions in this period.</p>
                    ) : (
                      <div className="max-h-[28rem] overflow-auto rounded-md border bg-background">
                        <table className="w-full text-xs">
                          <thead className="sticky top-0 bg-slate-100 text-left font-semibold text-muted-foreground">
                            <tr>
                              {["Date", "Reference", "Type", "Bank / Cash Account", "Counter Account", "Party", "Method", "Notes"].map((h) => (
                                <th key={h} className="whitespace-nowrap px-3 py-2">{h}</th>
                              ))}
                              {["Receipt (In)", "Payment (Out)", "Transfer", "Running Net"].map((h) => (
                                <th key={h} className="whitespace-nowrap px-3 py-2 text-right">{h}</th>
                              ))}
                              <th className="px-3 py-2">Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y">
                            {(state as GroupLine[]).map((line) => (
                              <tr key={line.id} className={line.approvalStatus === "Approved" ? "" : "text-muted-foreground"}>
                                <td className="whitespace-nowrap px-3 py-1.5 font-mono">{line.transactionDate}</td>
                                <td className="px-3 py-1.5 font-mono">{line.reference || "—"}</td>
                                <td className="px-3 py-1.5">{line.mode}</td>
                                <td className="px-3 py-1.5">{line.accountName || "—"}</td>
                                <td className="px-3 py-1.5">{line.counterAccountDisplay || "—"}</td>
                                <td className="px-3 py-1.5">{line.partyName || "—"}</td>
                                <td className="px-3 py-1.5">{line.paymentMethod || "—"}</td>
                                <td className="max-w-[16rem] break-words px-3 py-1.5">{line.notes || "—"}</td>
                                <td className="px-3 py-1.5 text-right font-mono text-emerald-700">{amountCell(line.inflow)}</td>
                                <td className="px-3 py-1.5 text-right font-mono text-rose-700">{amountCell(line.outflow)}</td>
                                <td className="px-3 py-1.5 text-right font-mono">{amountCell(line.transfer)}</td>
                                <td className="px-3 py-1.5 text-right font-mono font-semibold">{line.runningNet === null ? "—" : inr(line.runningNet)}</td>
                                <td className="whitespace-nowrap px-3 py-1.5">{line.approvalStatus}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

const emptyForm = { name: "", statementHead: "", description: "" };

function GroupMaster({
  request, can, groups, heads, reload,
}: { request: Request; can: (p: string) => boolean; groups: MasterGroup[]; heads: StatementHead[]; reload: () => Promise<void> }) {
  const [editing, setEditing] = useState<MasterGroup | "new" | null>(null);
  const [form, setForm] = useState(emptyForm);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState<number | null>(null);
  const sections = useMemo(
    () => ["Balance Sheet", "Profit & Loss"].map((statement) => ({ statement, heads: heads.filter((h) => h.statement === statement) })),
    [heads],
  );
  const openEditor = (group: MasterGroup | "new") => {
    setEditing(group);
    setForm(group === "new" ? emptyForm : { name: group.name, statementHead: group.statementHead, description: group.description || "" });
  };
  const save = async () => {
    setSaving(true);
    try {
      if (editing === "new") await request("/groups", { method: "POST", body: JSON.stringify(form) });
      else if (editing) await request(`/groups/${editing.id}`, { method: "PATCH", body: JSON.stringify(form) });
      toast.success(editing === "new" ? "Group created" : "Group updated");
      setEditing(null);
      await reload();
    } catch (error: any) {
      toast.error(error.message || "Unable to save group");
    } finally {
      setSaving(false);
    }
  };
  const act = async (group: MasterGroup, action: "toggle" | "delete") => {
    if (action === "delete" && !window.confirm(`Delete group "${group.name}"?`)) return;
    setBusyId(group.id);
    try {
      if (action === "delete") await request(`/groups/${group.id}`, { method: "DELETE" });
      else await request(`/groups/${group.id}`, { method: "PATCH", body: JSON.stringify({ isActive: !group.isActive }) });
      await reload();
    } catch (error: any) {
      toast.error(error.message || "Unable to update group");
    } finally {
      setBusyId(null);
    }
  };
  const locked = editing !== "new" && editing !== null && editing.usageCount > 0;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          Groups label Bank &amp; Cash entries for reporting; one bank or cash account can carry entries of many groups. The statement head decides where each group appears in Financial Statements.
        </p>
        {can("accounts.groups.create") && (
          <Button onClick={() => openEditor("new")}><Plus className="mr-2 h-4 w-4" />New Group</Button>
        )}
      </div>
      <div className="overflow-x-auto rounded-md border bg-white shadow-sm">
        <table className="w-full text-sm">
          <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-3 py-2">Group</th>
              <th className="px-3 py-2">Statement Head</th>
              <th className="px-3 py-2">Description</th>
              <th className="px-3 py-2 text-right">Used in</th>
              <th className="px-3 py-2">Status</th>
              <th className="px-3 py-2">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {!groups.length && (
              <tr><td colSpan={6} className="py-8 text-center text-muted-foreground">No groups yet.</td></tr>
            )}
            {groups.map((group) => (
              <tr key={group.id} className={group.isActive ? "" : "text-muted-foreground"}>
                <td className="px-3 py-2 font-medium">{group.name}</td>
                <td className="px-3 py-2">{group.statementHead || "—"}</td>
                <td className="max-w-xs break-words px-3 py-2 text-xs">{group.description || "—"}</td>
                <td className="px-3 py-2 text-right">{group.usageCount}</td>
                <td className="px-3 py-2">
                  <Badge variant={group.isActive ? "default" : "secondary"}>{group.isActive ? "Active" : "Inactive"}</Badge>
                </td>
                <td className="px-3 py-2">
                  <div className="flex gap-1">
                    {can("accounts.groups.update") && (
                      <>
                        <Button size="sm" variant="outline" onClick={() => openEditor(group)} aria-label="Edit"><Pencil className="h-3.5 w-3.5" /></Button>
                        <Button size="sm" variant="outline" disabled={busyId === group.id} onClick={() => void act(group, "toggle")}>
                          <Power className="mr-1 h-3.5 w-3.5" />{group.isActive ? "Deactivate" : "Activate"}
                        </Button>
                      </>
                    )}
                    {can("accounts.groups.delete") && group.usageCount === 0 && (
                      <Button size="sm" variant="outline" disabled={busyId === group.id} onClick={() => void act(group, "delete")} aria-label="Delete">
                        <Trash2 className="h-3.5 w-3.5 text-rose-600" />
                      </Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Dialog open={editing !== null} onOpenChange={(o) => { if (!o && !saving) setEditing(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "New Group" : "Edit Group"}</DialogTitle>
            <DialogDescription>The statement head decides where this group's entries appear in Financial Statements.</DialogDescription>
          </DialogHeader>
          <div className="space-y-4">
            <div className="space-y-1.5">
              <Label>Group name *</Label>
              <Input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
              {locked && (
                <p className="text-xs text-muted-foreground">
                  Used in {(editing as MasterGroup).usageCount} transactions: the name can only change in letter case or spacing. Deactivate it and create a new group to rename.
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <Label>Statement head *</Label>
              <Select value={form.statementHead || undefined} onValueChange={(v) => setForm({ ...form, statementHead: v })}>
                <SelectTrigger><SelectValue placeholder="Choose a head" /></SelectTrigger>
                <SelectContent className="max-h-80">
                  {sections.map((section) => (
                    <SelectGroup key={section.statement}>
                      <SelectLabel>{section.statement}</SelectLabel>
                      {section.heads.map((head) => (
                        <SelectItem key={head.name} value={head.name}>
                          {head.parent ? `${head.parent} › ` : ""}{head.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Description</Label>
              <Textarea rows={2} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditing(null)} disabled={saving}>Cancel</Button>
            <Button onClick={() => void save()} disabled={saving || !form.name.trim() || !form.statementHead}>
              {saving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}Save
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

export function GroupsTab({ request, can }: { request: Request; can: (p: string) => boolean }) {
  const [groups, setGroups] = useState<MasterGroup[]>([]);
  const [heads, setHeads] = useState<StatementHead[]>([]);
  const reload = useCallback(async () => {
    try {
      setGroups(await request("/groups/master"));
    } catch (error: any) {
      toast.error(error.message || "Unable to load groups");
    }
  }, [request]);
  useEffect(() => {
    void reload();
    void request("/groups/statement-heads").then(setHeads).catch(() => setHeads([]));
  }, [reload, request]);

  return (
    <Tabs defaultValue="statement" className="space-y-3">
      <TabsList>
        <TabsTrigger value="statement">Group Statement</TabsTrigger>
        <TabsTrigger value="master">Group Master</TabsTrigger>
      </TabsList>
      <TabsContent value="statement">
        <GroupStatement request={request} groups={groups} />
      </TabsContent>
      <TabsContent value="master">
        <GroupMaster request={request} can={can} groups={groups} heads={heads} reload={reload} />
      </TabsContent>
    </Tabs>
  );
}

