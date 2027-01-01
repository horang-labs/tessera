'use client';

import { useSyncExternalStore } from 'react';

/** A phone's keyboard takes more of the screen than any browser bar does. */
const MAX_HEIGHT_RATIO = 0.7;

function isTyping(): boolean {
  const focused = document.activeElement;
  return focused instanceof HTMLElement
    && (focused.isContentEditable || focused.matches('input, textarea'))
    // Closing the keyboard leaves the field focused, so focus alone does not tell.
    && (window.visualViewport?.height ?? window.innerHeight) < window.screen.height * MAX_HEIGHT_RATIO;
}

function subscribe(changed: () => void): () => void {
  window.addEventListener('resize', changed);
  window.visualViewport?.addEventListener('resize', changed);
  document.addEventListener('focusin', changed);
  document.addEventListener('focusout', changed);
  return () => {
    window.removeEventListener('resize', changed);
    window.visualViewport?.removeEventListener('resize', changed);
    document.removeEventListener('focusin', changed);
    document.removeEventListener('focusout', changed);
  };
}

/** Whether the on-screen keyboard is open for a field of this page. */
export function usePhoneTyping(): boolean {
  return useSyncExternalStore(subscribe, isTyping, () => false);
}
