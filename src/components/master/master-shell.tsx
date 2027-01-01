'use client';

import { useEffect, useState } from 'react';
import { BookText, Maximize2, PanelRight, Settings2, SquarePen, X } from 'lucide-react';
import { ElectronWindowControls } from '@/components/layout/electron-window-controls';
import { useShowNamedSession } from '@/components/session/session-open-request-listener';
import { Button } from '@/components/ui/button';
import { useElectronPlatform } from '@/hooks/use-electron-platform';
import { usePhoneViewport } from '@/hooks/use-phone-viewport';
import { useResize } from '@/hooks/use-resize';
import { useI18n } from '@/lib/i18n';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET, PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { MASTER_DOCK_DEFAULT_WIDTH, MASTER_DOCK_MIN_WIDTH, useMasterStore } from '@/stores/master-store';
import { MasterIcon } from './master-icon';
import { MasterBoard } from './master-board';
import { MasterComposer, useMasterDraft, type ComposerContext, type MasterDraft } from './master-composer';
import { MasterConversation } from './master-conversation';
import { countWaiting } from './master-decisions';
import { MasterJobDetail } from './master-job-detail';
import { MasterNotes } from './master-notes';
import { MasterSettings } from './master-settings';

const HEADER_BUTTON = cn('h-8 w-8 shrink-0', PHONE_TOUCH_TARGET);

type View = { name: 'chat' | 'board' | 'notes' | 'settings' } | { name: 'job'; jobId: string };

interface MasterShellProps {
  /** Too narrow for two columns: the Master takes the whole screen, one view at a time. */
  compact: boolean;
  /** Space the sidebar, or the project strip alone, keeps on the left of the home screen. */
  leftInset: number;
  /** What the docked conversation may take without squeezing the work beside it. */
  maxDockWidth: number;
  /** The Session in front of the user. */
  openSessionId: string | null;
}

export function MasterShell(props: MasterShellProps) {
  const mode = useMasterStore((state) => state.mode);
  // Here, so that closing the Master to look at something keeps what was being written.
  const draft = useMasterDraft();
  return mode === 'closed' ? null : <OpenMaster {...props} draft={draft} home={mode === 'home' && !props.compact} />;
}

function OpenMaster({ compact, home, leftInset, maxDockWidth, openSessionId, draft }: MasterShellProps & { home: boolean; draft: MasterDraft }) {
  const { t } = useI18n();
  const snapshot = useMasterStore((state) => state.snapshot);
  const loadFailed = useMasterStore((state) => state.loadFailed);
  const { setMode, load, request } = useMasterStore.getState();
  const showSession = useShowNamedSession();
  const electronPlatform = useElectronPlatform();
  const isDocked = !home && !compact;
  const dockWidth = useMasterStore((state) => state.dockWidth);
  const maxWidth = Math.max(MASTER_DOCK_MIN_WIDTH, maxDockWidth);
  const { isDragging, handleMouseDown, handleDoubleClick } = useResize({
    defaultWidth: Math.min(MASTER_DOCK_DEFAULT_WIDTH, maxWidth),
    minWidth: MASTER_DOCK_MIN_WIDTH,
    maxWidth,
    onWidthChange: useMasterStore.getState().setDockWidth,
    direction: 'left',
  });
  const [view, setView] = useState<View>(() => ({
    // At home the conversation is always there, so the other column starts with the work.
    name: home || countWaiting(useMasterStore.getState().snapshot) > 0 ? 'board' : 'chat',
  }));

  useEffect(() => {
    if (!snapshot) void load();
  }, [snapshot, load]);

  useEffect(() => {
    useMasterStore.setState({ coversWorkspace: compact || home });
    return () => useMasterStore.setState({ coversWorkspace: false });
  }, [compact, home]);

  const openSession = (id: string) => {
    // At once: loading a Session of another Project can take a moment.
    useMasterStore.getState().stepAside();
    void showSession(id).catch(() => undefined);
  };
  const toggle = (name: 'notes' | 'settings') => setView((current) => ({
    name: current.name === name ? (home ? 'board' : 'chat') : name,
  }));

  const waiting = countWaiting(snapshot);
  const job = view.name === 'job' ? snapshot?.jobs.find((item) => item.id === view.jobId) : undefined;
  const session = openSessionId && !home ? projectViewWorkspaceState.resolveSession(openSessionId) : undefined;
  const context: ComposerContext | null = job
    ? { kind: 'job', id: job.id, title: job.title }
    : session ? { kind: 'session', id: session.id, title: session.title } : null;
  // Nothing to show yet: the first thing to do is to say what is needed.
  const isNew = home && snapshot !== null && snapshot.jobs.length === 0 && snapshot.decisions.length === 0
    && view.name !== 'notes' && view.name !== 'settings';

  const openJob = (jobId: string) => setView({ name: 'job', jobId });
  const board = snapshot && <MasterBoard snapshot={snapshot} onOpenJob={openJob} onOpenSession={openSession} />;
  const side = !snapshot ? null
    : view.name === 'notes' ? <MasterNotes notes={snapshot.notes} />
      : view.name === 'settings' ? <MasterSettings snapshot={snapshot} />
        : job ? (
          <MasterJobDetail
            job={job}
            snapshot={snapshot}
            onBack={() => setView({ name: 'board' })}
            onOpenSession={openSession}
          />
        ) : board;
  const showsChat = home || view.name === 'chat';
  const conversation = snapshot && (
    <MasterConversation
      snapshot={snapshot}
      onUseExample={draft.setText}
      isShownBeside={(decision) => home && (job ? decision.jobId === job.id : side === board)}
      centered={isNew}
    />
  );
  const composer = snapshot && (
    <MasterComposer
      snapshot={snapshot}
      draft={draft}
      context={context}
      // A phone would open its keyboard over what the user came to look at.
      autoFocus={!compact}
      onSent={() => { if (!home) setView({ name: 'chat' }); }}
    />
  );

  return (
    <>
    {isDocked && (
      <div
        className={cn(
          'relative z-10 flex h-full w-1 shrink-0 cursor-col-resize items-center justify-center transition-all duration-150',
          isDragging
            ? '[&>div]:bg-(--accent) [&>div]:shadow-[0_0_6px_var(--accent)]'
            : 'hover:[&>div]:bg-(--accent) hover:[&>div]:shadow-[0_0_4px_var(--accent)]',
        )}
        onMouseDown={handleMouseDown}
        onDoubleClick={handleDoubleClick}
        role="separator"
        aria-label={t('master.resize')}
        data-testid="master-resize-handle"
      >
        <span className="absolute inset-y-0 -left-2 -right-2" />
        <div className="pointer-events-none h-full w-px bg-(--divider) transition-all duration-150" />
      </div>
    )}
    <aside
      aria-label={t('master.title')}
      style={home ? { left: leftInset } : isDocked ? { width: Math.min(dockWidth, maxWidth) } : undefined}
      className={cn(
        'flex flex-col bg-(--chat-bg)',
        home ? 'fixed inset-y-0 right-0 z-40'
          : compact ? 'fixed inset-0 z-[60] h-[100dvh]'
            : 'h-full shrink-0',
      )}
      data-testid="master-shell"
      data-mode={home ? 'home' : compact ? 'phone' : 'dock'}
    >
      <header className={cn(
        'electron-drag flex min-h-10 shrink-0 items-center gap-1 border-b border-(--chat-header-border) bg-(--chat-header-bg) pl-3 pr-1 [&_button]:[-webkit-app-region:no-drag]',
        // Windows draws its own window buttons over the rightmost header.
        electronPlatform === 'win32' && 'pr-[152px]',
      )}>
        <MasterIcon className="h-[18px] w-[18px] shrink-0 text-(--accent)" />
        <h2 className="ml-1 text-sm font-medium text-(--text-primary)">{t('master.title')}</h2>
        <span className="ml-1 min-w-0 flex-1 truncate text-[11px] text-(--text-muted)">
          {snapshot?.running && t('master.working')}
        </span>
        <HeaderButton
          control="master.notes.toggle"
          label={t('master.notes.title')}
          pressed={view.name === 'notes'}
          onClick={() => toggle('notes')}
          icon={BookText}
          testId="master-notes-toggle"
        />
        <HeaderButton
          control="master.settings.toggle"
          label={t('master.settings')}
          pressed={view.name === 'settings'}
          onClick={() => toggle('settings')}
          icon={Settings2}
          testId="master-settings-toggle"
        />
        <HeaderButton
          control="master.conversation.new"
          label={t('master.newConversation')}
          disabled={!snapshot?.entries.length}
          onClick={() => void request({ action: 'new' })}
          icon={SquarePen}
        />
        {!compact && (
          <HeaderButton
            control="master.layout.toggle"
            label={t(home ? 'master.dock' : 'master.expand')}
            onClick={() => {
              // Beside the work the one column is for talking.
              setView({ name: home ? 'chat' : 'board' });
              setMode(home ? 'dock' : 'home');
            }}
            icon={home ? PanelRight : Maximize2}
            testId="master-layout-toggle"
          />
        )}
        <HeaderButton
          control="master.close"
          label={t('master.close')}
          onClick={() => setMode('closed')}
          icon={X}
          testId="master-close"
        />
        {electronPlatform === 'linux' && <ElectronWindowControls />}
      </header>

      {!snapshot ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-xs text-(--text-muted)">
          {loadFailed && (
            <>
              <p role="alert">{t('master.loadFailed')}</p>
              <Button
                {...telemetryClickAttributes('master.load.retry', 'master')}
                size="sm"
                variant="outline"
                onClick={() => void load()}
              >
                {t('master.retry')}
              </Button>
            </>
          )}
        </div>
      ) : home ? (
        <div className="flex min-h-0 flex-1">
          {!isNew && <div className="flex min-w-0 flex-1 flex-col">{side}</div>}
          <div className={cn(
            'flex min-h-0 flex-col',
            isNew ? 'mx-auto w-full max-w-[680px] justify-center pb-[12vh]' : 'w-[clamp(340px,42%,600px)] shrink-0 border-l border-(--divider)',
          )}>
            {conversation}
            {composer}
          </div>
        </div>
      ) : (
        <>
          {/* Also over the notes and settings: the way back to the conversation. */}
          <div role="tablist" className="flex shrink-0 border-b border-(--divider) px-2">
            {(['chat', 'board'] as const).map((name) => {
              const selected = view.name === name || (name === 'board' && view.name === 'job');
              return (
                <button
                  key={name}
                  {...telemetryClickAttributes('master.view.select', 'master')}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  onClick={() => setView({ name })}
                  className={cn(
                    'flex h-9 flex-1 items-center justify-center gap-1.5 border-b-2 text-xs transition-colors',
                    PHONE_TOUCH_TARGET_HEIGHT,
                    selected
                      ? 'border-(--accent) font-medium text-(--text-primary)'
                      : 'border-transparent text-(--text-muted) hover:text-(--text-primary)',
                  )}
                  data-testid={`master-tab-${name}`}
                >
                  {t(`master.views.${name}`)}
                  {name === 'board' && waiting > 0 && (
                    <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-(--warning) px-1 text-[10px] font-semibold text-white">{waiting}</span>
                  )}
                </button>
              );
            })}
          </div>
          {showsChat ? conversation : side}
          {view.name !== 'notes' && view.name !== 'settings' && composer}
        </>
      )}
    </aside>
    </>
  );
}

function HeaderButton({ control, label, icon: Icon, onClick, pressed, disabled, testId }: {
  control: Parameters<typeof telemetryClickAttributes>[0];
  label: string;
  icon: typeof X;
  onClick: () => void;
  pressed?: boolean;
  disabled?: boolean;
  testId?: string;
}) {
  const isPhone = usePhoneViewport();
  return (
    <Button
      {...telemetryClickAttributes(control, 'master')}
      variant="ghost"
      size="icon"
      className={cn(HEADER_BUTTON, pressed && 'bg-(--sidebar-active) text-(--text-primary)')}
      aria-label={label}
      aria-pressed={pressed}
      title={isPhone ? undefined : label}
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      <Icon className="h-4 w-4" />
    </Button>
  );
}
