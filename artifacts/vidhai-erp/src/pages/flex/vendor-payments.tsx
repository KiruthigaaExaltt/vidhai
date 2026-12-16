import { responseError } from "@/lib/errorMessage";
import { FLEX_TEXT } from "./flexText";
import { useFlexMasterData } from "./flexData";
import { useMemo, useState } from "react";
import { DataPagination } from "@/components/ui/data-pagination";
import { useClientPagination } from "@/hooks/use-client-pagination";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Shell } from "@/components/layout/Shell";
import { FlexTabs } from "./FlexTabs";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Plus, Search, Paperclip, X } from "lucide-react";
import { toast } from "sonner";
import { AttachmentActions, AttachmentField, type AttachmentUpload } from "@/components/AttachmentField";
import { BankChargesAccountSelect, chargeAccountError, chargesPaidFrom } from "@/pages/accounts/ChargeAccountSelect";

const BASE = import.meta.env.BASE_URL.replace(/\/$/, "");

export interface OutstandingBillItem {
  id: number;
  vendorId: string;
  vendor: string;
  billNumber: string;
  invoiceReference?: string;
  date: string;
  dueDate: string;
  poReference: string;
  grnReference: string;
  amount: number;
  paid: number;
  adjusted: number;
  outstanding: number;
  status?: string;
  paymentMode?: string;
}

async function fetchOutstandingBills(): Promise<OutstandingBillItem[]> {
  try {
    const res = await fetch(
      `${BASE}/api/flex/vendor-payments/outstanding-bills`,
      {
        credentials: "include",
      },
    );
    if (!res.ok) throw await responseError(res, "Unable to load purchase records");
    if (res.ok) {
      const data = await res.json();
      return (data || []).map((p: any) => ({
        id: p.id,
        vendorId: p.vendorId || "",
        vendor: p.vendorName,
        billNumber: p.billNumber,
        invoiceReference: p.billNumber,
        date: p.billDate,
        dueDate: p.dueDate || "",
        poReference: p.poReference || "",
        grnReference: p.grnReference || "",
        amount: Number(p.amount || 0),
        paid: Number(p.paidAmount || 0),
        adjusted: Number(p.adjustedAmount || 0),
        outstanding: Number(p.outstanding || 0),
        status: p.status,
        paymentMode: p.paymentMode,
      }));
    }
  } catch (error) { throw error; }
  return [];
}

// Active Chart of Accounts accounts for the payment and its bank charges.
async function fetchPaymentAccounts() {
  const res = await fetch(`${BASE}/api/flex/vendor-payments/accounts`, { credentials: "include" });
  if (!res.ok) throw await responseError(res, "Unable to load accounts");
  return (await res.json()) as any[];
}

async function createVendorPayment(payload: any) {
  const res = await fetch(`${BASE}/api/flex/vendor-payments`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || FLEX_TEXT.failedToRecordPayment);
  }
  return res.json();
}

export default function VendorPayments() {
  const queryClient = useQueryClient();
  const { data: bills = [] } = useQuery({
    queryKey: ["get", "/api/flex/vendor-payments/outstanding-bills"],
    queryFn: fetchOutstandingBills,
  });

  const { data: paymentAccounts = [] } = useQuery({
    queryKey: ["get", "/api/flex/vendor-payments/accounts"],
    queryFn: fetchPaymentAccounts,
  });
  // Bank/cash accounts first, then the rest, by code.
  const sortedPaymentAccounts = useMemo(
    () => [...paymentAccounts].sort((a, b) => Number(b.isBankCash === true) - Number(a.isBankCash === true) || String(a.accountCode).localeCompare(String(b.accountCode))),
    [paymentAccounts],
  );

  const { data: masterData } = useFlexMasterData();
  const vendorsList = masterData?.vendors ?? [];

  const [selectedVendor, setSelectedVendor] = useState("All");
  const [statusFilter, setStatusFilter] = useState("All");
  const [dueFilter, setDueFilter] = useState("All");
  const [invoiceSearch, setInvoiceSearch] = useState("");
  const [fromDate, setFromDate] = useState("");
  const [toDate, setToDate] = useState("");
  const [isAddOpen, setIsAddOpen] = useState(false);

  // Form State
  const [vendor, setVendor] = useState("");
  // Holds the selected AP bill id: bill numbers can repeat across vendors.
  const [outstandingBill, setOutstandingBill] = useState("");
  const [paymentDate, setPaymentDate] = useState(
    new Date().toISOString().split("T")[0],
  );
  const [amount, setAmount] = useState("");
  const [paymentMode, setPaymentMode] = useState("Bank Transfer");
  // The Chart of Accounts account the payment leaves from.
  const [settlementAccountId, setSettlementAccountId] = useState("");
  const [bankCharges, setBankCharges] = useState("");
  // Where the bank charges are paid from; empty = the payment account.
  const [chargesAccountId, setChargesAccountId] = useState("");
  const [transactionFees, setTransactionFees] = useState("");
  const [transactionRef, setTransactionRef] = useState("");
  const [notes, setNotes] = useState("");
  const [attachment, setAttachment] = useState<AttachmentUpload>(undefined);
  const [modeFilter, setModeFilter] = useState("");

  const createMutation = useMutation({
    mutationFn: createVendorPayment,
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["get", "/api/flex/vendor-payments"],
      });
      queryClient.invalidateQueries({
        queryKey: ["get", "/api/flex/vendor-payments/outstanding-bills"],
      });
      queryClient.invalidateQueries({
        queryKey: ["get", "/api/flex/dashboard"],
      });
      toast.success(FLEX_TEXT.paymentRecordedAgainstBill);
      setIsAddOpen(false);
      resetForm();
    },
    onError: (err: any) => {
      toast.error(err.message || FLEX_TEXT.failedToRecordPayment);
    },
  });

  const resetForm = () => {
    setVendor("");
    setOutstandingBill("");
    setAmount("");
    setBankCharges("");
    setChargesAccountId("");
    setTransactionFees("");
    setTransactionRef("");
    setNotes("");
    setAttachment(undefined);
  };

  const filtered = useMemo(() => {
    return bills.filter((b) => {
      const today = new Date().toISOString().slice(0, 10);
      const isOverdue = b.outstanding > 0 && b.dueDate < today;
      return (
        (selectedVendor === "All" || b.vendor === selectedVendor) &&
        (statusFilter === "All" || b.status === statusFilter) &&
        (dueFilter === "All" ||
          (dueFilter === "Overdue" ? isOverdue : !isOverdue)) &&
        (!invoiceSearch.trim() ||
          b.billNumber
            .toLowerCase()
            .includes(invoiceSearch.trim().toLowerCase())) &&
        (!fromDate || b.date >= fromDate) &&
        (!toDate || b.date <= toDate)
      );
    });
  }, [
    bills,
    selectedVendor,
    statusFilter,
    dueFilter,
    invoiceSearch,
    fromDate,
    toDate,
  ]);
  const billPagination = useClientPagination(
    filtered,
    `${selectedVendor}|${statusFilter}|${dueFilter}|${invoiceSearch}|${fromDate}|${toDate}`,
  );

  const handleRecordPayment = (e: React.FormEvent) => {
    e.preventDefault();
    const bill = bills.find((item) => String(item.id) === outstandingBill);
    const paymentAmount = Number(amount);
    if (
      !bill ||
      !vendor ||
      !settlementAccountId ||
      paymentAmount <= 0 ||
      paymentAmount > bill.outstanding
    ) {
      toast.error(
        "Select an outstanding bill, bank/cash account and valid payment amount",
      );
      return;
    }
    const charges = Number(bankCharges || 0);
    const fees = Number(transactionFees || 0);
    if (!Number.isFinite(charges) || charges < 0 || !Number.isFinite(fees) || fees < 0) {
      toast.error("Bank charges and transaction fees must be zero or more");
      return;
    }
    const chargesFrom = chargesPaidFrom(chargesAccountId, settlementAccountId);
    const chargesError = chargeAccountError("Bank Charges Account", charges, chargesFrom);
    if (chargesError) {
      toast.error(chargesError);
      return;
    }
    const account = paymentAccounts.find((item) => String(item.id) === settlementAccountId);
    createMutation.mutate({
      vendorName: bill.vendor || vendor,
      invoiceReference: bill.billNumber,
      payableId: bill.id,
      amount: parseFloat(amount) || 0,
      paymentMode,
      paymentDate,
      notes,
      transactionReference: transactionRef,
      settlementAccountId: Number(settlementAccountId),
      bankAccount: account ? `${account.accountName} (${account.accountCode})` : "",
      // Charges and fees leave the account(s) on their own lines; the bill is
      // settled by the amount only.
      bankCharges: charges,
      chargesPaidFromAccountId: charges > 0 ? Number(chargesFrom) : null,
      transactionFees: fees,
      attachment,
    });
  };

  const paymentModeOptions = [
    { label: FLEX_TEXT.bankTransfer, value: "Bank Transfer" },
    { label: FLEX_TEXT.cash, value: "Cash" },
    { label: FLEX_TEXT.cheque, value: "Cheque" },
    { label: FLEX_TEXT.upi, value: "UPI" },
    { label: FLEX_TEXT.neftRtgs, value: "NEFT/RTGS" },
  ];

  const filteredModes = paymentModeOptions.filter((m) =>
    m.label.toLowerCase().includes(modeFilter.toLowerCase()),
  );

  const vendorBills = useMemo(() => {
    const selectedName = vendor.trim().toLowerCase();
    return bills.filter(
      (bill) =>
        bill.outstanding > 0 &&
        (!selectedName || bill.vendor.trim().toLowerCase() === selectedName),
    );
  }, [bills, vendor]);

  return (
    <Shell>
      <div className="w-full space-y-5 p-6">
        <FlexTabs />

        {/* Title Header Row */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-foreground">
              {FLEX_TEXT.vendorPayments}
            </h1>
          </div>

          <div>
            <Button
              size="sm"
              className="bg-primary hover:bg-primary/90 text-primary-foreground font-semibold px-4 py-2.5 rounded-xl gap-2 shadow-xs"
              onClick={() => setIsAddOpen(true)}
            >
              <Plus className="w-4 h-4" /> {FLEX_TEXT.recordPayment}
            </Button>
          </div>
        </div>

        {/* Filter by Vendor */}
        <div className="space-y-1 max-w-xs">
          <div className="text-xs text-muted-foreground font-medium">
            {FLEX_TEXT.filterByVendor}
          </div>
          <Select value={selectedVendor} onValueChange={setSelectedVendor}>
            <SelectTrigger className="bg-background text-xs h-10 rounded-xl border-border shadow-2xs">
              <SelectValue placeholder={FLEX_TEXT.allVendors} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="All">{FLEX_TEXT.allVendors}</SelectItem>
              {vendorsList.map((v: any) => (
                <SelectItem key={v.id} value={v.name}>
                  {v.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Input
            placeholder="Invoice number"
            value={invoiceSearch}
            onChange={(event) => setInvoiceSearch(event.target.value)}
            className="h-10 text-xs"
          />
          <Input
            type="date"
            value={fromDate}
            onChange={(event) => setFromDate(event.target.value)}
            className="h-10 text-xs"
          />
          <Input
            type="date"
            value={toDate}
            onChange={(event) => setToDate(event.target.value)}
            className="h-10 text-xs"
          />
          <Select value={statusFilter} onValueChange={setStatusFilter}>
            <SelectTrigger className="h-10 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {["All", "Pending", "Partial", "Paid", "Overdue"].map((value) => (
                <SelectItem key={value} value={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Select value={dueFilter} onValueChange={setDueFilter}>
            <SelectTrigger className="h-10 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="All">All due dates</SelectItem>
              <SelectItem value="Due">Due</SelectItem>
              <SelectItem value="Overdue">Overdue</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Data Table Card Container */}
        <Card className="rounded-2xl border border-border bg-card shadow-2xs overflow-hidden">
          <div className="px-6 py-4 border-b border-border">
            <h2 className="text-sm font-bold text-foreground">
              {FLEX_TEXT.outstandingBills}
            </h2>
          </div>
          <CardContent className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-border bg-muted/40 text-left text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">
                    <th className="px-6 py-3.5">{FLEX_TEXT.vendorId}</th>
                    <th className="px-6 py-3.5">{FLEX_TEXT.vendor2}</th>
                    <th className="px-6 py-3.5">{FLEX_TEXT.bill}</th>
                    <th className="px-4 py-3.5">PO / GRN</th>
                    <th className="px-4 py-3.5">Invoice / Due</th>
                    <th className="px-6 py-3.5">Bill Amount</th>
                    <th className="px-6 py-3.5">Amount Paid</th>
                    <th className="px-4 py-3.5">Adjustment</th>
                    <th className="px-6 py-3.5">{FLEX_TEXT.outstanding}</th>
                    <th className="px-4 py-3.5">Status</th>
                    <th className="px-4 py-3.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {filtered.length === 0 ? (
                    <tr>
                      <td
                        colSpan={12}
                        className="px-6 py-8 text-center text-muted-foreground text-sm"
                      >
                        {FLEX_TEXT.noOutstandingBillsFound}
                      </td>
                    </tr>
                  ) : (
                    billPagination.paginatedRows.map((b) => (
                      <tr
                        key={b.id}
                        className="hover:bg-muted/40 transition-colors"
                      >
                        <td className="px-6 py-4 text-muted-foreground font-normal">
                          {b.vendorId || "-"}
                        </td>
                        <td className="px-6 py-4 font-bold text-foreground">
                          {b.vendor}
                        </td>
                        <td className="px-6 py-4 font-semibold text-muted-foreground font-mono text-[11px]">
                          {b.billNumber}
                        </td>
                        <td className="px-4 py-4 text-muted-foreground text-[10px]">
                          <div>{b.poReference || "-"}</div>
                          <div>{b.grnReference || "-"}</div>
                        </td>
                        <td className="px-4 py-4 text-muted-foreground text-[10px]">
                          <div>{b.date}</div>
                          <div>{b.dueDate}</div>
                        </td>
                        <td className="px-6 py-4 font-bold text-foreground">
                          ₹ {b.amount.toLocaleString("en-IN")}
                        </td>
                        <td className="px-6 py-4 text-muted-foreground">
                          ₹ {b.paid.toLocaleString("en-IN")}
                        </td>
                        <td className="px-6 py-4 font-bold text-amber-600 dark:text-amber-400">
                          ₹ {b.outstanding.toLocaleString("en-IN")}
                        </td>
                        <td className="px-4 py-4 text-muted-foreground">
                          {b.adjusted.toLocaleString("en-IN")}
                        </td>
                        <td className="px-4 py-4">{b.status}</td>
                        <td className="px-4 py-4 text-right">
                          {b.outstanding > 0 && b.status !== "Paid" && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() => {
                                setVendor(b.vendor);
                                setOutstandingBill(String(b.id));
                                setAmount(String(b.outstanding));
                                setIsAddOpen(true);
                              }}
                            >
                              Record Payment
                            </Button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
              <DataPagination
                currentPage={billPagination.currentPage}
                pageSize={billPagination.pageSize}
                totalCount={billPagination.totalCount}
                onPageChange={billPagination.setCurrentPage}
                onPageSizeChange={billPagination.setPageSize}
              />
            </div>
          </CardContent>
        </Card>

        <RecordedPayments />

        {/* Record Vendor Payment Dialog */}
        <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
          <DialogContent className="max-h-[calc(100svh-1rem)] max-w-md overflow-x-hidden overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-2xl sm:max-h-[92vh] sm:rounded-2xl sm:p-6">
            <form onSubmit={handleRecordPayment}>
              <DialogHeader className="pb-3 border-border">
                <DialogTitle className="flex items-center gap-2.5 text-lg font-bold text-foreground">
                  <span className="text-lg font-bold text-primary leading-none">
                    ₹
                  </span>
                  {FLEX_TEXT.recordVendorPayment}
                </DialogTitle>
              </DialogHeader>

              <div className="space-y-4 py-4 text-xs">
                {/* Vendor */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.vendor}
                  </Label>
                  <Select
                    value={vendor}
                    onValueChange={(value) => {
                      setVendor(value);
                      setOutstandingBill("");
                      setAmount("");
                    }}
                  >
                    <SelectTrigger className="h-10 text-xs bg-background border-border rounded-xl">
                      <SelectValue placeholder={FLEX_TEXT.selectVendor2} />
                    </SelectTrigger>
                    <SelectContent>
                      {vendorsList.map((v: any) => (
                        <SelectItem key={v.id} value={v.name}>
                          {v.id} - {v.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Outstanding bill */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.outstandingBill}
                  </Label>
                  <Select
                    value={outstandingBill}
                    onValueChange={(value) => {
                      setOutstandingBill(value);
                      const bill = bills.find(
                        (item) => String(item.id) === value,
                      );
                      if (bill) {
                        setVendor(bill.vendor || "");
                        setAmount(String(bill.outstanding));
                      }
                    }}
                  >
                    <SelectTrigger className="h-10 text-xs bg-background border-border rounded-xl">
                      <SelectValue placeholder={FLEX_TEXT.selectBill} />
                    </SelectTrigger>
                    <SelectContent>
                      {vendorBills.map((bill) => (
                        <SelectItem key={bill.id} value={String(bill.id)}>
                          {bill.billNumber} ({bill.vendor} - ₹
                          {bill.outstanding.toLocaleString("en-IN")})
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Payment date */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.paymentDate}
                  </Label>
                  <Input
                    type="date"
                    value={paymentDate}
                    onChange={(e) => setPaymentDate(e.target.value)}
                    className="h-10 text-xs border-border rounded-xl cursor-pointer"
                  />
                </div>

                {/* Payment amount */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.paymentAmount}
                  </Label>
                  <Input
                    type="text"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    placeholder="-1"
                    className="h-10 text-xs border-border rounded-xl font-medium"
                  />
                </div>

                {/* Payment mode */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.paymentMode}
                  </Label>
                  <Select value={paymentMode} onValueChange={setPaymentMode}>
                    <SelectTrigger className="h-10 text-xs bg-background border-border focus:border-primary focus:ring-1 focus:ring-primary rounded-xl font-semibold text-foreground">
                      <SelectValue placeholder={FLEX_TEXT.selectPaymentMode} />
                    </SelectTrigger>
                    <SelectContent className="p-1 border border-border shadow-lg rounded-xl">
                      <div
                        className="relative p-1.5 mb-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                        <Input
                          placeholder={FLEX_TEXT.typeToFilter}
                          value={modeFilter}
                          onChange={(e) => setModeFilter(e.target.value)}
                          className="h-8 pl-8 text-xs border-border rounded-lg bg-muted/40"
                          onKeyDown={(e) => e.stopPropagation()}
                        />
                      </div>
                      {filteredModes.map((m) => (
                        <SelectItem
                          key={m.value}
                          value={m.value}
                          className="text-xs py-2 rounded-lg cursor-pointer font-medium focus:bg-primary/10 focus:text-primary"
                        >
                          {m.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Bank / Cash account */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.bankCashAccount}
                  </Label>
                  <Select value={settlementAccountId || undefined} onValueChange={setSettlementAccountId}>
                    <SelectTrigger className="h-10 text-xs bg-background border-border rounded-xl">
                      <SelectValue placeholder="Select account" />
                    </SelectTrigger>
                    <SelectContent className="max-h-72">
                      {sortedPaymentAccounts.map((item) => (
                        <SelectItem key={item.id} value={String(item.id)}>
                          {item.accountCode} - {item.accountName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {/* Bank charges and transaction fees: paid on top of the amount */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    Bank Charges (optional)
                  </Label>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={bankCharges}
                    onChange={(e) => setBankCharges(e.target.value)}
                    className="h-10 text-xs border-border rounded-xl"
                  />
                </div>
                <BankChargesAccountSelect
                  coa={paymentAccounts}
                  amount={Number(bankCharges || 0)}
                  value={chargesAccountId}
                  paymentAccountId={settlementAccountId}
                  onChange={setChargesAccountId}
                />
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    Transaction Fees (optional)
                  </Label>
                  <Input
                    type="number"
                    min="0"
                    step="0.01"
                    value={transactionFees}
                    onChange={(e) => setTransactionFees(e.target.value)}
                    className="h-10 text-xs border-border rounded-xl"
                  />
                  <span className="text-xs text-muted-foreground">Paid from the Bank / Cash account; posted to the Transaction Fees ledger.</span>
                </div>

                {/* Transaction reference */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.transactionReference}
                  </Label>
                  <Input
                    placeholder={FLEX_TEXT.upiChequeNeftReference}
                    value={transactionRef}
                    onChange={(e) => setTransactionRef(e.target.value)}
                    className="h-10 text-xs border-border rounded-xl placeholder:text-muted-foreground"
                  />
                </div>

                {/* Notes */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.notes}
                  </Label>
                  <Input
                    placeholder={FLEX_TEXT.optionalPaymentNotes}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    className="h-10 text-xs border-border rounded-xl placeholder:text-muted-foreground"
                  />
                </div>

                {/* Invoice Attachment */}
                <div>
                  <Label className="text-xs font-medium text-muted-foreground mb-1.5 block">
                    {FLEX_TEXT.invoiceAttachment}
                  </Label>
                  <AttachmentField inputId="vendor-payment-file" upload={attachment} onChange={setAttachment} />
                </div>
              </div>

              {/* Footer Actions */}
              <DialogFooter className="pt-3 border-t border-border flex items-center justify-end gap-2.5">
                <Button
                  type="button"
                  variant="outline"
                  className="h-10 px-5 text-xs font-semibold text-foreground bg-background border-border rounded-xl hover:bg-muted"
                  onClick={() => setIsAddOpen(false)}
                >
                  {FLEX_TEXT.cancel}
                </Button>
                <Button
                  type="submit"
                  className="h-10 px-5 text-xs font-semibold text-primary-foreground bg-primary hover:bg-primary/90 rounded-xl shadow-xs"
                >
                  {FLEX_TEXT.recordPayment}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>
      </div>
    </Shell>
  );
}

// Payments already recorded, newest first, with their attachment.
function RecordedPayments() {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);
  const { data, isLoading } = useQuery({
    queryKey: ["get", "/api/flex/vendor-payments", page, pageSize],
    queryFn: async () => {
      const query = new URLSearchParams({ skip: String((page - 1) * pageSize), limit: String(pageSize) });
      const res = await fetch(`${BASE}/api/flex/vendor-payments?${query}`, { credentials: "include" });
      if (!res.ok) throw await responseError(res, "Unable to load vendor payments");
      return res.json() as Promise<{ data: any[]; totalCount: number; totalPages: number }>;
    },
  });
  const rows = data?.data || [];
  return (
    <Card className="border-border shadow-sm">
      <CardContent className="p-0">
        <div className="border-b px-4 py-3 text-sm font-semibold">Recorded payments</div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-muted/40 text-muted-foreground">
              <tr>
                <th className="px-4 py-2.5">Payment</th>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5">Vendor</th>
                <th className="px-4 py-2.5">Bill</th>
                <th className="px-4 py-2.5 text-right">Amount</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5">Attachment</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {isLoading ? (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">Loading…</td></tr>
              ) : !rows.length ? (
                <tr><td colSpan={7} className="px-4 py-8 text-center text-muted-foreground">No payments recorded yet.</td></tr>
              ) : (
                rows.map((payment) => (
                  <tr key={payment.id}>
                    <td className="px-4 py-2.5 font-medium">{payment.paymentNumber}</td>
                    <td className="px-4 py-2.5">{String(payment.paymentDate || "").slice(0, 10)}</td>
                    <td className="px-4 py-2.5">{payment.vendor}</td>
                    <td className="px-4 py-2.5">{payment.invoiceReference}</td>
                    <td className="px-4 py-2.5 text-right">{Number(payment.amount || 0).toLocaleString("en-IN")}</td>
                    <td className="px-4 py-2.5">{payment.status}</td>
                    <td className="px-4 py-2.5">
                      {payment.attachmentUrl || payment.attachmentName ? (
                        <AttachmentActions attachment={{ name: payment.attachmentName, url: payment.attachmentUrl, mimeType: payment.attachmentMimeType }} />
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <DataPagination
          currentPage={page}
          pageSize={pageSize}
          totalCount={Number(data?.totalCount || 0)}
          totalPages={Number(data?.totalPages || 0)}
          onPageChange={setPage}
          onPageSizeChange={(size) => { setPageSize(size); setPage(1); }}
        />
      </CardContent>
    </Card>
  );
}
