import { create } from 'zustand';
import { useSocketStore } from '@/stores/useSocketStore';
import type { LegacyNotification } from '@pagespace/lib/notifications/types';
import { patch, del, fetchWithAuth } from '@/lib/auth/auth-fetch';

// Use LegacyNotification type for backward compatibility
type Notification = LegacyNotification & {
  title: string;
  message: string;
}

interface NotificationStore {
  notifications: Notification[];
  unreadCount: number;
  isLoading: boolean;
  isDropdownOpen: boolean;
  /** True once unreadCount has been populated from the server at least once. Distinguishes "truth is 0" from "truth not yet loaded" for consumers (e.g. the iOS badge projection) that must not act on the default 0 before a real fetch resolves. */
  hasHydrated: boolean;

  setNotifications: (notifications: Notification[]) => void;
  setUnreadCount: (count: number) => void;
  setIsLoading: (loading: boolean) => void;
  setIsDropdownOpen: (open: boolean) => void;
  
  addNotification: (notification: Notification) => void;
  markAsRead: (notificationId: string) => void;
  markAllAsRead: () => void;
  removeNotification: (notificationId: string) => void;
  updateNotification: (id: string, updates: Partial<Notification>) => void;
  
  fetchNotifications: () => Promise<void>;
  handleNotificationRead: (notificationId: string) => Promise<void>;
  handleMarkAllAsRead: () => Promise<void>;
  handleDeleteNotification: (notificationId: string) => Promise<void>;
  
  initializeSocketListeners: () => void;
  cleanupSocketListeners: () => void;
}

/** One handler for on and off: `off` with no handler would also remove every other listener's. */
const onNewNotification = (notification: Notification) => useNotificationStore.getState().addNotification(notification);

export const useNotificationStore = create<NotificationStore>((set, get) => ({
  notifications: [],
  unreadCount: 0,
  isLoading: false,
  isDropdownOpen: false,
  hasHydrated: false,

  setNotifications: (notifications) => set({ notifications }),
  setUnreadCount: (count) => set({ unreadCount: count }),
  setIsLoading: (loading) => set({ isLoading: loading }),
  setIsDropdownOpen: (open) => set({ isDropdownOpen: open }),
  
  addNotification: (notification) => set((state) => {
    // Check if we already have a notification for the same conversation
    if (notification.type === 'NEW_DIRECT_MESSAGE' &&
        notification.metadata &&
        typeof notification.metadata === 'object' &&
        'conversationId' in notification.metadata) {

      const conversationId = notification.metadata.conversationId;
      const existingIndex = state.notifications.findIndex(n =>
        n.type === 'NEW_DIRECT_MESSAGE' &&
        !n.isRead &&
        n.metadata &&
        typeof n.metadata === 'object' &&
        'conversationId' in n.metadata &&
        n.metadata.conversationId === conversationId
      );

      if (existingIndex !== -1) {
        // Update existing notification
        const updatedNotifications = [...state.notifications];
        updatedNotifications[existingIndex] = {
          ...updatedNotifications[existingIndex],
          message: notification.message,
          createdAt: notification.createdAt,
        };

        // Sort by createdAt to bring updated notification to top
        updatedNotifications.sort((a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
        );

        return {
          notifications: updatedNotifications,
          unreadCount: state.unreadCount, // Count stays the same
        };
      }
    }

    // Add new notification if not updating existing
    return {
      notifications: [notification, ...state.notifications],
      unreadCount: state.unreadCount + (notification.isRead ? 0 : 1),
    };
  }),
  
  markAsRead: (notificationId) => set((state) => {
    const existing = state.notifications.find((n) => n.id === notificationId);
    if (!existing || existing.isRead) return state;
    return {
      notifications: state.notifications.map(n =>
        n.id === notificationId ? { ...n, isRead: true, readAt: new Date() } : n
      ),
      unreadCount: Math.max(0, state.unreadCount - 1),
    };
  }),
  
  markAllAsRead: () => set((state) => ({
    notifications: state.notifications.map(n => ({ ...n, isRead: true, readAt: new Date() })),
    unreadCount: 0,
  })),
  
  updateNotification: (id, updates) => set((state) => {
    const existing = state.notifications.find((n) => n.id === id);
    const becomesRead = existing && !existing.isRead && updates.isRead === true;
    return {
      notifications: state.notifications.map((n) => (n.id === id ? { ...n, ...updates } : n)),
      unreadCount: becomesRead ? Math.max(0, state.unreadCount - 1) : state.unreadCount,
    };
  }),

  removeNotification: (notificationId) => set((state) => {
    const notification = state.notifications.find(n => n.id === notificationId);
    return {
      notifications: state.notifications.filter(n => n.id !== notificationId),
      unreadCount: notification && !notification.isRead 
        ? Math.max(0, state.unreadCount - 1) 
        : state.unreadCount,
    };
  }),
  
  fetchNotifications: async () => {
    const { setIsLoading, setNotifications, setUnreadCount } = get();
    setIsLoading(true);

    try {
      const response = await fetchWithAuth('/api/notifications');

      if (response.ok) {
        const data = await response.json();
        setNotifications(data.notifications || []);
        setUnreadCount(data.unreadCount || 0);
        set({ hasHydrated: true });
      }
    } catch (error) {
      console.error('Failed to fetch notifications:', error);
    } finally {
      setIsLoading(false);
    }
  },
  
  handleNotificationRead: async (notificationId) => {
    const { markAsRead } = get();

    try {
      await patch(`/api/notifications/${notificationId}/read`);
      markAsRead(notificationId);
    } catch (error) {
      console.error('Failed to mark notification as read:', error);
    }
  },
  
  handleMarkAllAsRead: async () => {
    const { markAllAsRead } = get();

    try {
      await patch('/api/notifications/read-all');
      markAllAsRead();
    } catch (error) {
      console.error('Failed to mark all notifications as read:', error);
    }
  },
  
  handleDeleteNotification: async (notificationId) => {
    const { removeNotification } = get();

    try {
      await del(`/api/notifications/${notificationId}`);
      removeNotification(notificationId);
    } catch (error) {
      console.error('Failed to delete notification:', error);
    }
  },
  
  initializeSocketListeners: () => {
    const socket = useSocketStore.getState().getSocket();
    if (!socket) return;

    socket.on('notification:new', onNewNotification);
  },
  
  cleanupSocketListeners: () => {
    const socket = useSocketStore.getState().getSocket();
    if (!socket) return;

    socket.off('notification:new', onNewNotification);
  },
}));

/**
 * Refetches notifications when a "mark as read" API response (channel read,
 * DM GET/PATCH) reports it actually cleared some — keeps the bell/dropdown in
 * sync without every read-path re-deriving this same threshold check.
 */
export function refetchNotificationsIfMarkedRead(notificationsMarkedRead: number | undefined): void {
  if (notificationsMarkedRead && notificationsMarkedRead > 0) {
    void useNotificationStore.getState().fetchNotifications();
  }
}