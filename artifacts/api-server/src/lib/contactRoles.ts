import { contactsTable, eq, or } from "@workspace/db";

// Contacts acting as clients (customers) or vendors. A contact marked as both
// (dualRole) is listed in either role.
export const contactRole = (role: "client" | "vendor") =>
  or(eq(contactsTable.type, role), eq(contactsTable.dualRole as any, true));
export const hasContactRole = (contact: any, role: "client" | "vendor") =>
  String(contact?.type || "").toLowerCase() === role || contact?.dualRole === true;
