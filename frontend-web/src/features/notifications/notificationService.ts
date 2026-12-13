import { ApiClient } from "../../core/api/apiClient";
import { apiEndpoints } from "../../core/api/endpoints";
import { runtimeConfig } from "../../app/configuration/runtimeConfig";
import { demoNotifications } from "../demo/demoData";
import type { AppNotification, Priority } from "../../shared/types/domain";

interface BroadcastNotificationDto {
  id: string;
  type: string;
  title: string;
  body: string;
  priority: string;
  state: string;
  createdAt: string | null;
}

interface NotificationRecordDto {
  id: string;
  notificationType: string;
  category?: string;
  title: string;
  body: string;
  priority: string;
  readAt?: string | null;
  actionUrl?: string;
  createdAt: string | null;
}

/** Records (§30 event notifications — PM reminders, work-order alerts) are
 * addressed by a prefixed id so read receipts go to the right endpoint. */
const RECORD_PREFIX = "rec:";

const normalizePriority = (priority: string): Priority => {
  const value = (priority || "").toLowerCase();
  if (value === "urgent") return "critical";
  if (value === "critical" || value === "high" || value === "low") return value;
  return "normal";
};

const normalizeType = (type: string): AppNotification["type"] => {
  const value = type.toLowerCase();
  if (value.includes("task")) return "task";
  if (value.includes("project")) return "project";
  if (value.includes("security") || value.includes("auth")) return "security";
  if (value.includes("insight") || value.includes("ai")) return "insight";
  return "system";
};

const mapBroadcast = (notification: BroadcastNotificationDto): AppNotification => ({
  id: notification.id,
  title: notification.title,
  body: notification.body,
  type: normalizeType(notification.type),
  priority: normalizePriority(notification.priority),
  createdAt: notification.createdAt ?? "",
  read: notification.state.toUpperCase() !== "UNREAD",
});

const formatWhen = (iso: string | null): string => {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("fa-IR-u-ca-persian", { dateStyle: "medium", timeStyle: "short" }).format(date);
  } catch {
    return iso;
  }
};

const mapRecord = (notification: NotificationRecordDto): AppNotification => ({
  id: `${RECORD_PREFIX}${notification.id}`,
  title: notification.title,
  body: notification.body,
  type: normalizeType(notification.notificationType || ""),
  priority: normalizePriority(notification.priority),
  createdAt: formatWhen(notification.createdAt),
  sortKey: notification.createdAt ?? "",
  read: Boolean(notification.readAt),
  actionUrl: notification.actionUrl || undefined,
  actionLabel: notification.actionUrl ? "مشاهده" : undefined,
});

const readTarget = (notificationId: string): string =>
  notificationId.startsWith(RECORD_PREFIX)
    ? apiEndpoints.notifications.read(notificationId.slice(RECORD_PREFIX.length))
    : apiEndpoints.notifications.broadcastRead(notificationId);

export interface NotificationService {
  list: (signal?: AbortSignal) => Promise<AppNotification[]>;
  markRead: (notificationId: string, signal?: AbortSignal) => Promise<void>;
  markAllRead: (notifications: AppNotification[], signal?: AbortSignal) => Promise<void>;
}

export const createNotificationService = (api: ApiClient): NotificationService => ({
  list: async (signal) => {
    if (runtimeConfig.demoMode) return [...demoNotifications];
    const [broadcasts, records] = await Promise.all([
      api.get<BroadcastNotificationDto[]>(apiEndpoints.notifications.broadcasts, { signal }),
      // Event notifications (PM reminders, work-order alerts). Optional: an
      // older backend or a failure here must not hide the broadcasts.
      api
        .get<NotificationRecordDto[]>(apiEndpoints.notifications.list, { signal, query: { limit: "100" } })
        .catch(() => [] as NotificationRecordDto[]),
    ]);
    return [...broadcasts.map(mapBroadcast), ...(Array.isArray(records) ? records : []).map(mapRecord)].sort(
      (a, b) => (b.sortKey ?? b.createdAt ?? "").localeCompare(a.sortKey ?? a.createdAt ?? ""),
    );
  },
  markRead: async (notificationId, signal) => {
    if (!runtimeConfig.demoMode) {
      await api.post(readTarget(notificationId), undefined, { signal, retry: 0 });
    }
  },
  markAllRead: async (notifications, signal) => {
    if (!runtimeConfig.demoMode) {
      await Promise.all(
        notifications.filter((notification) => !notification.read).map((notification) =>
          api.post(readTarget(notification.id), undefined, { signal, retry: 0 }),
        ),
      );
    }
  },
});
