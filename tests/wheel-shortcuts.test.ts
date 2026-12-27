import assert from 'node:assert/strict';
import test from 'node:test';

import { SHORTCUT_REGISTRY } from '@/lib/keyboard/registry';
import { bindWheelShortcuts, createWheelStepper, isWheelShortcut, matchesWheelShortcut } from '@/lib/keyboard/wheel-shortcuts';

const wheel = (overrides: Partial<WheelEvent> = {}) => ({
  deltaX: 0, deltaY: 100, deltaMode: 0, timeStamp: 0,
  altKey: false, ctrlKey: false, metaKey: false, shiftKey: false,
  ...overrides,
});

test('Alt+wheel defaults move to the previous and next tab', () => {
  const previous = SHORTCUT_REGISTRY['prev-tab-wheel'].default;
  const next = SHORTCUT_REGISTRY['next-tab-wheel'].default;
  assert.ok(isWheelShortcut(previous) && isWheelShortcut(next));
  assert.equal(matchesWheelShortcut(next, wheel({ altKey: true }), false), true);
  assert.equal(matchesWheelShortcut(previous, wheel({ altKey: true, deltaY: -100 }), false), true);
  assert.equal(matchesWheelShortcut(next, wheel({ altKey: true, deltaY: -100 }), false), false);
});

test('modifiers must match exactly and a bare wheel never matches', () => {
  assert.equal(matchesWheelShortcut('Alt+WheelDown', wheel(), false), false);
  assert.equal(matchesWheelShortcut('Alt+WheelDown', wheel({ altKey: true, ctrlKey: true }), false), false);
  assert.equal(matchesWheelShortcut('WheelDown', wheel(), false), false);
  assert.equal(matchesWheelShortcut('$mod+WheelDown', wheel({ ctrlKey: true }), false), true);
  assert.equal(matchesWheelShortcut('$mod+WheelDown', wheel({ metaKey: true }), true), true);
  // Shift reports a vertical wheel as deltaX.
  assert.equal(matchesWheelShortcut('Shift+WheelDown', wheel({ shiftKey: true, deltaX: 100, deltaY: 0 }), false), true);
});

test('counts notches, including ones merged into a single event', () => {
  const notch = createWheelStepper();
  assert.equal(notch({ ...wheel({ timeStamp: 0 }), wheelDeltaY: -120 }), 1);
  assert.equal(notch({ ...wheel({ timeStamp: 200, deltaY: 300 }), wheelDeltaY: -360 }), 3);
});

test('a notch is one step at any display scale', () => {
  // Values Chromium reports for one notch at each scale.
  for (const [scale, wheelDeltaY] of [[1, -120], [1.25, -96], [1.5, -80], [2, -60]] as const) {
    const step = createWheelStepper(() => scale);
    for (let i = 0; i < 3; i += 1) {
      assert.equal(step({ ...wheel({ timeStamp: i * 100, deltaY: 100 / scale }), wheelDeltaY }), 1);
    }
  }
});

test('small trackpad deltas accumulate into steps', () => {
  const trackpad = createWheelStepper();
  const steps = Array.from({ length: 12 }, (_, i) => (
    trackpad({ ...wheel({ timeStamp: i * 16, deltaY: 10 }), wheelDeltaY: -30 })
  ));
  assert.equal(steps.reduce((sum, count) => sum + count, 0), 3);
});

test('a held modifier survives the rebinding that each tab switch causes', () => {
  const target = Object.assign(new EventTarget(), { devicePixelRatio: 1 });
  Object.defineProperty(globalThis, 'window', { value: target, configurable: true });
  const send = (type: string, fields: object) => {
    const { timeStamp: _readOnly, ...init } = wheel();
    return target.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), init, fields));
  };
  let steps = 0;
  let unbind = () => {};
  const bind = () => {
    unbind();
    unbind = bindWheelShortcuts(new Map([['Alt+WheelDown', () => { steps += 1; }]]), false);
  };
  bind();

  // React rebinds after the handler has run, once the new tab has rendered.
  const turn = () => {
    send('wheel', { altKey: true, wheelDeltaY: -120 });
    bind();
  };
  send('wheel', { wheelDeltaY: -120 });
  assert.equal(steps, 0);
  send('keydown', { key: 'Alt', altKey: true });
  turn();
  turn();
  turn();
  assert.equal(steps, 3);
  // The Alt release that ends the turn must not open the window menu.
  assert.equal(send('keyup', { key: 'Alt' }), false);
  turn();
  assert.equal(steps, 3);
  unbind();
});
