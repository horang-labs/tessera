/**
 * Mouse-wheel shortcuts: a wheel notch written as the main key of a shortcut
 * string, e.g. 'Alt+WheelUp'. tinykeys only understands keydown, so these are
 * bound here instead.
 */

export type WheelKey = 'WheelUp' | 'WheelDown';

type WheelModifiers = Pick<WheelEvent, 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>;

type WheelTravel = Pick<WheelEvent, 'deltaX' | 'deltaY' | 'timeStamp'> & {
  wheelDeltaX?: number;
  wheelDeltaY?: number;
};

/** One mouse notch in `wheelDelta` units; 40px of trackpad travel reports the same. */
const WHEEL_NOTCH = 120;
/** Keeps trackpad momentum from racing through every tab. */
const WHEEL_STEP_INTERVAL_MS = 30;
/** A pause this long starts a new gesture. */
const WHEEL_IDLE_MS = 200;

export function isWheelShortcut(shortcut: string): boolean {
  return /(^|\+)Wheel(Up|Down)$/.test(shortcut);
}

/** Shift turns a vertical wheel into deltaX on some platforms. */
function wheelDelta(event: Pick<WheelEvent, 'deltaX' | 'deltaY'>): number {
  return event.deltaY || event.deltaX;
}

export function wheelKeyOf(event: Pick<WheelEvent, 'deltaX' | 'deltaY'>): WheelKey | null {
  const delta = wheelDelta(event);
  if (delta === 0) return null;
  return delta < 0 ? 'WheelUp' : 'WheelDown';
}

export function hasWheelModifier(event: WheelModifiers): boolean {
  return event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
}

export function matchesWheelShortcut(
  shortcut: string,
  event: WheelModifiers & Pick<WheelEvent, 'deltaX' | 'deltaY'>,
  isMac: boolean,
): boolean {
  const parts = shortcut.split('+');
  if (parts.pop() !== wheelKeyOf(event)) return false;
  const mods = new Set(parts.map((part) => (part === '$mod' ? (isMac ? 'Meta' : 'Control') : part)));
  // A bare wheel must keep scrolling.
  return mods.size > 0
    && mods.has('Alt') === event.altKey
    && mods.has('Control') === event.ctrlKey
    && mods.has('Meta') === event.metaKey
    && mods.has('Shift') === event.shiftKey;
}

/**
 * Turns wheel events into whole steps. A busy page receives several notches
 * merged into one event, so a single event can be worth more than one step.
 *
 * Chromium divides a notch by the display scale (120 becomes 80 at 150%), so
 * `getScale` has to put it back.
 */
export function createWheelStepper(getScale: () => number = () => 1) {
  let travel = 0;
  let lastEventAt = -Infinity;
  let lastStepAt = -Infinity;

  return function countSteps(event: WheelTravel): number {
    const amount = Math.abs(event.wheelDeltaY || event.wheelDeltaX || wheelDelta(event) * 1.2)
      * getScale() * Math.sign(wheelDelta(event));
    if (event.timeStamp - lastEventAt > WHEEL_IDLE_MS || Math.sign(amount) !== Math.sign(travel)) travel = 0;
    lastEventAt = event.timeStamp;
    travel += amount;
    if (event.timeStamp - lastStepAt < WHEEL_STEP_INTERVAL_MS) return 0;
    const steps = Math.floor(Math.abs(travel) / WHEEL_NOTCH + 0.1);
    if (steps === 0) return 0;
    travel = 0;
    lastStepAt = event.timeStamp;
    return steps;
  };
}

// Shortcuts are rebound whenever the active panel changes, which a wheel
// shortcut itself causes. The held keys have to outlive that rebinding, or only
// the first notch of a turn would count.
let modifierHeld = false;
let altUsedByWheel = false;

/**
 * Binds wheel shortcuts on the window, ahead of terminals and scroll areas.
 *
 * Cancelling a wheel needs a non-passive listener, and a permanent one would
 * make every scroll in the app wait for the main thread. It is attached only
 * while a modifier is held.
 */
export function bindWheelShortcuts(
  bindings: ReadonlyMap<string, () => void>,
  isMac: boolean,
): () => void {
  const countSteps = createWheelStepper(() => window.devicePixelRatio || 1);
  let attached = false;

  const onWheel = (event: WheelEvent) => {
    for (const [shortcut, handler] of bindings) {
      if (!matchesWheelShortcut(shortcut, event, isMac)) continue;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.altKey) altUsedByWheel = true;
      for (let steps = countSteps(event); steps > 0; steps -= 1) handler();
      return;
    }
  };
  const attach = () => {
    if (attached) return;
    attached = true;
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
  };
  const detach = () => {
    if (!attached) return;
    attached = false;
    window.removeEventListener('wheel', onWheel, { capture: true });
  };
  const onKeyDown = (event: KeyboardEvent) => {
    modifierHeld = hasWheelModifier(event);
    if (modifierHeld) attach();
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (event.key === 'Alt' && altUsedByWheel) {
      // Releasing a lone Alt moves focus to the browser or window menu.
      altUsedByWheel = false;
      event.preventDefault();
    }
    modifierHeld = hasWheelModifier(event);
    if (!modifierHeld) detach();
  };
  const onBlur = () => {
    modifierHeld = false;
    altUsedByWheel = false;
    detach();
  };

  if (modifierHeld) attach();
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', onBlur);
  return () => {
    detach();
    window.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', onBlur);
  };
}
