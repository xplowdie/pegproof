import { describe, it, expect } from 'vitest';
import { THEME_HEAD_SCRIPT, THEME_STORAGE_KEY, THEME_TOGGLE_SCRIPT } from '../api/src/render/theme.js';

/**
 * The two inline theme scripts, executed against stand-ins for `document` and `localStorage`.
 * Plain Node, because the Workers runtime the api suite runs in refuses code built from strings.
 */
function fakeRoot() {
  const attrs = new Map<string, string>();
  return {
    attrs,
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => void attrs.set(k, v),
    removeAttribute: (k: string) => void attrs.delete(k),
  };
}

function memoryStorage(initial: Record<string, string> = {}) {
  const m = new Map(Object.entries(initial));
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
}

const denied = () => {
  throw new Error('storage denied');
};
const throwingStorage = { getItem: denied, setItem: denied, removeItem: denied };

function runHead(storage: unknown) {
  const root = fakeRoot();
  new Function('document', 'localStorage', THEME_HEAD_SCRIPT)({ documentElement: root }, storage);
  return root;
}

function runToggle(storage: unknown, saved?: 'dark' | 'light') {
  const root = fakeRoot();
  if (saved) root.setAttribute('data-theme', saved);
  let onClick: (() => void) | null = null;
  const btn = {
    hidden: true,
    title: '',
    attrs: new Map<string, string>(),
    setAttribute(k: string, v: string) {
      this.attrs.set(k, v);
    },
    addEventListener(_type: string, f: () => void) {
      onClick = f;
    },
  };
  const events: string[] = [];
  const doc = {
    documentElement: root,
    getElementById: (id: string) => (id === 'theme-toggle' ? btn : null),
    dispatchEvent: (e: Event) => {
      events.push(e.type);
      return true;
    },
  };
  new Function('document', 'localStorage', THEME_TOGGLE_SCRIPT)(doc, storage);
  return { root, btn, events, click: () => onClick!() };
}

describe('theme script in <head>', () => {
  it('applies a saved dark choice before the first paint', () => {
    expect(runHead(memoryStorage({ [THEME_STORAGE_KEY]: 'dark' })).attrs.get('data-theme')).toBe('dark');
  });

  it('stays light when light, nothing, or something unknown is saved', () => {
    expect(runHead(memoryStorage({ [THEME_STORAGE_KEY]: 'light' })).attrs.has('data-theme')).toBe(false);
    expect(runHead(memoryStorage()).attrs.has('data-theme')).toBe(false);
    expect(runHead(memoryStorage({ [THEME_STORAGE_KEY]: 'sepia' })).attrs.has('data-theme')).toBe(false);
  });

  it('stays light when storage throws, and never throws itself', () => {
    expect(() => runHead(throwingStorage)).not.toThrow();
    expect(runHead(throwingStorage).attrs.has('data-theme')).toBe(false);
  });
});

describe('theme toggle', () => {
  it('shows the button, pressed when the page is dark', () => {
    const dark = runToggle(memoryStorage(), 'dark');
    expect(dark.btn.hidden).toBe(false);
    expect(dark.btn.attrs.get('aria-pressed')).toBe('true');
    expect(runToggle(memoryStorage()).btn.attrs.get('aria-pressed')).toBe('false');
  });

  it('flips light and dark, saving each choice and announcing it', () => {
    const storage = memoryStorage();
    const t = runToggle(storage);
    t.click();
    expect(t.root.attrs.get('data-theme')).toBe('dark');
    expect(storage.m.get(THEME_STORAGE_KEY)).toBe('dark');
    expect(t.btn.attrs.get('aria-pressed')).toBe('true');
    t.click();
    expect(t.root.attrs.has('data-theme')).toBe(false);
    expect(storage.m.get(THEME_STORAGE_KEY)).toBe('light');
    expect(t.btn.attrs.get('aria-pressed')).toBe('false');
    expect(t.events).toEqual(['pegproof-theme', 'pegproof-theme']);
  });

  it('still flips when storage throws', () => {
    const t = runToggle(throwingStorage);
    expect(() => t.click()).not.toThrow();
    expect(t.root.attrs.get('data-theme')).toBe('dark');
    t.click();
    expect(t.root.attrs.has('data-theme')).toBe(false);
  });
});
