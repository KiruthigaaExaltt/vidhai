import { useLocation } from "wouter";
import { useLogout } from "@workspace/api-client-react";
import {
  Bell,
  ChevronDown,
  Download,
  History,
  LogOut,
  Menu,
  RefreshCw,
  Trash2,
  UserCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { deletionApi } from "@/components/DeleteDocumentDialog";
import { useAuth } from "@/lib/auth";
import { usePwa } from "@/pwa/PwaProvider";
import { useNotifications } from "@/notifications/NotificationProvider";
import { apiAssetUrl } from "@/lib/apiAssetUrl";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export function TopHeader({
  onOpenNavigation,
}: {
  onOpenNavigation: () => void;
}) {
  const [, navigate] = useLocation();
  const { user, logout: clearUser, can, isSuperAdmin, permissions } = useAuth();
  const canViewAuditLogs = isSuperAdmin || can("settings.audit_logs.view");
  // Deletion requests: shown to anyone who can request or approve a delete
  // of a posted document; the badge counts requests waiting for this user.
  const canApproveDeletes = isSuperAdmin || permissions.some((key) => key.endsWith(".delete_approve"));
  const [pendingDeletes, setPendingDeletes] = useState(0);
  useEffect(() => {
    if (!canApproveDeletes) return;
    let active = true;
    const refresh = () =>
      deletionApi("?status=Pending%20Approval")
        .then((rows: any[]) => active && setPendingDeletes(rows.filter((row) => row.canApprove).length))
        .catch(() => undefined);
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    return () => { active = false; window.clearInterval(timer); };
  }, [canApproveDeletes]);
  const logoutMutation = useLogout();
  const pwa = usePwa();
  const { unreadCount } = useNotifications();

  const handleLogout = async () => {
    try {
      await logoutMutation.mutateAsync();
    } catch (error) {
      console.error(error);
    } finally {
      clearUser();
      navigate("/login");
    }
  };

  const initial = user?.displayName?.trim().charAt(0).toUpperCase() || "U";

  return (
    <header className="sticky top-0 z-40 flex h-16 shrink-0 items-center justify-between border-b bg-card px-3 backdrop-blur sm:px-6 lg:h-[72px] lg:justify-end">
      <button
        type="button"
        onClick={onOpenNavigation}
        className="inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:hidden"
        aria-label="Open navigation"
      >
        <Menu className="h-5 w-5" />
      </button>
      {canApproveDeletes && (
        <button
          type="button"
          onClick={() => navigate("/deletion-requests")}
          className={`relative ml-auto lg:ml-0 inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
          aria-label={pendingDeletes ? `${pendingDeletes} deletion requests awaiting approval` : "Deletion requests"}
          title="Deletion requests"
        >
          <Trash2 className="h-5 w-5" />
          {pendingDeletes > 0 && (
            <span className="absolute right-0.5 top-0.5 min-w-5 rounded-full bg-destructive px-1 text-center text-[10px] font-bold leading-5 text-destructive-foreground">
              {pendingDeletes > 99 ? "99+" : pendingDeletes}
            </span>
          )}
        </button>
      )}
      {canViewAuditLogs && (
        <button
          type="button"
          onClick={() => navigate("/audit-logs")}
          className={`${canApproveDeletes ? "" : "ml-auto"} inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:ml-0`}
          aria-label="Audit logs"
          title="Audit logs"
        >
          <History className="h-5 w-5" />
        </button>
      )}
      <button
        type="button"
        onClick={() => navigate("/notifications")}
        className={`relative mr-1 ${canViewAuditLogs || canApproveDeletes ? "" : "ml-auto"} inline-flex h-11 w-11 items-center justify-center rounded-md hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:ml-0`}
        aria-label={
          unreadCount ? `${unreadCount} unread notifications` : "Notifications"
        }
      >
        <Bell className="h-5 w-5" />
        {unreadCount > 0 && (
          <span className="absolute right-0.5 top-0.5 min-w-5 rounded-full bg-destructive px-1 text-center text-[10px] font-bold leading-5 text-destructive-foreground">
            {unreadCount > 99 ? "99+" : unreadCount}
          </span>
        )}
      </button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="flex items-center gap-3 rounded-lg px-2 py-1.5 text-left outline-none transition-colors hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <span className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-full bg-primary text-sm font-semibold text-primary-foreground">
              {(user as any)?.avatarUrl ? (
                <img
                  src={apiAssetUrl((user as any).avatarUrl)}
                  alt=""
                  className="h-full w-full object-cover"
                />
              ) : (
                initial
              )}
            </span>
            <span className="hidden min-w-0 flex-col sm:flex">
              <span className="max-w-40 truncate text-sm font-medium leading-tight">
                {user?.displayName || "User"}
              </span>
              <span className="text-xs capitalize text-muted-foreground">
                {user?.role}
              </span>
            </span>
            <ChevronDown className="h-4 w-4 text-muted-foreground" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuLabel className="font-normal">
            <div className="flex flex-col">
              <span className="font-medium">{user?.displayName || "User"}</span>
              <span className="text-xs capitalize text-muted-foreground">
                {user?.role}
              </span>
            </div>
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => navigate("/profile")}>
            <UserCircle />
            Profile
          </DropdownMenuItem>
          {!pwa.standalone && (
            <DropdownMenuItem
              disabled={!pwa.installAvailable && !pwa.iosInstallAvailable}
              onSelect={() => void pwa.install()}
            >
              <Download />
              Install App
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            disabled={pwa.updating}
            className={
              pwa.updateAvailable
                ? "bg-primary text-primary-foreground font-medium focus:bg-primary/90 focus:text-primary-foreground"
                : ""
            }
            onSelect={() =>
              void (pwa.updateAvailable
                ? pwa.applyUpdate()
                : pwa.checkForUpdates())
            }
          >
            <RefreshCw className={pwa.updating ? "animate-spin" : ""} />
            {pwa.updating ? "Updating…" : "Update App"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void handleLogout()}>
            <LogOut />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}
