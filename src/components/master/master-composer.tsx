'use client';

import { useEffect, useRef, useState, type Dispatch, type DragEvent, type RefObject, type SetStateAction } from 'react';
import { ArrowUp, Paperclip, Square, X } from 'lucide-react';
import { MessageInputAttachmentStrip } from '@/components/chat/message-input-sections';
import { Button } from '@/components/ui/button';
import { useMessageInputAttachments } from '@/hooks/use-message-input-attachments';
import { usePhoneViewport } from '@/hooks/use-phone-viewport';
import { isNativeFileDrag } from '@/lib/dnd/native-file-drop';
import { useI18n } from '@/lib/i18n';
import { buildMasterMessage } from '@/lib/master/message-attachments';
import { shrinkPicture } from '@/lib/master/shrink-picture';
import { MAX_MESSAGE_CHARS, type MasterSnapshot } from '@/lib/master/types';
import { resolveComposerArrowScroll, scrollSessionMessages } from '@/lib/chat/composer-arrow-scroll';
import { isGlobalShortcutKeydown } from '@/lib/keyboard/terminal-passthrough';
import { telemetryClickAttributes, telemetryIgnoreAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { MASTER_INPUT_ID, MASTER_MESSAGES_ID, useMasterStore } from '@/stores/master-store';
import { toast } from '@/stores/notification-store';
import { useSettingsStore } from '@/stores/settings-store';
import { MasterModelControls } from './master-model-controls';

const MAX_INPUT_HEIGHT_PX = 200;
const SHOW_REMAINING_BELOW = 1_000;

/** What a message will be understood to be about. */
export interface ComposerContext {
  kind: 'job' | 'session';
  id: string;
  title: string;
}

/** What the user is writing. It outlives the message box, which goes with the closed Master. */
export interface MasterDraft {
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  attachments: ReturnType<typeof useMessageInputAttachments>;
}

export function useMasterDraft(): MasterDraft {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const attachments = useMessageInputAttachments({
    textareaRef: inputRef, setInputValue: setText, t: t as (key: string) => string,
  });
  return { text, setText, inputRef, attachments };
}

export function MasterComposer({ snapshot, draft, context, autoFocus, onSent }: {
  snapshot: MasterSnapshot;
  draft: MasterDraft;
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
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const { text, setText, inputRef } = draft;
  const { attachments, clearAttachments, handleFileDrop, handleFileSelect, handlePaste, handleRemoveAttachment } = draft.attachments;
  const remaining = MAX_MESSAGE_CHARS - text.length;
  const canSend = (text.trim().length > 0 || attachments.length > 0) && remaining >= 0 && !sending;
  const used = context && context.id !== dismissed ? context : null;

  useEffect(() => {
    if (autoFocus) inputRef.current?.focus();
  }, [autoFocus, inputRef]);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, MAX_INPUT_HEIGHT_PX)}px`;
  }, [text, inputRef]);

  const send = async () => {
    if (!canSend) return;
    setSending(true);
    const shrunk = await Promise.all(attachments.map(async (item) => (
      item.kind === 'image' ? { ...item, base64: await shrinkPicture(item) } : item
    )));
    const sent = await request({
      action: 'send',
      ...buildMasterMessage(text, shrunk),
      ...(used ? { [used.kind === 'job' ? 'jobId' : 'sessionId']: used.id } : {}),
    });
    setSending(false);
    if (!sent) {
      toast.error(t('master.sendFailed'));
      return;
    }
    setText('');
    clearAttachments();
    onSent();
  };
  const dragFiles = (event: DragEvent, isOver: boolean) => {
    if (!isNativeFileDrag(event.dataTransfer)) return false;
    event.preventDefault();
    setIsDragOver(isOver);
    return true;
  };

  return (
    <div className="shrink-0 px-3 pb-3 pt-1 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div
        onDragEnter={(event) => dragFiles(event, true)}
        onDragOver={(event) => { if (dragFiles(event, true)) event.dataTransfer.dropEffect = 'copy'; }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) dragFiles(event, false);
        }}
        onDrop={(event) => {
          if (dragFiles(event, false) && !sending) void handleFileDrop(Array.from(event.dataTransfer.files));
        }}
        className={cn(
          'rounded-xl border border-(--input-border) bg-(--input-bg) focus-within:border-(--accent)',
          isDragOver && 'border-(--accent) ring-2 ring-inset ring-(--accent)/30',
        )}
        data-testid="master-composer"
      >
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
        <MessageInputAttachmentStrip
          attachments={attachments}
          onRemoveAttachment={handleRemoveAttachment}
          renderAttachmentAlt={(id) => t('validation.attachmentAlt', { id })}
          renderRemoveLabel={(id) => t('validation.removeImage', { id })}
        />
        <input
          {...telemetryIgnoreAttributes('hidden_file_input')}
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/gif,image/webp,*/*"
          className="hidden"
          onChange={handleFileSelect}
          tabIndex={-1}
          data-testid="master-file-input"
        />
        <textarea
          {...telemetryIgnoreAttributes('non_action')}
          ref={inputRef}
          id={MASTER_INPUT_ID}
          value={text}
          rows={1}
          readOnly={sending}
          onChange={(event) => setText(event.target.value)}
          onPaste={(event) => { if (!sending) handlePaste(event); }}
          onKeyDown={(event) => {
            // App shortcuts still work from here, such as the one that closes the Master.
            if (isGlobalShortcutKeydown(event.nativeEvent)) return;
            event.stopPropagation();
            // While an IME is composing, keys only settle the syllable.
            if (event.nativeEvent.isComposing) return;
            if (event.key === 'Escape' && snapshot.running) {
              event.preventDefault();
              void request({ action: 'stop' });
              return;
            }
            const scroll = resolveComposerArrowScroll(event, text, event.currentTarget.selectionStart);
            if (scroll !== 'ignore') {
              if (scrollSessionMessages(MASTER_MESSAGES_ID, scroll)) event.preventDefault();
              return;
            }
            if (event.key !== 'Enter') return;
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
          <Button
            {...telemetryClickAttributes('master.attach', 'master')}
            size="icon"
            variant="ghost"
            className={cn('h-8 w-8 shrink-0 rounded-lg text-(--text-muted)', PHONE_TOUCH_TARGET)}
            aria-label={t('chat.attachFile')}
            title={isPhone ? undefined : t('chat.attachFileHint')}
            disabled={sending}
            onClick={() => fileInputRef.current?.click()}
            data-testid="master-attach"
          >
            <Paperclip className="h-4 w-4" />
          </Button>
          <MasterModelControls config={snapshot.config} className="w-[104px]" />
          <span className="flex-1" />
          {remaining < SHOW_REMAINING_BELOW && (
            <span className={cn('text-xs', remaining < 0 ? 'text-(--error)' : 'text-(--text-muted)')}>{remaining}</span>
          )}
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
            disabled={!canSend}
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
