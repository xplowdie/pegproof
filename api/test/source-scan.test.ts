/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';

/** Every api source file, as text (Vite's glob import: workerd itself has no filesystem). */
const SOURCES = import.meta.glob('../src/**/*.ts', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

const filesNaming = (name: string) =>
  Object.entries(SOURCES)
    .filter(([, text]) => new RegExp(`\\b${name}\\b`).test(text))
    .map(([path]) => path.replace('../src/', ''))
    .sort();

describe('source scan: the B20 and multiplier databases', () => {
  it('reads the sources', () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(30);
  });

  it('B20_DB is named only by its read file and env.ts', () => {
    expect(filesNaming('B20_DB')).toEqual(['b20-read.ts', 'env.ts']);
  });

  it('MULT_DB is named only by its read file and env.ts', () => {
    expect(filesNaming('MULT_DB')).toEqual(['env.ts', 'mult-read.ts']);
  });

  it('the two read files never write', () => {
    for (const f of ['../src/b20-read.ts', '../src/mult-read.ts']) {
      expect(SOURCES[f], f).toBeDefined();
      expect(SOURCES[f]).not.toMatch(/\b(INSERT|UPDATE|DELETE|CREATE|DROP|REPLACE)\b/);
    }
  });
});
