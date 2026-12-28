import { create } from 'zustand';

/**
 * Where the tab bar lets the active Session put its actions on a phone.
 *
 * There the Session header folds into the tab bar so the two share one row. The
 * header owns the actions and their state, the tab bar owns the row, so the
 * header portals into this element.
 */
export const usePhoneSessionActionsSlotStore = create<{
  slot: HTMLElement | null;
  setSlot: (slot: HTMLElement | null) => void;
}>((set) => ({
  slot: null,
  setSlot: (slot) => set({ slot }),
}));
