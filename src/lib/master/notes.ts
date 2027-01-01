import { randomUUID } from 'node:crypto';
import type { MasterStore } from './store';
import type { MasterNote } from './types';

const MAX_NOTES = 80;
const MAX_NOTE_CHARS = 400;

/** What the user taught the Master: short, visible, and correctable one by one. */
export class NoteBook {
  constructor(
    private readonly store: MasterStore,
    /** `before` is null for a new note. `after` is null for a removed one. */
    private readonly changed: (before: MasterNote | null, after: MasterNote | null) => void,
  ) {}

  list(): MasterNote[] {
    return this.store.data.notes;
  }

  /** Rules for Sessions of this Project. */
  rulesFor(projectId: string): MasterNote[] {
    return this.list().filter((note) => (
      note.kind === 'rule' && (!note.projectId || note.projectId === projectId)
    ));
  }

  /** Changes the user makes themselves are not announced to them. */
  save(note: Omit<MasterNote, 'id' | 'at'> & { id?: string }, announce = true): MasterNote {
    const before = note.id ? this.require(note.id) : null;
    const text = note.text.replace(/\s+/g, ' ').trim().slice(0, MAX_NOTE_CHARS);
    const same = this.list().find((item) => item.text === text && item.projectId === note.projectId);
    if (same && same.id !== note.id) return same;
    if (!before && this.list().length >= MAX_NOTES) {
      throw new Error(`There are already ${MAX_NOTES} notes. Merge or remove some first.`);
    }
    const after: MasterNote = { ...note, id: before?.id ?? randomUUID().slice(0, 6), text, at: Date.now() };
    this.put(before?.id, after);
    if (announce) this.changed(before, after);
    return after;
  }

  remove(id: string, announce = true): void {
    const before = this.require(id);
    this.put(id, null);
    if (announce) this.changed(before, null);
  }

  /** Put a note back to how it was before a change. */
  restore(id: string, before: MasterNote | null): void {
    this.put(id, before);
  }

  private put(id: string | undefined, note: MasterNote | null): void {
    const index = this.list().findIndex((item) => item.id === id);
    const notes = [...this.list()];
    if (index < 0) notes.push(...(note ? [note] : []));
    else notes.splice(index, 1, ...(note ? [note] : []));
    this.store.data.notes = notes;
  }

  private require(id: string): MasterNote {
    const note = this.list().find((item) => item.id === id);
    if (!note) throw new Error(`There is no note ${id}.`);
    return note;
  }
}
