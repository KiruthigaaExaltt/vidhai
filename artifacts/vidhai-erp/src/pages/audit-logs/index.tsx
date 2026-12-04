import { Fragment, useEffect, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, History, Loader2, RotateCcw, Search } from "lucide-react";
import { toast } from "sonner";
import { Shell } from "@/components/layout/Shell";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { DataPagination } from "@/components/ui/data-pagination";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getErrorMessage, responseError } from "@/lib/errorMessage";

const base = import.meta.env.BASE_URL?.replace(/\/$/, "") ?? "";
const ALL = "__all__";

type Change = { table?: string; op?: string; id?: number | null; before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; note?: string };
type AuditLog = {
  id: number;
  createdAt: string;
  userName: string | null;
  employeeName: string | null;
  employeeCode: string | null;
  moduleName: string;
  actionType: string;
  description: string;
  entityType: string | null;
  recordLabel: string | null;
  method: string | null;
  path: string | null;
  ipAddress: string | null;
  changeCount: number;
  changes: Change[];
};
type Filters = { modules: { key: string; name: string }[]; users: { id: number; name: string; employeeCode: string | null }[]; actions: string[] };

const localDay = (offsetDays = 0) => {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
// Local day boundaries sent as instants, so "today" means the user's today.
const dayStart = (day: string) => new Date(`${day}T00:00:00`).toISOString();
const dayEnd = (day: string) => new Date(`${day}T23:59:59.999`).toISOString();
const label = (value: string) => value.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
const fieldLabel = (value: string) => label(value.replace(/([a-z])([A-Z])/g, "$1 $2"));
const formatTime = (value: string) =>
  new Intl.DateTimeFormat("en-IN", { dateStyle: "medium", timeStyle: "medium" }).format(new Date(value));
const show = (value: unknown) => {
  if (value === null || value === undefined || value === "") return "—";
  if (typeof value === "object") return JSON.stringify(value);
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return formatTime(value);
  }
  return String(value);
};
const ACTION_TONE: Record<string, string> = {
  create: "bg-emerald-100 text-emerald-800",
  update: "bg-sky-100 text-sky-800",
  delete: "bg-red-100 text-red-800",
  cancel: "bg-red-100 text-red-800",
  reverse: "bg-orange-100 text-orange-800",
  approve: "bg-green-100 text-green-800",
  reject: "bg-rose-100 text-rose-800",
  delete_request: "bg-amber-100 text-amber-800",
  delete_approve: "bg-red-100 text-red-800",
  post: "bg-indigo-100 text-indigo-800",
  login: "bg-slate-100 text-slate-700",
  logout: "bg-slate-100 text-slate-700",
  login_failed: "bg-amber-100 text-amber-800",
};

function ChangeTable({ change }: { change: Change }) {
  if (change.note) return <p className="text-xs italic text-muted-foreground">{change.note}</p>;
  const before = change.before ?? {};
  const after = change.after ?? {};
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => f !== "id");
  return (
    <div className="rounded-md border bg-white">
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs font-medium">
        <span>{fieldLabel(change.table || "record")}</span>
        {change.id != null && <span className="text-muted-foreground">#{change.id}</span>}
        <Badge variant="outline" className="text-[10px] uppercase">{change.op}</Badge>
      </div>
      {fields.length ? (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-muted-foreground">
              <tr>
                <th className="px-3 py-1.5 font-medium">Field</th>
                {change.op !== "insert" && <th className="px-3 py-1.5 font-medium">Before</th>}
                {change.op !== "delete" && <th className="px-3 py-1.5 font-medium">After</th>}
              </tr>
            </thead>
            <tbody>
              {fields.map((f) => (
                <tr key={f} className="border-t align-top">
                  <td className="whitespace-nowrap px-3 py-1.5 font-medium">{fieldLabel(f)}</td>
                  {change.op !== "insert" && <td className="max-w-md break-words px-3 py-1.5 text-red-700">{show(before[f])}</td>}
                  {change.op !== "delete" && <td className="max-w-md break-words px-3 py-1.5 text-emerald-700">{show(after[f])}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="px-3 py-2 text-xs text-muted-foreground">No field values recorded.</p>
      )}
    </div>
  );
}

export default function AuditLogsPage() {
  const [from, setFrom] = useState(localDay(-6));
  const [to, setTo] = useState(localDay());
  const [module, setModule] = useState(ALL);
  const [action, setAction] = useState(ALL);
  const [userId, setUserId] = useState(ALL);
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [items, setItems] = useState<AuditLog[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<Filters>({ modules: [], users: [], actions: [] });
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});

  useEffect(() => {
    void (async () => {
      try {
        const r = await fetch(`${base}/api/audit-logs/filters`, { credentials: "include" });
        if (!r.ok) throw await responseError(r, "Unable to load audit log filters");
        setFilters(await r.json());
      } catch (error) {
        toast.error(getErrorMessage(error, "Unable to load audit log filters"));
      }
    })();
  }, []);

  const query = useMemo(() => {
    const params = new URLSearchParams({ page: String(page), limit: String(pageSize) });
    if (from) params.set("from", dayStart(from));
    if (to) params.set("to", dayEnd(to));
    if (module !== ALL) params.set("module", module);
    if (action !== ALL) params.set("action", action);
    if (userId !== ALL) params.set("userId", userId);
    if (search) params.set("search", search);
    return params.toString();
  }, [from, to, module, action, userId, search, page, pageSize]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void (async () => {
      try {
        const r = await fetch(`${base}/api/audit-logs?${query}`, { credentials: "include" });
        if (!r.ok) throw await responseError(r, "Unable to load audit logs");
        const data = await r.json();
        if (cancelled) return;
        setItems(data.items);
        setTotal(data.total);
        setExpanded({});
      } catch (error) {
        if (!cancelled) toast.error(getErrorMessage(error, "Unable to load audit logs"));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [query]);

  const resetPage = <T,>(setter: (v: T) => void) => (value: T) => {
    setter(value);
    setPage(1);
  };
  const reset = () => {
    setFrom(localDay(-6));
    setTo(localDay());
    setModule(ALL);
    setAction(ALL);
    setUserId(ALL);
    setSearchInput("");
    setSearch("");
    setPage(1);
  };

  return (
    <Shell>
      <div className="mx-auto w-full max-w-7xl p-4 sm:p-6 lg:p-8">
        <div className="mb-6 flex flex-wrap items-center gap-3">
          <span className="flex h-10 w-10 items-center justify-center rounded-lg bg-primary/10 text-primary">
            <History className="h-5 w-5" />
          </span>
          <div>
            <h1 className="text-2xl font-bold">Audit Logs</h1>
            <p className="text-sm text-muted-foreground">Every change, approval, sign-in and export, with who did it and what changed.</p>
          </div>
        </div>

        <Card className="mb-4">
          <CardContent className="grid gap-3 p-4 sm:grid-cols-2 lg:grid-cols-6">
            <div className="space-y-1.5">
              <Label>From</Label>
              <Input type="date" value={from} max={to || undefined} onChange={(e) => resetPage(setFrom)(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>To</Label>
              <Input type="date" value={to} min={from || undefined} onChange={(e) => resetPage(setTo)(e.target.value)} />
            </div>
            <div className="space-y-1.5">
              <Label>Module</Label>
              <Select value={module} onValueChange={resetPage(setModule)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL}>All modules</SelectItem>
                  {filters.modules.map((m) => <SelectItem key={m.key} value={m.key}>{m.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Action</Label>
              <Select value={action} onValueChange={resetPage(setAction)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL}>All actions</SelectItem>
                  {filters.actions.map((a) => <SelectItem key={a} value={a}>{label(a)}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>User</Label>
              <Select value={userId} onValueChange={resetPage(setUserId)}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent className="max-h-72">
                  <SelectItem value={ALL}>All users</SelectItem>
                  {filters.users.map((u) => (
                    <SelectItem key={u.id} value={String(u.id)}>{u.name}{u.employeeCode ? ` (${u.employeeCode})` : ""}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label>Search</Label>
              <form
                className="flex gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  setSearch(searchInput.trim());
                  setPage(1);
                }}
              >
                <Input placeholder="Description, record, code" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} />
                <Button type="submit" size="icon" variant="outline" aria-label="Search"><Search className="h-4 w-4" /></Button>
              </form>
            </div>
            <div className="flex items-end sm:col-span-2 lg:col-span-6">
              <Button variant="ghost" size="sm" onClick={reset}><RotateCcw className="mr-2 h-4 w-4" />Reset filters</Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-left text-xs uppercase tracking-wide text-muted-foreground">
                  <tr>
                    <th className="w-8 px-3 py-2" />
                    <th className="whitespace-nowrap px-3 py-2 font-medium">Date &amp; time</th>
                    <th className="px-3 py-2 font-medium">User / Employee</th>
                    <th className="px-3 py-2 font-medium">Module</th>
                    <th className="px-3 py-2 font-medium">Action</th>
                    <th className="px-3 py-2 font-medium">Description</th>
                  </tr>
                </thead>
                <tbody>
                  {loading ? (
                    <tr><td colSpan={6} className="py-12 text-center text-muted-foreground"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></td></tr>
                  ) : !items.length ? (
                    <tr><td colSpan={6} className="py-12 text-center text-muted-foreground">No activity for these filters.</td></tr>
                  ) : (
                    items.map((item) => {
                      const open = Boolean(expanded[item.id]);
                      const canExpand = item.changes.length > 0 || Boolean(item.path);
                      return (
                        <Fragment key={item.id}>
                          <tr
                            className={`border-b align-top ${canExpand ? "cursor-pointer hover:bg-muted/30" : ""}`}
                            onClick={() => canExpand && setExpanded((e) => ({ ...e, [item.id]: !open }))}
                          >
                            <td className="px-3 py-2.5 text-muted-foreground">
                              {canExpand && (open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 text-xs">{formatTime(item.createdAt)}</td>
                            <td className="px-3 py-2.5">
                              <div className="font-medium">{item.employeeName || item.userName || "—"}</div>
                              <div className="text-xs text-muted-foreground">
                                {item.employeeCode || "No employee code"}{item.employeeName && item.userName && item.userName !== item.employeeName ? ` · ${item.userName}` : ""}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-xs">{item.moduleName}</td>
                            <td className="px-3 py-2.5">
                              <span className={`inline-flex whitespace-nowrap rounded px-2 py-0.5 text-[11px] font-semibold ${ACTION_TONE[item.actionType] || "bg-violet-100 text-violet-800"}`}>
                                {label(item.actionType)}
                              </span>
                            </td>
                            <td className="px-3 py-2.5">{item.description}</td>
                          </tr>
                          {open && (
                            <tr className="border-b bg-muted/20">
                              <td />
                              <td colSpan={5} className="space-y-2 px-3 py-3">
                                <p className="text-xs text-muted-foreground">
                                  {item.method} {item.path}{item.ipAddress ? ` · IP ${item.ipAddress}` : ""} · {item.changeCount} record{item.changeCount === 1 ? "" : "s"} changed
                                </p>
                                {item.changes.map((change, i) => <ChangeTable key={i} change={change} />)}
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
            <DataPagination
              className="border-t p-3"
              currentPage={page}
              pageSize={pageSize}
              totalCount={total}
              onPageChange={setPage}
              onPageSizeChange={(size) => { setPageSize(size); setPage(1); }}
              pageSizeOptions={[25, 50, 100, 200]}
              loading={loading}
            />
          </CardContent>
        </Card>
      </div>
    </Shell>
  );
}
