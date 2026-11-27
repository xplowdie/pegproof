import { describe, it, expect, vi, afterEach } from 'vitest';
import { env } from 'cloudflare:test';
import { dispatchRelay, dispatchUrl, parseRelayWorkflow, type RelayWorkflow } from '../src/relay-dispatch.js';

const TOKEN = 'github_pat_SECRET_DO_NOT_LEAK';
const TARGET: RelayWorkflow = { owner: 'example-owner', repo: 'example-ops', workflow: 'cron-relay.yml' };
const TARGET_URL = 'https://api.github.com/repos/example-owner/example-ops/actions/workflows/cron-relay.yml/dispatches';

describe('parseRelayWorkflow', () => {
  it('parses owner/repo/workflow.yml', () => {
    expect(parseRelayWorkflow('example-owner/example-ops/cron-relay.yml')).toEqual(TARGET);
    expect(parseRelayWorkflow('a/b.c_d-e/x.yaml')).toEqual({ owner: 'a', repo: 'b.c_d-e', workflow: 'x.yaml' });
  });

  it.each([
    undefined,
    '',
    ' ',
    'example-owner/example-ops',
    'example-owner/example-ops/cron-relay',
    'example-owner/example-ops/cron-relay.json',
    'example-owner/example-ops/sub/cron-relay.yml',
    '/example-ops/cron-relay.yml',
    'example-owner//cron-relay.yml',
    ' example-owner/example-ops/cron-relay.yml',
    'example-owner/example-ops/cron-relay.yml\n',
    'example-owner/example-ops/cron-relay.yml?x=1',
    'example-owner/../cron-relay.yml',
    'example-owner/./cron-relay.yml',
    'example-owner/example-ops/..yml',
    '-owner/example-ops/cron-relay.yml',
    'owner-/example-ops/cron-relay.yml',
    'ow_ner/example-ops/cron-relay.yml',
    'example%2Fowner/example-ops/cron-relay.yml',
    'a'.repeat(40) + '/example-ops/cron-relay.yml',
  ])('refuses %j (fail closed: no target)', (value) => {
    expect(parseRelayWorkflow(value as string | undefined)).toBeNull();
  });

  it('the value deployed in wrangler.jsonc vars is a valid target', () => {
    const target = parseRelayWorkflow(env.RELAY_WORKFLOW);
    expect(target).not.toBeNull();
    expect(dispatchUrl(target!)).toMatch(/^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\.ya?ml\/dispatches$/);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('dispatchRelay', () => {
  it('POSTs a workflow_dispatch for the relay workflow and reports success on 204', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchSpy);

    expect(await dispatchRelay(TOKEN, TARGET)).toEqual({ kind: 'dispatched' });

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(TARGET_URL);
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(init.headers['User-Agent']).toBeTruthy();
    expect(JSON.parse(init.body)).toEqual({ ref: 'master' });
  });

  it.each([401, 403])('classifies HTTP %i as an auth rejection', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"Bad credentials"}', { status })));
    expect(await dispatchRelay(TOKEN, TARGET)).toEqual({ kind: 'auth-rejected', status });
  });

  it.each([404, 422])('classifies HTTP %i as a missing or disabled workflow', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"message":"Not Found"}', { status })));
    expect(await dispatchRelay(TOKEN, TARGET)).toEqual({ kind: 'workflow-missing', status });
  });

  it.each([429, 500, 503])('treats HTTP %i as a plain failure, reporting the status only', async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(`body mentioning ${TOKEN}`, { status })));
    const outcome = await dispatchRelay(TOKEN, TARGET);
    expect(outcome).toEqual({ kind: 'failed', reason: `HTTP ${status}` });
  });

  it('turns a network error into a failure with the token redacted', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error(`socket hang up (Authorization: Bearer ${TOKEN})`)));
    const outcome = await dispatchRelay(TOKEN, TARGET);
    expect(outcome.kind).toBe('failed');
    expect(JSON.stringify(outcome)).not.toContain(TOKEN);
    expect(JSON.stringify(outcome)).toContain('GH_DISPATCH_TOKEN_REDACTED');
  });
});
