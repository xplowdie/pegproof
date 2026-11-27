import { describe, it, expect } from 'vitest';
import { workerDeps } from '../src/index.js';

describe("the Worker's fetch", () => {
  it('survives a call as a method of another object, as fetchLogs makes it (workerd: Illegal invocation)', async () => {
    const opts = { fetchFn: workerDeps().fetchFn };
    // Nothing listens on port 1: any failure but an Illegal invocation means the call reached the network.
    const err = await opts.fetchFn('http://127.0.0.1:1/').then(() => null, (e: unknown) => e);
    expect(String(err)).not.toMatch(/Illegal invocation/);
  });
});
