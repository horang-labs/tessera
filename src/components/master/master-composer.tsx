'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Square, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { usePhoneViewport } from '@/hooks/use-phone-viewport';
import { useI18n } from '@/lib/i18n';
import type { MasterSnapshot } from '@/lib/master/types';
import { isGlobalShortcutKeydown } from '@/lib/keyboard/terminal-passthrough';
import { telemetryClickAttributes, telemetryIgnoreAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { MASTER_INPUT_ID, useMasterStore } from '@/stores/master-store';
import { toast } from '@/stores/notification-store';
import { useSettingsStore } from '@/stores/settings-store';
import { MasterModelControls } from './master-model-controls';

const MAX_INPUT_HEIGHT_PX = 200;

/** What a message will be understood to be about. */
export interface ComposerContext {
  kind: 'job' | 'session';
  id: string;
  title: string;
}

export function MasterComposer({ snapshot, text, onTextChange, context, autoFocus, onSent }: {
  snapshot: MasterSnapshot;
  text: string;
  onTextChange: (text: string) => void;
  context: ComposerContext | null;
  autoFocus: boolean;
  onSent: () => void;
}) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const isPhone = usePhoneViewport();
  const enterSends = useSettingsStore((state) => (state.settings.enterKeyBehavior ?? 'send') === 'send');
  const [sending, setSending] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const used = context && context.id !== dismissed ? context : null;

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, MAX_INPUT_HEIGHT_PX)}px`;
  }, [text]);

  const send = async () => {
    const message = text.trim();
    if (!message || sending) return;
    setSending(true);
    onTextChange('');
    const sent = await request({
      action: 'send',
      text: message,
      ...(used ? { [used.kind === 'job' ? 'jobId' : 'sessionId']: used.id } : {}),
    });
    setSending(false);
    if (sent) {
      onSent();
      return;
    }
    onTextChange(message);
    toast.error(t('master.sendFailed'));
  };

  return (
    <div className="shrink-0 px-3 pb-3 pt-1 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div className="rounded-xl border border-(--input-border) bg-(--input-bg) focus-within:border-(--accent)">
        {used && (
          <div className="flex items-center gap-1 pl-3 pr-1 pt-1.5 text-[11px] text-(--text-secondary)" data-testid="master-context">
            <span className="min-w-0 flex-1 truncate">
              <span className="text-(--text-muted)">{t(used.kind === 'job' ? 'master.aboutJob' : 'master.aboutSession')}</span>
              {' '}{used.title}
            </span>
            <button
              {...telemetryClickAttributes('master.context.remove', 'master')}
              type="button"
              onClick={() => setDismissed(used.id)}
              aria-label={t('master.removeContext')}
              className={cn('shrink-0 rounded p-1 text-(--text-muted) hover:text-(--text-primary)', PHONE_TOUCH_TARGET)}
            >
              <X className="h-3 w-3" />
            </button>
          </div>
        )}
        <textarea
          {...telemetryIgnoreAttributes('non_action')}
          ref={inputRef}
          id={MASTER_INPUT_ID}
          value={text}
          rows={1}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={(event) => {
            // App shortcuts still work from here, such as the one that closes the Master.
            if (isGlobalShortcutKeydown(event.nativeEvent)) return;
            event.stopPropagation();
            // While an IME is composing, Enter only settles the syllable.
            if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
            const sends = enterSends && !isPhone ? !event.shiftKey : event.ctrlKey || event.metaKey;
            if (!sends) return;
            event.preventDefault();
            void send();
          }}
          placeholder={t('master.placeholder')}
          aria-label={t('master.placeholder')}
          className="block w-full resize-none bg-transparent px-3 pt-2.5 text-sm text-(--input-text) outline-none placeholder:text-(--input-placeholder) max-sm:text-base"
          data-testid="master-input"
        />
        <div className="flex items-center gap-1.5 p-1.5">
          <MasterModelControls config={snapshot.config} className="w-[104px]" />
          <span className="flex-1" />
          {snapshot.running && (
            <Button
              {...telemetryClickAttributes('master.message.stop', 'master')}
              size="icon"
              variant="outline"
              className={cn('h-8 w-8 rounded-lg', PHONE_TOUCH_TARGET)}
              aria-label={t('master.stop')}
              onClick={() => void request({ action: 'stop' })}
              data-testid="master-stop"
            >
              <Square className="h-3.5 w-3.5" />
            </Button>
          )}
          <Button
            {...telemetryClickAttributes('master.message.send', 'master')}
            size="icon"
            className={cn('h-8 w-8 rounded-lg', PHONE_TOUCH_TARGET)}
            aria-label={t('master.send')}
            disabled={!text.trim() || sending}
            onClick={() => void send()}
            data-testid="master-send"
          >
            <ArrowUp className="h-4 w-4" />
          </Button>
        </div>
      </div>
    </div>
  );
}
