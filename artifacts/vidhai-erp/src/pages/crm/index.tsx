import { responseError } from "@/lib/errorMessage";
import { useEffect, useRef, useState } from "react";
import {
  getListContactsQueryKey,
  useCreateContact,
  useDeleteContact,
  useUpdateContact,
} from "@workspace/api-client-react";
import {
  keepPreviousData,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { DataPagination } from "@/components/ui/data-pagination";
import { Shell } from "@/components/layout/Shell";
import { useAuth } from "@/lib/auth";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Search } from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Users,
  Plus,
  Pencil,
  Trash2,
  MoreVertical,
  Building2,
  Phone,
  Mail,
  MapPin,
  Download,
  FileDown,
  FileUp,
  Loader2,
} from "lucide-react";
import { toast } from "sonner";

type ContactType = "client" | "vendor" | "other";

interface Contact {
  id: number;
  type: ContactType;
  // Also acts in the other role (client and vendor). Its customer and vendor
  // ledgers show together in Accounts > Party Ledger and can be set off.
  dualRole?: boolean;
  contactCode: string;
  name: string;
  company: string;
  phone: string;
  whatsappNumber: string;
  gstin: string;
  stateCode: string;
  email: string;
  address: string;
  notes: string;
}

const TYPE_LABELS: Record<ContactType, string> = {
  client: "Client",
  vendor: "Vendor",
  other: "Other",
};

// Shown as a fourth contact type; stored as a client or vendor contact with
// dualRole set.
const BOTH_LABEL = "Client & Vendor";
type TypeChoice = ContactType | "both";

type MergeCandidate = { id: number; contactCode: string; name: string; phone: string; gstin: string; reason: string };
type MergePreview = { errors: string[]; warnings: string[]; summary: string[]; fill: string[]; remove: { id: number; contactCode: string; name: string; type: string } | null };

const TYPE_COLORS: Record<ContactType, string> = {
  client: "bg-primary/10 text-primary border-primary/20",
  vendor: "bg-amber-50 text-amber-700 border-amber-200",
  other: "bg-muted text-muted-foreground border-border",
};

const EMPTY_FORM: Omit<Contact, "id"> = {
  type: "client",
  dualRole: false,
  contactCode: "",
  name: "",
  company: "",
  phone: "",
  whatsappNumber: "",
  gstin: "",
  stateCode: "",
  email: "",
  address: "",
  notes: "",
};

export default function CRMPage() {
  const queryClient = useQueryClient();
  const { can } = useAuth();
  const [tab, setTab] = useState<ContactType | "all" | "both">("all");
  const [search, setSearch] = useState("");
  const [paginationStates, setPaginationStates] = useState<
    Record<string, { page: number; size: number }>
  >({});
  const paginationState = paginationStates[tab] ?? { page: 1, size: 15 };
  const setPagination = (next: Partial<typeof paginationState>) =>
    setPaginationStates((current) => ({
      ...current,
      [tab]: { ...(current[tab] ?? paginationState), ...next },
    }));
  const contactsQuery = useQuery({
    queryKey: [
      ...getListContactsQueryKey(),
      tab,
      search,
      paginationState.page,
      paginationState.size,
    ],
    queryFn: async () => {
      const params = new URLSearchParams({
        type: tab,
        search,
        skip: String((paginationState.page - 1) * paginationState.size),
        limit: String(paginationState.size),
      });
      const response = await fetch(`/api/contacts?${params}`, {
        credentials: "include",
      });
      if (!response.ok) throw await responseError(response, "Could not load contacts");
      return response.json();
    },
    placeholderData: keepPreviousData,
  });
  const contacts = (contactsQuery.data?.data ?? []) as Contact[];
  const { isLoading, isError, isFetching } = contactsQuery;
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editContact, setEditContact] = useState<Contact | null>(null);
  const [form, setForm] = useState<Omit<Contact, "id">>({ ...EMPTY_FORM });
  // Contact Type "Client & Vendor" is a client or vendor contact with dualRole.
  const typeChoice: TypeChoice = form.type !== "other" && form.dualRole ? "both" : form.type;
  const chooseType = (choice: TypeChoice) =>
    choice === "both"
      ? setForm({ ...form, type: form.type === "other" ? (editContact?.type === "vendor" ? "vendor" : "client") : form.type, dualRole: true })
      : setForm({ ...form, type: choice, dualRole: false });
  // Editing a client or vendor into "Client & Vendor": the contact holding the
  // other role for the same party can be merged into it, joining the ledgers.
  // undefined = not chosen yet (the top suggestion is preselected), null = none.
  const [mergeWithId, setMergeWithId] = useState<number | null | undefined>(undefined);
  const [mergeConfirmed, setMergeConfirmed] = useState(false);
  const becomingBoth = Boolean(editContact && !editContact.dualRole && editContact.type !== "other" && typeChoice === "both");
  const fetchJson = async (url: string, fallback: string) => {
    const response = await fetch(url, { credentials: "include" });
    if (!response.ok) throw await responseError(response, fallback);
    return response.json();
  };
  const mergeCandidatesQuery = useQuery({
    queryKey: ["contact-merge-candidates", editContact?.id],
    enabled: becomingBoth,
    queryFn: () => fetchJson(`/api/contacts/${editContact!.id}/merge-candidates`, "Could not load contacts to merge") as Promise<{ otherRole: "client" | "vendor"; candidates: MergeCandidate[] }>,
  });
  const mergeCandidates = mergeCandidatesQuery.data?.candidates ?? [];
  const otherRoleLabel = mergeCandidatesQuery.data?.otherRole === "client" ? "client" : "vendor";
  useEffect(() => {
    if (!becomingBoth || mergeWithId !== undefined || !mergeCandidatesQuery.data) return;
    const top = mergeCandidatesQuery.data.candidates[0];
    setMergeWithId(top?.reason ? top.id : null);
  }, [becomingBoth, mergeWithId, mergeCandidatesQuery.data]);
  const merging = becomingBoth && mergeWithId != null;
  const mergePreviewQuery = useQuery({
    queryKey: ["contact-merge-preview", editContact?.id, mergeWithId],
    enabled: merging,
    queryFn: () => fetchJson(`/api/contacts/${editContact!.id}/merge-preview?with=${mergeWithId}`, "Could not preview the merge") as Promise<MergePreview>,
  });
  const mergePreview = merging ? mergePreviewQuery.data : undefined;
  const mergeBlocked = merging && (!mergePreview || mergePreview.errors.length > 0 || !mergeConfirmed);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importDialogOpen, setImportDialogOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importRows, setImportRows] = useState<any[]>([]);
  const [importFileName, setImportFileName] = useState("");
  const [importError, setImportError] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Bulk "Mark as customer & vendor": customers / vendors not yet marked.
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkMarking, setBulkMarking] = useState(false);
  const canBulkMark = can("crm.contacts.update");
  const markable = (c: Contact) => (c.type === "client" || c.type === "vendor") && !c.dualRole;
  const pageMarkable = contacts.filter(markable);
  const allPageSelected = pageMarkable.length > 0 && pageMarkable.every((c) => selectedIds.has(c.id));
  const toggleSelected = (id: number) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const markSelectedAsBoth = async () => {
    if (!selectedIds.size || bulkMarking) return;
    setBulkMarking(true);
    try {
      const response = await fetch("/api/contacts/bulk/dual-role", {
        method: "PATCH",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [...selectedIds] }),
      });
      if (!response.ok) throw await responseError(response, "Could not update the contacts");
      const result = (await response.json()) as { updated: number; skipped: { name: string; reason: string }[] };
      if (result.updated) toast.success(`${result.updated} contact(s) marked as customer & vendor`);
      if (result.skipped.length)
        toast.warning(`${result.skipped.length} contact(s) skipped`, {
          description: result.skipped.slice(0, 5).map((row) => `${row.name}: ${row.reason}`).join(" · "),
          duration: 12000,
        });
      setSelectedIds(new Set());
      await refreshContacts();
    } catch (error: any) {
      toast.error(error.message || "Could not update the contacts");
    } finally {
      setBulkMarking(false);
    }
  };

  const refreshContacts = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: getListContactsQueryKey(),
        refetchType: "active",
      }),
      queryClient.invalidateQueries({
        queryKey: ["get", "/api/flex/master-data"],
        refetchType: "active",
      }),
    ]);
  };
  const createContact = useCreateContact({
    mutation: {
      onSuccess: () => {
        refreshContacts();
        setDialogOpen(false);
        toast.success("Contact added");
      },
      onError: (error) =>
        toast.error(
          error instanceof Error ? error.message : "Could not add contact",
        ),
    },
  });
  const updateContact = useUpdateContact({
    mutation: {
      onSuccess: (data: any) => {
        setDialogOpen(false);
        if (data?.merge) {
          // Ledgers, payables, receivables and documents changed owner.
          queryClient.invalidateQueries();
          toast.success(`Merged ${data.merge.merged} into this contact – one Client & Vendor ledger`, {
            description: data.merge.summary?.length ? `Moved ${data.merge.summary.join(", ")}.` : "No documents had to move.",
            duration: 10000,
          });
          return;
        }
        refreshContacts();
        toast.success("Contact updated");
      },
      onError: (error) =>
        toast.error(
          error instanceof Error ? error.message : "Could not update contact",
        ),
    },
  });
  const deleteContact = useDeleteContact({
    mutation: {
      onSuccess: async () => {
        await refreshContacts();
        setDeleteId(null);
        toast.success("Contact deleted");
      },
      onError: (error) =>
        toast.error(
          error instanceof Error ? error.message : "Could not delete contact",
        ),
    },
  });

  const filtered = contacts;

  const counts: Record<string, number> = {
    all: Number(contactsQuery.data?.counts?.all || 0),
    client: Number(contactsQuery.data?.counts?.client || 0),
    vendor: Number(contactsQuery.data?.counts?.vendor || 0),
    other: Number(contactsQuery.data?.counts?.other || 0),
    both: Number(contactsQuery.data?.counts?.both || 0),
  };

  const openNew = () => {
    if (!can("crm.contacts.create")) return;
    setEditContact(null);
    setMergeWithId(undefined);
    setMergeConfirmed(false);
    setForm({ ...EMPTY_FORM, type: tab === "all" || tab === "both" ? "client" : tab, dualRole: tab === "both" });
    setDialogOpen(true);
  };

  const openEdit = (c: Contact) => {
    if (!can("crm.contacts.update")) return;
    setEditContact(c);
    setMergeWithId(undefined);
    setMergeConfirmed(false);
    setForm({
      type: c.type,
      dualRole: Boolean(c.dualRole),
      contactCode: c.contactCode || "",
      name: c.name,
      company: c.company,
      phone: c.phone,
      whatsappNumber: c.whatsappNumber || "",
      gstin: c.gstin || "",
      stateCode: c.stateCode || "",
      email: c.email,
      address: c.address,
      notes: c.notes,
    });
    setDialogOpen(true);
  };

  const handleSave = (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) {
      toast.error("Name is required");
      return;
    }
    if (editContact) {
      if (merging && mergeBlocked) {
        toast.error(mergePreview?.errors.length ? mergePreview.errors[0] : "Tick the confirmation to merge the two contacts");
        return;
      }
      updateContact.mutate({
        id: editContact.id,
        data: { ...form, dualRole: form.type !== "other" && Boolean(form.dualRole), ...(merging ? { mergeWithId } : {}) } as any,
      });
    } else {
      createContact.mutate({ data: { ...form, dualRole: form.type !== "other" && Boolean(form.dualRole) } as any });
    }
  };

  const handleDelete = () => {
    if (!can("crm.contacts.delete")) return;
    if (deleteId == null) return;
    deleteContact.mutate({ id: deleteId });
  };

  const handleExport = async () => {
    setExporting(true);
    try {
      const params = new URLSearchParams({
        type: tab,
        search,
        skip: "0",
        limit: "10000",
      });
      const res = await fetch(`/api/contacts?${params}`, {
        credentials: "include",
      });
      if (!res.ok) throw await responseError(res, "Failed to fetch contacts for export");
      const json = await res.json();
      const exportList: Contact[] = json.data || [];
      if (!exportList.length) {
        toast.info("No contacts to export");
        return;
      }
      const XLSX = await import("xlsx");
      const rows = exportList.map((c) => ({
        "Name *": c.name || "",
        "Contact Type *": c.dualRole ? BOTH_LABEL : TYPE_LABELS[c.type] || c.type,
        "Customer and Vendor": c.dualRole ? "Yes" : "No",
        "Company / Organisation": c.company || "",
        Phone: c.phone || "",
        Email: c.email || "",
        "WhatsApp Number": c.whatsappNumber || "",
        GSTIN: c.gstin || "",
        "GST State Code": c.stateCode || "",
        Address: c.address || "",
        Notes: c.notes || "",
        "Contact Code": c.contactCode || "",
      }));
      const workbook = XLSX.utils.book_new();
      const worksheet = XLSX.utils.json_to_sheet(rows);
      worksheet["!cols"] = [
        { wch: 25 },
        { wch: 18 },
        { wch: 18 },
        { wch: 25 },
        { wch: 16 },
        { wch: 25 },
        { wch: 18 },
        { wch: 18 },
        { wch: 15 },
        { wch: 35 },
        { wch: 30 },
        { wch: 14 },
      ];
      XLSX.utils.book_append_sheet(workbook, worksheet, "Contacts");
      const today = new Date().toISOString().slice(0, 10);
      XLSX.writeFile(workbook, `contacts-${tab}-${today}.xlsx`);
      toast.success(`Exported ${exportList.length} contact(s)`);
    } catch (err: any) {
      toast.error(err.message || "Failed to export contacts");
    } finally {
      setExporting(false);
    }
  };

  const downloadTemplate = async () => {
    try {
      const XLSX = await import("xlsx");
      const headers = [
        "Name *",
        "Contact Type *",
        "Company / Organisation",
        "Phone",
        "Email",
        "WhatsApp Number",
        "GSTIN",
        "GST State Code",
        "Address",
        "Notes",
        "Customer and Vendor",
      ];
      const sampleRow = [
        "Sample Client Name",
        "Client",
        "Acme Corp",
        "9876543210",
        "client@example.com",
        "9876543210",
        "33AAAAA0000A1Z5",
        "33",
        "123 Main Street, Chennai",
        "Contact Type must be Client, Vendor, Client & Vendor, or Other",
        "No",
      ];
      const worksheet = XLSX.utils.aoa_to_sheet([headers, sampleRow]);
      worksheet["!cols"] = [
        { wch: 25 },
        { wch: 18 },
        { wch: 25 },
        { wch: 16 },
        { wch: 25 },
        { wch: 18 },
        { wch: 18 },
        { wch: 15 },
        { wch: 35 },
        { wch: 45 },
      ];
      const workbook = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(workbook, worksheet, "Contacts Template");
      XLSX.writeFile(workbook, "contacts-template.xlsx");
      toast.success("Contacts template downloaded");
    } catch (err: any) {
      console.error(err);
      toast.error(err?.message || "Failed to generate template");
    }
  };

  const parseImportFile = async (file?: File | null) => {
    if (!file) return;
    setImportFileName(file.name);
    setImportError("");
    setImportRows([]);
    if (!/\.xlsx$/i.test(file.name)) {
      setImportError("Please select an Excel .xlsx file");
      return;
    }
    try {
      const XLSX = await import("xlsx");
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: "array" });
      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      if (!worksheet) {
        setImportError("No sheets found in Excel file");
        return;
      }
      const rawRows = XLSX.utils.sheet_to_json<any>(worksheet, { defval: "" });
      if (!rawRows.length) {
        setImportError("The Excel sheet is empty");
        return;
      }

      const mapped = rawRows
        .map((r: any) => {
          const typeKey = Object.keys(r).find((k) => /type/i.test(k));
          const nameKey = Object.keys(r).find((k) => /^name/i.test(k) || /party/i.test(k) || /contact\s*name/i.test(k));
          const companyKey = Object.keys(r).find((k) => /company/i.test(k) || /org/i.test(k));
          const phoneKey = Object.keys(r).find((k) => /^phone/i.test(k) || /mobile/i.test(k));
          const whatsappKey = Object.keys(r).find((k) => /whats/i.test(k));
          const gstinKey = Object.keys(r).find((k) => /gstin/i.test(k) || (/gst/i.test(k) && !/state/i.test(k)));
          const stateKey = Object.keys(r).find((k) => /state/i.test(k));
          const emailKey = Object.keys(r).find((k) => /mail/i.test(k));
          const addressKey = Object.keys(r).find((k) => /addr/i.test(k));
          const notesKey = Object.keys(r).find((k) => /note/i.test(k) || /remark/i.test(k));
          const dualKey = Object.keys(r).find((k) => /customer\s*(and|&)\s*vendor/i.test(k) || /^both/i.test(k));

          const rawType = String(r[typeKey || "Type"] || "").trim().toLowerCase();
          const bothType = /^(both|(client|customer)\s*(&|and|\/)\s*vendor)$/.test(rawType);
          const normType = rawType === "vendor" ? "vendor" : rawType === "other" ? "other" : "client";

          return {
            type: normType,
            name: String(r[nameKey || "Name"] || "").trim(),
            company: String(r[companyKey || "Company"] || "").trim(),
            phone: String(r[phoneKey || "Phone"] || "").trim(),
            whatsappNumber: String(r[whatsappKey || "WhatsApp"] || "").trim(),
            gstin: String(r[gstinKey || "GSTIN"] || "").trim().toUpperCase(),
            stateCode: String(r[stateKey || "State Code"] || "").trim(),
            email: String(r[emailKey || "Email"] || "").trim(),
            address: String(r[addressKey || "Address"] || "").trim(),
            notes: String(r[notesKey || "Notes"] || "").trim(),
            dualRole: bothType || (normType !== "other" && /^(yes|y|true|1|both)$/i.test(String(r[dualKey || "Customer and Vendor"] ?? "").trim())),
          };
        })
        .filter((r) => r.name.length > 0);

      if (!mapped.length) {
        setImportError("No valid rows found. Each contact must have a Name.");
        return;
      }
      setImportRows(mapped);
    } catch (err: any) {
      setImportError(err.message || "Failed to read Excel file");
    }
  };

  const submitImport = async () => {
    if (!importRows.length) return;
    setImporting(true);
    setImportError("");
    try {
      const response = await fetch("/api/contacts/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ rows: importRows }),
      });
      if (!response.ok) {
        const errorJson = await response.json().catch(() => ({}));
        throw new Error(errorJson.error || "Failed to import contacts");
      }
      const result = await response.json();
      await refreshContacts();
      setImportDialogOpen(false);
      setImportRows([]);
      setImportFileName("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      toast.success(`Imported ${result.created || importRows.length} contact(s) successfully`);
      if (result.errors?.length) {
        toast.warning(`${result.errors.length} row(s) had warnings or skipped`);
      }
    } catch (err: any) {
      setImportError(err.message || "Failed to import contacts");
      toast.error(err.message || "Failed to import contacts");
    } finally {
      setImporting(false);
    }
  };

  const TABS: Array<{ value: ContactType | "all" | "both"; label: string }> = [
    { value: "all", label: "All Contacts" },
    { value: "client", label: "Clients" },
    { value: "vendor", label: "Vendors" },
    { value: "other", label: "Other" },
    { value: "both", label: "Customer & Vendor" },
  ];

  return (
    <Shell>
      <div className="min-w-0 w-full space-y-6 p-4 sm:p-6 md:p-8">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Users className="w-6 h-6 text-primary" />
            <div>
              <h1 className="text-2xl font-bold tracking-tight font-display text-foreground">
                CRM
              </h1>
            </div>
          </div>
          <div className="flex items-center gap-2 w-full sm:w-auto justify-end flex-wrap">
            {can("crm.contacts.create") && (
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setImportDialogOpen(true);
                  setImportRows([]);
                  setImportFileName("");
                  setImportError("");
                  if (fileInputRef.current) fileInputRef.current.value = "";
                }}
                className="h-9 px-3 gap-1.5 border-primary bg-background text-foreground hover:bg-primary hover:text-primary-foreground transition-colors font-medium text-xs sm:text-sm shadow-xs"
              >
                <FileUp className="h-4 w-4 shrink-0" />
                <span>Import</span>
              </Button>
            )}
            {can("crm.contacts.view") && (
              <Button
                type="button"
                variant="outline"
                disabled={exporting}
                onClick={() => void handleExport()}
                className="h-9 px-3 gap-1.5 border-primary bg-background text-foreground hover:bg-primary hover:text-primary-foreground transition-colors font-medium text-xs sm:text-sm shadow-xs"
              >
                <FileDown className="h-4 w-4 shrink-0" />
                <span>{exporting ? "Exporting..." : "Export"}</span>
              </Button>
            )}
            {can("crm.contacts.create") && (
              <Button className="h-9 w-full sm:w-auto" onClick={openNew}>
                <Plus className="w-4 h-4 mr-2" /> Add Contact
              </Button>
            )}
          </div>
        </div>

        {/* Tab bar + search */}
        <div className="flex flex-col sm:flex-row gap-3 items-start sm:items-center">
          <div className="w-full overflow-x-auto pb-1 sm:w-auto">
            <div className="flex min-w-max gap-1">
              {TABS.map((t) => (
                <button
                  key={t.value}
                  onClick={() => setTab(t.value)}
                  className={`px-3 py-1.5 rounded text-xs font-semibold transition-colors flex items-center gap-1.5 ${
                    tab === t.value
                      ? "bg-primary text-primary-foreground shadow"
                      : "text-muted-foreground hover:bg-muted"
                  }`}
                >
                  {t.label}
                  <span
                    className={`text-[10px] font-mono rounded px-1 ${tab === t.value ? "bg-white/20" : "bg-muted-foreground/15"}`}
                  >
                    {counts[t.value]}
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div className="relative w-full flex-1 sm:max-w-xs">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground pointer-events-none" />

            <Input
              placeholder="Search by name, company, phone..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPagination({ page: 1 });
              }}
              className="rounded-full h-11 pl-11 pr-5 text-sm border border-gray-300 transition-all duration-300 ease-in-out focus:scale-[1.02] focus:border-primary focus:ring-2 focus:ring-primary/20 hover:border-primary/50"
            />
          </div>
        </div>

        {/* Contacts table */}
        <Card className="rounded-sm border-border shadow-md">
          <CardContent className="p-0">
            {isLoading ? (
              <div className="py-20 text-center text-sm text-muted-foreground">
                Loading contacts...
              </div>
            ) : isError ? (
              <div className="py-20 text-center text-sm text-destructive">
                Could not load contacts. Please try again.
              </div>
            ) : filtered.length === 0 ? (
              <div className="py-20 text-center text-muted-foreground space-y-3">
                <Users className="w-10 h-10 mx-auto opacity-20" />
                <p className="text-sm">
                  {contacts.length === 0
                    ? "No contacts yet. Add your first client or vendor."
                    : "No contacts match your search."}
                </p>
                {contacts.length === 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="rounded-sm"
                    onClick={openNew}
                  >
                    <Plus className="w-3.5 h-3.5 mr-1.5" /> Add Contact
                  </Button>
                )}
              </div>
            ) : (
              <div className="overflow-x-auto">
                {canBulkMark && selectedIds.size > 0 && (
                  <div className="flex flex-wrap items-center gap-3 border-b border-border bg-primary/5 px-4 py-2 text-xs">
                    <span className="font-semibold">{selectedIds.size} selected</span>
                    <Button size="sm" className="h-7 rounded-sm" disabled={bulkMarking} onClick={() => void markSelectedAsBoth()}>
                      {bulkMarking ? "Marking…" : "Mark as customer & vendor"}
                    </Button>
                    <Button size="sm" variant="ghost" className="h-7 rounded-sm" disabled={bulkMarking} onClick={() => setSelectedIds(new Set())}>
                      Clear
                    </Button>
                    <span className="text-muted-foreground">
                      Contacts are shared by all organisations, so this applies everywhere. A customer with a separate vendor contact of the same name is skipped (merge those instead).
                    </span>
                  </div>
                )}
                <table className="w-full text-sm text-left">
                  <thead className="bg-muted text-muted-foreground text-xs uppercase tracking-wider border-b border-border">
                    <tr>
                      {canBulkMark && (
                        <th className="w-10 px-4 py-3">
                          <input
                            type="checkbox"
                            aria-label="Select all customers and vendors on this page"
                            title="Select all customers and vendors on this page not yet marked as both"
                            disabled={!pageMarkable.length}
                            checked={allPageSelected}
                            onChange={() =>
                              setSelectedIds((current) => {
                                const next = new Set(current);
                                for (const c of pageMarkable) {
                                  if (allPageSelected) next.delete(c.id);
                                  else next.add(c.id);
                                }
                                return next;
                              })
                            }
                          />
                        </th>
                      )}
                      <th className="px-4 py-3 font-semibold">Code</th>
                      <th className="px-4 py-3 font-semibold">Name</th>
                      <th className="px-4 py-3 font-semibold">Type</th>
                      <th className="px-4 py-3 font-semibold">Company / Org</th>
                      <th className="px-4 py-3 font-semibold">Phone</th>
                      <th className="px-4 py-3 font-semibold">WhatsApp</th>
                      <th className="px-4 py-3 font-semibold">GSTIN</th>
                      <th className="px-4 py-3 font-semibold">Email</th>
                      <th className="px-4 py-3 font-semibold">Address</th>
                      <th className="px-4 py-3 font-semibold">Notes</th>
                      <th className="px-4 py-3 w-10"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {contacts.map((c) => (
                      <tr
                        key={c.id}
                        className="hover:bg-muted/30 transition-colors"
                      >
                        {canBulkMark && (
                          <td className="px-4 py-3">
                            {markable(c) ? (
                              <input type="checkbox" aria-label={`Select ${c.name}`} checked={selectedIds.has(c.id)} onChange={() => toggleSelected(c.id)} />
                            ) : null}
                          </td>
                        )}
                        <td className="px-4 py-3 font-mono text-xs text-muted-foreground">
                          {c.contactCode || "Pending"}
                        </td>
                        <td className="px-4 py-3 font-semibold text-foreground">
                          <div className="flex items-center gap-2">
                            <div className="w-7 h-7 rounded-full bg-primary/10 text-primary flex items-center justify-center text-[11px] font-bold uppercase shrink-0">
                              {c.name.charAt(0)}
                            </div>
                            {c.name}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          {c.dualRole ? (
                            <Badge variant="outline" className="rounded-sm text-[10px] uppercase tracking-wider font-semibold px-2 py-0.5 border bg-violet-50 text-violet-700 border-violet-200">
                              {BOTH_LABEL}
                            </Badge>
                          ) : (
                            <Badge
                              variant="outline"
                              className={`rounded-sm text-[10px] uppercase tracking-wider font-semibold px-2 py-0.5 border ${TYPE_COLORS[c.type]}`}
                            >
                              {TYPE_LABELS[c.type]}
                            </Badge>
                          )}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground">
                          {c.company ? (
                            <span className="flex items-center gap-1.5">
                              <Building2 className="w-3.5 h-3.5 shrink-0 opacity-50" />
                              {c.company}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground font-mono text-xs">
                          {c.phone ? (
                            <a
                              href={`tel:${c.phone}`}
                              className="flex items-center gap-1.5 hover:text-foreground transition-colors"
                            >
                              <Phone className="w-3.5 h-3.5 shrink-0 opacity-50" />
                              {c.phone}
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground font-mono text-xs">
                          {c.whatsappNumber || "—"}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground font-mono text-xs">
                          {c.gstin || "—"}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground text-xs">
                          {c.email ? (
                            <a
                              href={`mailto:${c.email}`}
                              className="flex items-center gap-1.5 hover:text-foreground transition-colors"
                            >
                              <Mail className="w-3.5 h-3.5 shrink-0 opacity-50" />
                              {c.email}
                            </a>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-4 py-3 text-muted-foreground text-xs max-w-[160px] truncate">
                          {c.address ? (
                            <span
                              className="flex items-center gap-1.5"
                              title={c.address}
                            >
                              <MapPin className="w-3.5 h-3.5 shrink-0 opacity-50" />
                              <span className="truncate">{c.address}</span>
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td
                          className="px-4 py-3 text-xs text-muted-foreground max-w-[180px] truncate"
                          title={c.notes}
                        >
                          {c.notes || "—"}
                        </td>
                        <td className="px-4 py-3">
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-8 w-8"
                              >
                                <MoreVertical className="w-4 h-4" />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onClick={() => openEdit(c)}>
                                <Pencil className="w-3.5 h-3.5 mr-2" /> Edit
                              </DropdownMenuItem>
                              <DropdownMenuItem
                                className="text-destructive"
                                onClick={() => setDeleteId(c.id)}
                              >
                                <Trash2 className="w-3.5 h-3.5 mr-2" /> Delete
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
          <DataPagination
            currentPage={paginationState.page}
            pageSize={paginationState.size}
            totalCount={Number(contactsQuery.data?.totalCount || 0)}
            totalPages={Number(contactsQuery.data?.totalPages || 0)}
            loading={isFetching}
            onPageChange={(page) => setPagination({ page })}
            onPageSizeChange={(size) => setPagination({ size, page: 1 })}
          />
        </Card>
      </div>

      {/* Add / Edit Dialog */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="rounded-sm shadow-xl max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>
              {editContact ? `Edit — ${editContact.name}` : "Add Contact"}
            </DialogTitle>
          </DialogHeader>
          <form onSubmit={handleSave} className="space-y-4 pt-2">
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2 col-span-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Code
                </Label>
                <Input
                  value={editContact ? form.contactCode || editContact.contactCode || "" : "Generated after save"}
                  readOnly
                  disabled
                  className="rounded-sm h-10 font-mono bg-muted/60 text-muted-foreground"
                />
              </div>
              <div className="space-y-2 col-span-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Name <span className="text-destructive">*</span>
                </Label>
                <Input
                  required
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Full name"
                  className="rounded-sm h-10"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Contact Type
                </Label>
                <select
                  className="w-full h-10 rounded-sm border border-border bg-background px-3 text-sm"
                  value={typeChoice}
                  onChange={(e) => chooseType(e.target.value as TypeChoice)}
                >
                  <option value="client">Client</option>
                  <option value="vendor">Vendor</option>
                  <option value="both">{BOTH_LABEL}</option>
                  <option value="other">Other</option>
                </select>
                {typeChoice === "both" && (
                  <p className="pt-1 text-xs text-muted-foreground">
                    One contact for buying and selling: its customer and vendor ledgers show as one in Accounts › Party Ledger and can be set off.
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Company / Organisation
                </Label>
                <Input
                  value={form.company}
                  onChange={(e) =>
                    setForm({ ...form, company: e.target.value })
                  }
                  placeholder="Optional"
                  className="rounded-sm h-10"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Phone
                </Label>
                <Input
                  type="tel"
                  value={form.phone}
                  inputMode="numeric"
                  maxLength={10}
                  onChange={(e) => setForm({ ...form, phone: e.target.value.replace(/\D/g, "").slice(0, 10) })}
                  placeholder="10-digit phone number"
                  className="rounded-sm h-10 font-mono"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Email
                </Label>
                <Input
                  type="email"
                  value={form.email}
                  onChange={(e) => setForm({ ...form, email: e.target.value })}
                  placeholder="email@example.com"
                  className="rounded-sm h-10"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  WhatsApp Number
                </Label>
                <Input
                  type="tel"
                  value={form.whatsappNumber}
                  inputMode="numeric"
                  maxLength={10}
                  onChange={(e) =>
                    setForm({ ...form, whatsappNumber: e.target.value.replace(/\D/g, "").slice(0, 10) })
                  }
                  placeholder="10-digit WhatsApp number"
                  className="rounded-sm h-10 font-mono"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  GSTIN
                </Label>
                <Input
                  value={form.gstin}
                  onChange={(e) =>
                    setForm({ ...form, gstin: e.target.value.toUpperCase() })
                  }
                  placeholder="GST identification number"
                  className="rounded-sm h-10 font-mono uppercase"
                />
              </div>
              <div className="space-y-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  GST State Code
                </Label>
                <Input
                  value={form.stateCode}
                  maxLength={2}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      stateCode: e.target.value.replace(/\D/g, "").slice(0, 2),
                    })
                  }
                  placeholder="33"
                  className="rounded-sm h-10 font-mono"
                />
              </div>
              <div className="space-y-2 col-span-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Address
                </Label>
                <Input
                  value={form.address}
                  onChange={(e) =>
                    setForm({ ...form, address: e.target.value })
                  }
                  placeholder="Street, City, State"
                  className="rounded-sm h-10"
                />
              </div>
              <div className="space-y-2 col-span-2">
                <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                  Notes
                </Label>
                <Textarea
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  placeholder="Any additional notes…"
                  className="rounded-sm min-h-[64px]"
                />
              </div>
              {becomingBoth && (
                <div className="col-span-2 space-y-2 rounded-sm border border-violet-200 bg-violet-50/50 p-3">
                  <Label className="text-xs uppercase tracking-wider text-muted-foreground">
                    Merge an existing {otherRoleLabel} contact
                  </Label>
                  <p className="text-xs text-muted-foreground">
                    If this party was also entered separately as a {otherRoleLabel}, pick that contact: its documents, payments and
                    ledger move to this contact and it is removed, leaving one ledger.
                  </p>
                  <select
                    className="w-full h-10 rounded-sm border border-border bg-background px-3 text-sm"
                    value={mergeWithId ?? ""}
                    disabled={mergeCandidatesQuery.isLoading}
                    onChange={(e) => {
                      setMergeWithId(e.target.value ? Number(e.target.value) : null);
                      setMergeConfirmed(false);
                    }}
                  >
                    <option value="">No separate {otherRoleLabel} contact – just mark as {BOTH_LABEL}</option>
                    {mergeCandidates.map((row) => (
                      <option key={row.id} value={row.id}>
                        {row.contactCode} · {row.name}
                        {row.phone ? ` · ${row.phone}` : ""}
                        {row.reason ? `  (suggested: ${row.reason.toLowerCase()})` : ""}
                      </option>
                    ))}
                  </select>
                  {mergeCandidatesQuery.isError && (
                    <p className="text-xs text-destructive">{(mergeCandidatesQuery.error as Error).message}</p>
                  )}
                  {merging && mergePreviewQuery.isLoading && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="h-3 w-3 animate-spin" /> Checking what will move…</p>
                  )}
                  {merging && mergePreviewQuery.isError && (
                    <p className="text-xs text-destructive">{(mergePreviewQuery.error as Error).message}</p>
                  )}
                  {mergePreview && (
                    <div className="space-y-1.5 text-xs">
                      {mergePreview.errors.map((error) => (
                        <p key={error} className="text-destructive">{error}</p>
                      ))}
                      {!mergePreview.errors.length && mergePreview.remove && (
                        <>
                          <p className="text-foreground">
                            <b>{mergePreview.remove.contactCode} {mergePreview.remove.name}</b> will be merged into{" "}
                            <b>{editContact?.contactCode} {form.name}</b> and removed.
                            {mergePreview.summary.length ? ` Moves ${mergePreview.summary.join(", ")}.` : " It has no documents to move."}
                            {mergePreview.fill.length ? ` Copies its ${mergePreview.fill.join(", ")}.` : ""}
                          </p>
                          <p className="text-muted-foreground">Amounts and journals are not changed, only which contact they belong to.</p>
                          {mergePreview.warnings.map((warning) => (
                            <p key={warning} className="text-amber-700">{warning}</p>
                          ))}
                          <label className="flex items-start gap-2 pt-1">
                            <input type="checkbox" className="mt-0.5" checked={mergeConfirmed} onChange={(e) => setMergeConfirmed(e.target.checked)} />
                            <span className="text-foreground">These are the same party – merge them into one {BOTH_LABEL} contact.</span>
                          </label>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
            <DialogFooter className="pt-1">
              <Button
                variant="outline"
                type="button"
                className="rounded-sm"
                onClick={() => setDialogOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                className="rounded-sm"
                disabled={createContact.isPending || updateContact.isPending || (merging && mergeBlocked)}
              >
                {createContact.isPending || updateContact.isPending
                  ? merging ? "Merging..." : "Saving..."
                  : editContact
                    ? merging ? "Merge & Update" : "Update Contact"
                    : "Add Contact"}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Delete Confirm */}
      <Dialog
        open={deleteId != null}
        onOpenChange={(o) => {
          if (!o) setDeleteId(null);
        }}
      >
        <DialogContent className="rounded-sm shadow-xl max-w-sm">
          <DialogHeader>
            <DialogTitle>Delete contact?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground pt-1">
            This will permanently remove the contact from the directory.
          </p>
          <DialogFooter className="pt-4">
            <Button
              variant="outline"
              className="rounded-sm"
              onClick={() => setDeleteId(null)}
            >
              Cancel
            </Button>
            <Button
              variant="destructive"
              className="rounded-sm"
              onClick={handleDelete}
              disabled={deleteContact.isPending}
            >
              {deleteContact.isPending ? "Deleting..." : "Delete"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Import Contacts Modal */}
      <Dialog
        open={importDialogOpen}
        onOpenChange={(open) => {
          if (!open && !importing) {
            setImportDialogOpen(false);
            setImportRows([]);
            setImportFileName("");
            setImportError("");
            if (fileInputRef.current) fileInputRef.current.value = "";
          }
        }}
      >
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle>Import Contacts</DialogTitle>
          </DialogHeader>
          <div className="space-y-4">
            <div className="flex flex-col gap-3 rounded-md border p-4 sm:flex-row sm:items-center sm:justify-between bg-card">
              <div>
                <p className="text-sm font-medium text-foreground">Download template</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Use the exact headers. Contact type can be Client, Vendor, or Other.
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                disabled={importing}
                onClick={() => void downloadTemplate()}
                className="shrink-0 border-primary/40 hover:border-primary hover:bg-primary/5 text-foreground"
              >
                <Download className="mr-2 h-4 w-4" /> Download Template
              </Button>
            </div>

            <div className="rounded-md border p-4 bg-card">
              <Label className="text-sm font-medium text-foreground">Upload .xlsx file</Label>
              <Input
                ref={fileInputRef}
                className="mt-2 cursor-pointer"
                type="file"
                accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                disabled={importing}
                onChange={(e) => void parseImportFile(e.target.files?.[0])}
              />
              {importFileName && (
                <p className="mt-2 text-xs text-muted-foreground">
                  {importFileName} &mdash;{" "}
                  <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                    {importRows.length} row(s) ready to import
                  </span>
                </p>
              )}
              {importError && (
                <div className="mt-2 rounded border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive">
                  {importError}
                </div>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={importing}
              onClick={() => setImportDialogOpen(false)}
            >
              Cancel
            </Button>
            <Button
              disabled={importing || !importRows.length}
              onClick={() => void submitImport()}
              className="bg-primary text-primary-foreground hover:bg-primary/90"
            >
              {importing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
              {importing ? "Importing..." : "Import"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Shell>
  );
}
