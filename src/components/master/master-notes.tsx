'use client';

import { useState } from 'react';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { MasterNote } from '@/lib/master/types';
import { telemetryClickAttributes, telemetryIgnoreAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET, PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';

/** Everything the Master learned, one line each, for the user to correct. */
export function MasterNotes({ notes }: { notes: MasterNote[] }) {
  const { t } = useI18n();
  const [adding, setAdding] = useState(false);
  const groups = new Map<string, MasterNote[]>();
  for (const note of notes) {
    const name = note.projectName ?? '';
    groups.set(name, [...groups.get(name) ?? [], note]);
  }
  const ordered = [...groups].sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="master-notes">
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-6 px-5 py-6 max-sm:px-4 max-sm:py-4">
        <header className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-(--text-primary)">{t('master.notes.title')}</h3>
            <p className="mt-1 text-xs leading-5 text-(--text-secondary)">{t('master.notes.description')}</p>
          </div>
          <Button
            {...telemetryClickAttributes('master.note.add', 'master')}
            size="sm"
            variant="outline"
            className={cn('shrink-0', PHONE_TOUCH_TARGET_HEIGHT)}
            onClick={() => setAdding(true)}
          >
            <Plus className="h-3.5 w-3.5" />
            {t('master.notes.add')}
          </Button>
        </header>
        {adding && <NoteEditor onDone={() => setAdding(false)} />}
        {notes.length === 0 && !adding && (
          <p className="text-xs text-(--text-muted)">{t('master.notes.empty')}</p>
        )}
        {ordered.map(([name, items]) => (
          <section key={name}>
            <h4 className="mb-2 text-xs font-medium text-(--text-muted)">{name || t('master.notes.everywhere')}</h4>
            <ul className="divide-y divide-(--divider) rounded-xl border border-(--divider) bg-(--input-bg)">
              {items.map((note) => <NoteRow key={note.id} note={note} />)}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}

function NoteRow({ note }: { note: MasterNote }) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const [editing, setEditing] = useState(false);
  if (editing) return <li className="p-2"><NoteEditor note={note} onDone={() => setEditing(false)} /></li>;
  const button = cn('shrink-0 rounded-md p-1.5 text-(--text-muted) hover:bg-(--sidebar-hover) hover:text-(--text-primary)', PHONE_TOUCH_TARGET);
  return (
    <li className="flex items-start gap-1 py-2 pl-4 pr-2">
      <div className="min-w-0 flex-1 py-1">
        <p className="break-words text-sm leading-5 text-(--text-primary)">{note.text}</p>
        <p className="mt-0.5 text-[11px] text-(--text-muted)">{t(`master.notes.${note.kind}`)}</p>
      </div>
      <button
        {...telemetryClickAttributes('master.note.edit', 'master')}
        type="button"
        className={button}
        aria-label={`${t('master.notes.edit')}: ${note.text}`}
        onClick={() => setEditing(true)}
      >
        <Pencil className="h-3.5 w-3.5" />
      </button>
      <button
        {...telemetryClickAttributes('master.note.remove', 'master')}
        type="button"
        className={button}
        aria-label={`${t('master.notes.remove')}: ${note.text}`}
        onClick={() => void request({ action: 'note_remove', noteId: note.id })}
      >
        <Trash2 className="h-3.5 w-3.5" />
      </button>
    </li>
  );
}

function NoteEditor({ note, onDone }: { note?: MasterNote; onDone: () => void }) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const [text, setText] = useState(note?.text ?? '');
  const save = async () => {
    if (!text.trim()) return;
    if (await request({ action: 'note_save', noteId: note?.id, text: text.trim() })) onDone();
  };
  return (
    <form
      onSubmit={(event) => { event.preventDefault(); void save(); }}
      className="flex flex-col gap-2 rounded-lg border border-(--accent) bg-(--input-bg) p-2"
    >
      <textarea
        {...telemetryIgnoreAttributes('non_action')}
        autoFocus
        rows={2}
        value={text}
        maxLength={400}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => event.stopPropagation()}
        placeholder={t('master.notes.placeholder')}
        aria-label={t('master.notes.placeholder')}
        className="w-full resize-none bg-transparent px-1 text-sm text-(--input-text) outline-none placeholder:text-(--input-placeholder) max-sm:text-base"
      />
      <div className="flex justify-end gap-2">
        <Button
          {...telemetryClickAttributes('master.note.cancel', 'master')}
          type="button"
          size="sm"
          variant="ghost"
          className={PHONE_TOUCH_TARGET_HEIGHT}
          onClick={onDone}
        >
          {t('master.notes.cancel')}
        </Button>
        <Button
          {...telemetryClickAttributes('master.note.save', 'master')}
          type="submit"
          size="sm"
          disabled={!text.trim()}
          className={PHONE_TOUCH_TARGET_HEIGHT}
        >
          {t('master.notes.save')}
        </Button>
      </div>
    </form>
  );
}
