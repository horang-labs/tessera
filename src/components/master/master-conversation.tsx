'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { PreviewMarkdown } from '@/components/chat/preview-markdown';
import { ScrollToBottomButton } from '@/components/ui/scroll-to-bottom-button';
import { copyToClipboard } from '@/lib/copy-to-clipboard';
import { useI18n } from '@/lib/i18n';
import type { MasterDecision, MasterEntry, MasterSnapshot } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { MASTER_MESSAGES_ID, useMasterStore } from '@/stores/master-store';
import { DecisionCard } from './master-decisions';
import { MasterPictures } from './master-pictures';

const FOLLOW_DISTANCE_PX = 80;
const ERROR_NOTICES = new Set(['login', 'limit', 'busy', 'not_found', 'failed', 'telegram_failed']);

export function MasterConversation({ snapshot, onUseExample, isShownBeside, centered = false }: {
  snapshot: MasterSnapshot;
  onUseExample: (text: string) => void;
  /** Whether the same card already stands beside the conversation. */
  isShownBeside: (decision: MasterDecision) => boolean;
  /** The greeting stands in the middle with the message box right below it. */
  centered?: boolean;
}) {
  const { t, language } = useI18n();
  const scrollRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const [isAway, setIsAway] = useState(false);
  const { entries, draft, running } = snapshot;

  // Stay at the newest message unless the user scrolled up to read.
  useLayoutEffect(() => {
    const element = scrollRef.current;
    if (element && followRef.current) element.scrollTop = element.scrollHeight;
  }, [entries, draft, running]);

  const isEmpty = entries.length === 0;
  // The work list above and the message box below change how much fits.
  useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      if (followRef.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [isEmpty]);

  if (isEmpty) {
    return (
      <div className={cn('flex min-h-0 flex-col justify-end gap-3 overflow-y-auto p-4', !centered && 'flex-1')}>
        <h3 className="text-lg font-semibold text-(--text-primary)">{t('master.emptyTitle')}</h3>
        <p className="text-xs leading-5 text-(--text-secondary)">{t('master.emptyBody')}</p>
        <div className="flex flex-col gap-1.5">
          {(['exampleDevelop', 'exampleResearch', 'exampleStatus'] as const).map((example) => (
            <button
              key={example}
              {...telemetryClickAttributes('master.example.use', 'master')}
              type="button"
              onClick={() => onUseExample(t(`master.${example}`))}
              className={cn(
                'rounded-lg border border-(--divider) px-3 py-2 text-left text-xs text-(--text-secondary) hover:bg-(--sidebar-hover) hover:text-(--text-primary)',
                PHONE_TOUCH_TARGET_HEIGHT,
              )}
            >
              {t(`master.${example}`)}
            </button>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
    <div
      ref={scrollRef}
      data-session-messages={MASTER_MESSAGES_ID}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        followRef.current = scrollHeight - scrollTop - clientHeight < FOLLOW_DISTANCE_PX;
        setIsAway(!followRef.current);
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
      data-testid="master-conversation"
    >
      <ol className="flex flex-col gap-3">
        {entries.map((entry) => {
          const decision = entry.decisionId
            && snapshot.decisions.find((item) => item.id === entry.decisionId);
          return decision && !isShownBeside(decision)
            ? <li key={entry.id}><DecisionCard decision={decision} /></li>
            : <Entry key={entry.id} entry={entry} language={language} />;
        })}
        {running && (
          <li className="text-sm text-(--text-primary)" aria-live="polite">
            {draft
              ? <PreviewMarkdown content={closeBold(draft)} />
              : <span className="animate-pulse text-xs text-(--text-muted)">{t(toolLabel(snapshot.activeTool))}…</span>}
          </li>
        )}
      </ol>
    </div>
      {isAway && (
        <ScrollToBottomButton
          onClick={() => scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight })}
          title={t('chat.scrollToBottom')}
          telemetryTarget={{ control: 'master.scroll_bottom', surface: 'master' }}
        />
      )}
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  const { t } = useI18n();
  const [isCopied, setIsCopied] = useState(false);
  const label = t(isCopied ? 'chat.copied' : 'chat.copy');
  return (
    <button
      {...telemetryClickAttributes('master.message.copy', 'master')}
      type="button"
      onClick={() => void copyToClipboard(text).then((done) => {
        if (!done) return;
        setIsCopied(true);
        setTimeout(() => setIsCopied(false), 2_000);
      })}
      aria-label={label}
      className={cn(
        'inline-flex items-center gap-1 rounded px-1 text-[10px] text-(--text-muted) transition-opacity hover:text-(--text-primary) focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100',
        PHONE_TOUCH_TARGET_HEIGHT,
      )}
      data-testid="master-copy"
    >
      {isCopied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
      {label}
    </button>
  );
}

/** Markdown leaves `**Node 26(LTS)**이` unformatted: no space follows the bracket before the closing stars. */
function closeBold(text: string): string {
  return text.replace(/\*\*([^*\n`]*\p{P})\*\*(?=[\p{L}\p{N}])/gu, '<strong>$1</strong>');
}

function toolLabel(tool: string | null) {
  if (!tool) return 'master.working' as const;
  if (/^(list_|show_|find_|read_)/.test(tool)) return 'master.tools.looking' as const;
  if (/_job$|^ask_user$|^settle_/.test(tool)) return 'master.tools.organising' as const;
  if (tool.startsWith('start_')) return 'master.tools.starting' as const;
  if (tool === 'send_to_session' || tool === 'press_keys') return 'master.tools.talking' as const;
  return 'master.tools.other' as const;
}

function Entry({ entry, language }: { entry: MasterEntry; language: string }) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const time = new Date(entry.at).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' });

  if (entry.kind === 'notice') {
    const isError = ERROR_NOTICES.has(entry.notice ?? '');
    return (
      <li className={cn('text-center text-[11px]', isError ? 'text-(--error)' : 'text-(--text-muted)')}>
        {t(`master.notices.${entry.notice ?? 'failed'}`)}
        {entry.about && <span> · {entry.about}</span>}
        {entry.text && (
          <span className={cn('line-clamp-2 break-words', entry.note ? 'text-xs text-(--text-secondary)' : 'opacity-80', entry.note?.undone && 'line-through')}>
            {entry.text}
          </span>
        )}
        {entry.note && !entry.note.undone && (
          <button
            {...telemetryClickAttributes('master.note.undo', 'master')}
            type="button"
            onClick={() => void request({ action: 'note_undo', entryId: entry.id })}
            className={cn('px-2 text-(--accent) hover:underline', PHONE_TOUCH_TARGET_HEIGHT)}
          >
            {t('master.undo')}
          </button>
        )}
      </li>
    );
  }
  if (entry.kind === 'decision') {
    return (
      <li className="min-w-0 break-words text-sm text-(--text-primary)">
        {entry.text}
        <span className="block text-[10px] text-(--text-muted)">{time}</span>
      </li>
    );
  }
  if (entry.kind === 'user') {
    return (
      <li className="group flex flex-col items-end">
        {entry.about && (
          <span className="mb-0.5 max-w-[88%] truncate text-[11px] text-(--text-muted)">{entry.about}</span>
        )}
        {entry.pictures && <div className="w-[88%]"><MasterPictures pictures={entry.pictures} /></div>}
        {entry.text && (
          <p className="max-w-[88%] whitespace-pre-wrap break-words rounded-xl border border-(--msg-user-bubble-border) bg-(--msg-user-bubble) px-3 py-2 text-sm text-(--msg-user-text)">
            {entry.text}
          </p>
        )}
        <span className="mt-0.5 flex items-center gap-1 text-[10px] text-(--text-muted)">
          {entry.text && <CopyButton text={entry.text} />}
          {entry.surface === 'telegram' ? `${t('master.viaTelegram')} · ${time}` : time}
        </span>
      </li>
    );
  }
  return (
    <li className="group min-w-0 break-words text-sm text-(--text-primary)">
      {entry.about && <p className="mb-0.5 truncate text-[11px] text-(--text-muted)">{entry.about}</p>}
      {entry.pictures && <MasterPictures pictures={entry.pictures} />}
      {entry.relay
        ? <p className="whitespace-pre-wrap border-l-2 border-(--divider) pl-3 text-(--text-secondary)">{entry.text}</p>
        : entry.text && <PreviewMarkdown content={closeBold(entry.text)} />}
      <span className="flex items-center gap-1 text-[10px] text-(--text-muted)">
        {time}
        {entry.text && <CopyButton text={entry.text} />}
      </span>
    </li>
  );
}
