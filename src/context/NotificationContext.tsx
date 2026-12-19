import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { DocumentData, QueryDocumentSnapshot } from 'firebase/firestore';
import { useAuth } from './AuthContext';
import type { PersistentNotification } from '../types';
import {
  fetchOlderNotifications,
  fetchUnreadNotificationCount,
  markNotificationReadInFirestore,
  markNotificationsBatchReadInFirestore,
  resolveClientNotificationCollection,
  subscribeToRecentNotifications,
} from '../services/notificationClient';

interface NotificationContextValue {
  notifications: PersistentNotification[];
  unreadCount: number;
  isUnreadCountExact: boolean;
  isLoading: boolean;
  error: string | null;
  hasMore: boolean;
  isLoadingMore: boolean;
  isMarkingAll: boolean;
  markAsRead: (id: string) => Promise<void>;
  markAllAsRead: () => Promise<void>;
  loadMore: () => Promise<void>;
  retry: () => void;
}

const NotificationContext = createContext<NotificationContextValue | undefined>(undefined);

export const NotificationProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, role, companyId, isAuthenticated } = useAuth();
  const recipientUid = user?.authUid || '';
  const collectionPath = useMemo(
    () => (isAuthenticated && recipientUid ? resolveClientNotificationCollection(role, companyId) : null),
    [isAuthenticated, recipientUid, role, companyId]
  );

  const [recentItems, setRecentItems] = useState<PersistentNotification[]>([]);
  const [olderItems, setOlderItems] = useState<PersistentNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [isUnreadCountExact, setIsUnreadCountExact] = useState<boolean>(true);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState<boolean>(false);
  const [isLoadingMore, setIsLoadingMore] = useState<boolean>(false);
  const [isMarkingAll, setIsMarkingAll] = useState<boolean>(false);
  const [retrySeq, setRetrySeq] = useState<number>(0);

  const recentLastDocRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);
  const olderLastDocRef = useRef<QueryDocumentSnapshot<DocumentData> | null>(null);
  const sessionSeqRef = useRef<number>(0);
  const countReqSeqRef = useRef<number>(0);

  const refreshUnreadCount = useCallback(
    (path: string, uid: string, fallbackItems: PersistentNotification[]) => {
      const seq = ++countReqSeqRef.current;
      const localCount = fallbackItems.filter((n) => !n.read).length;
      setUnreadCount(localCount);
      setIsUnreadCountExact(fallbackItems.length < 50);

      void fetchUnreadNotificationCount(path, uid)
        .then((exact) => {
          if (seq === countReqSeqRef.current) {
            setUnreadCount(exact);
            setIsUnreadCountExact(true);
          }
        })
        .catch(() => {
          if (seq === countReqSeqRef.current) {
            setUnreadCount(localCount);
            setIsUnreadCountExact(false);
          }
        });
    },
    []
  );

  useEffect(() => {
    const activeSeq = ++sessionSeqRef.current;
    countReqSeqRef.current += 1;
    recentLastDocRef.current = null;
    olderLastDocRef.current = null;
    setRecentItems([]);
    setOlderItems([]);
    setUnreadCount(0);
    setIsUnreadCountExact(true);
    setHasMore(false);
    setIsLoadingMore(false);
    setError(null);

    if (!collectionPath || !recipientUid) {
      setIsLoading(false);
      return;
    }

    setIsLoading(true);
    const unsubscribe = subscribeToRecentNotifications(
      collectionPath,
      recipientUid,
      ({ items, lastDoc, hasMore: more }) => {
        if (activeSeq !== sessionSeqRef.current) return;
        setRecentItems(items);
        recentLastDocRef.current = lastDoc;
        if (!olderLastDocRef.current) {
          setHasMore(more);
        }
        setIsLoading(false);
        setError(null);
        refreshUnreadCount(collectionPath, recipientUid, items);
      },
      (err) => {
        if (activeSeq !== sessionSeqRef.current) return;
        setIsLoading(false);
        setError(err.message || 'Unable to load notifications.');
      }
    );

    return () => {
      unsubscribe();
    };
  }, [collectionPath, recipientUid, retrySeq, refreshUnreadCount]);

  // Merge recent (live snapshot) and older (cursor-paginated) items without duplicates
  const notifications = useMemo(() => {
    if (olderItems.length === 0) return recentItems;
    const seen = new Set(recentItems.map((n) => n.id));
    const merged = [...recentItems];
    for (const item of olderItems) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }, [recentItems, olderItems]);

  const markAsRead = useCallback(
    async (id: string) => {
      if (!collectionPath || !id) return;
      const target = notifications.find((n) => n.id === id);
      if (target?.read) return;

      await markNotificationReadInFirestore(collectionPath, id);
      const nowIso = new Date().toISOString();
      setOlderItems((prev) =>
        prev.map((n) => (n.id === id ? { ...n, read: true, readAt: nowIso } : n))
      );
      if (recipientUid) {
        refreshUnreadCount(
          collectionPath,
          recipientUid,
          recentItems.map((n) => (n.id === id ? { ...n, read: true, readAt: nowIso } : n))
        );
      }
    },
    [collectionPath, notifications, recipientUid, recentItems, refreshUnreadCount]
  );

  const markAllAsRead = useCallback(async () => {
    if (!collectionPath || !recipientUid || isMarkingAll) return;
    setIsMarkingAll(true);
    try {
      const unreadIds = notifications.filter((n) => !n.read).map((n) => n.id);
      await markNotificationsBatchReadInFirestore(collectionPath, recipientUid, unreadIds);
      const nowIso = new Date().toISOString();
      const idSet = new Set(unreadIds);
      setOlderItems((prev) =>
        prev.map((n) => (idSet.has(n.id) ? { ...n, read: true, readAt: nowIso } : n))
      );
      refreshUnreadCount(
        collectionPath,
        recipientUid,
        recentItems.map((n) => (idSet.has(n.id) ? { ...n, read: true, readAt: nowIso } : n))
      );
    } finally {
      setIsMarkingAll(false);
    }
  }, [collectionPath, recipientUid, isMarkingAll, notifications, recentItems, refreshUnreadCount]);

  const loadMore = useCallback(async () => {
    if (!collectionPath || !recipientUid || isLoadingMore || !hasMore) return;
    const cursor = olderLastDocRef.current ?? recentLastDocRef.current;
    if (!cursor) {
      setHasMore(false);
      return;
    }

    const activeSeq = sessionSeqRef.current;
    setIsLoadingMore(true);
    try {
      const page = await fetchOlderNotifications(collectionPath, recipientUid, cursor);
      if (activeSeq !== sessionSeqRef.current) return;
      setOlderItems((prev) => {
        const seen = new Set(prev.map((n) => n.id));
        const next = [...prev];
        for (const item of page.items) {
          if (!seen.has(item.id)) {
            seen.add(item.id);
            next.push(item);
          }
        }
        return next;
      });
      olderLastDocRef.current = page.lastDoc;
      setHasMore(page.hasMore);
    } catch (err: any) {
      if (activeSeq === sessionSeqRef.current) {
        setError(err?.message || 'Unable to load older notifications.');
      }
    } finally {
      if (activeSeq === sessionSeqRef.current) {
        setIsLoadingMore(false);
      }
    }
  }, [collectionPath, recipientUid, isLoadingMore, hasMore]);

  const retry = useCallback(() => {
    setRetrySeq((prev) => prev + 1);
  }, []);

  const value = useMemo<NotificationContextValue>(
    () => ({
      notifications,
      unreadCount,
      isUnreadCountExact,
      isLoading,
      error,
      hasMore,
      isLoadingMore,
      isMarkingAll,
      markAsRead,
      markAllAsRead,
      loadMore,
      retry,
    }),
    [
      notifications,
      unreadCount,
      isUnreadCountExact,
      isLoading,
      error,
      hasMore,
      isLoadingMore,
      isMarkingAll,
      markAsRead,
      markAllAsRead,
      loadMore,
      retry,
    ]
  );

  return <NotificationContext.Provider value={value}>{children}</NotificationContext.Provider>;
};

export function useNotifications(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) {
    throw new Error('useNotifications must be used within NotificationProvider');
  }
  return ctx;
}
