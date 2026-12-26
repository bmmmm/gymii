// The DOM stub the view tests share: enough for innerHTML assertions and for
// firing the handlers a render wired. Every selector resolves, rendered or
// not, so a test must drive view switches explicitly.

/** A classList that remembers, so twoTapConfirm's arm → confirm cycle works. */
const classListStub = () => {
  const set = new Set();
  return {
    add: (c) => set.add(c),
    remove: (c) => set.delete(c),
    toggle: (c, force) => {
      const on = force ?? !set.has(c);
      if (on) set.add(c); else set.delete(c);
      return on;
    },
    contains: (c) => set.has(c),
  };
};

/** One element. Its querySelector hands out a fresh one on every call. */
export const stubEl = (over = {}) => ({
  innerHTML: '',
  value: '',
  textContent: '',
  disabled: false,
  dataset: {},
  style: {},
  attrs: {},
  listeners: {},
  addEventListener(type, fn) { this.listeners[type] = fn; },
  setAttribute(k, v) { this.attrs[k] = v; },
  removeAttribute(k) { delete this.attrs[k]; },
  setPointerCapture() {},
  getBoundingClientRect: () => ({ width: 358 }),
  querySelector: () => stubEl(),
  querySelectorAll: () => [],
  classList: classListStub(),
  ...over,
});

/**
 * An element that hands back the SAME node per selector (kept in `kids`), so
 * a handler registered by a render can be fired, and a test can preset values.
 */
export const stubRoot = (kids = new Map(), child = stubEl) => stubEl({
  querySelector(sel) {
    if (!kids.has(sel)) kids.set(sel, child());
    return kids.get(sel);
  },
});

/** stubRoot all the way down: nested lookups are stable too. */
export const deepStubEl = () => stubRoot(new Map(), deepStubEl);
