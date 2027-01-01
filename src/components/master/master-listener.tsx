'use client';

import { useEffect } from 'react';
import { useI18n } from '@/lib/i18n';
import { wsClient } from '@/lib/ws/client';
import { useChatStore } from '@/stores/chat-store';
import { useMasterStore } from '@/stores/master-store';
import { useNotificationStore } from '@/stores/notification-store';
import { countWaiting } from './master-decisions';

const MAX_TOAST_CHARS = 140;

/** Keeps the Master's state current, and reloads it after the connection was lost. */
export function MasterListener() {
  const { t } = useI18n();
  const connected = useChatStore((state) => state.connectionStatus === 'connected');

  useEffect(() => wsClient.subscribeServerMessages((message) => {
    if (message.type === 'master_update' || message.type === 'master_draft') {
      const before = countWaiting(useMasterStore.getState().snapshot);
      useMasterStore.getState().receive(message);
      if (message.type !== 'master_update' || useMasterStore.getState().mode !== 'closed') return;
      // An answered question is sent again, without its ID.
      const said = message.entries.filter((entry) => (entry.kind === 'master' && entry.text) || entry.decisionId).at(-1);
      const asksPermission = countWaiting(useMasterStore.getState().snapshot) > before;
      if (!said && !asksPermission) return;
      const notifications = useNotificationStore.getState();
      notifications.playSound();
      notifications.showToastWithAction(said?.text.slice(0, MAX_TOAST_CHARS) ?? t('master.permissionTitle'), 'info', {
        label: t('master.open'),
        onClick: () => useMasterStore.getState().setMode('home'),
      });
    }
  }), [t]);

  useEffect(() => useMasterStore.getState().restoreMode(), []);

  useEffect(() => {
    if (connected) void useMasterStore.getState().load();
  }, [connected]);

  return null;
}
