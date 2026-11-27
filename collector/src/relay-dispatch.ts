/**
 * Triggers the ingest relay, a GitHub Actions workflow named by the `RELAY_WORKFLOW` var
 * (`owner/repo/workflow.yml`), from the worker's own cron.
 *
 * Why: the public RPC rate-limits this worker's egress IPs, so `eth_getLogs` is fetched by the
 * relay from GitHub runner IPs and handed back through the guarded `/__ingest*` routes. GitHub's
 * own `schedule:` trigger for that workflow is best-effort and in practice fires every few hours,
 * and is switched off entirely after 60 days without repository activity. A `workflow_dispatch`
 * call is not subject to either, and the worker's cron is reliable, so the worker asks for a run
 * on every tick instead of waiting for GitHub's clock.
 */

const DISPATCH_REF = 'master';
const DISPATCH_TIMEOUT_MS = 8_000;

/** The workflow to dispatch, from the `RELAY_WORKFLOW` var. */
export interface RelayWorkflow {
  owner: string;
  repo: string;
  workflow: string;
}

/** GitHub's own rules: alphanumerics and single inner hyphens, at most 39 characters. */
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const WORKFLOW_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\.ya?ml$/;

/**
 * Parses `owner/repo/workflow.yml` strictly; anything else (unset, empty, extra segments,
 * whitespace, `.`/`..`, a query or an encoded character) is null, and the caller does not dispatch.
 * Each part ends up in a URL path, so nothing outside these character sets is accepted.
 */
export function parseRelayWorkflow(value: string | undefined): RelayWorkflow | null {
  if (typeof value !== 'string') return null;
  const parts = value.split('/');
  if (parts.length !== 3) return null;
  const [owner, repo, workflow] = parts;
  if (!OWNER_RE.test(owner)) return null;
  if (!REPO_RE.test(repo) || repo === '.' || repo === '..') return null;
  if (!WORKFLOW_RE.test(workflow)) return null;
  return { owner, repo, workflow };
}

export function dispatchUrl(target: RelayWorkflow): string {
  return `https://api.github.com/repos/${target.owner}/${target.repo}/actions/workflows/${target.workflow}/dispatches`;
}

const TOKEN_PLACEHOLDER = 'GH_DISPATCH_TOKEN_REDACTED';

export type DispatchOutcome =
  /** GitHub accepted the dispatch (HTTP 204); a relay run is starting. */
  | { kind: 'dispatched' }
  /** HTTP 401/403: the token is expired, revoked or lacks the permission. Needs a human. */
  | { kind: 'auth-rejected'; status: number }
  /**
   * HTTP 404/422: GitHub hides a repo the token cannot see behind a 404, and answers 422 for a
   * workflow that is disabled or has no dispatch trigger; a renamed workflow file is a 404. Either
   * way the relay has silently stopped being triggered and someone must look at the workflow's repo.
   */
  | { kind: 'workflow-missing'; status: number }
  /** Any other non-2xx answer (rate limit, 5xx). Retried next tick. */
  | { kind: 'failed'; reason: string };

/** Strips the token from any text that could carry it (a thrown fetch error echoing a header). */
function redact(text: string, token: string): string {
  return token ? text.replaceAll(token, TOKEN_PLACEHOLDER) : text;
}

/**
 * Never throws and never includes the token or the response body in what it returns: a network
 * failure, a timeout and a non-2xx status all come back as a value the caller can note.
 */
export async function dispatchRelay(token: string, target: RelayWorkflow): Promise<DispatchOutcome> {
  try {
    const response = await fetch(dispatchUrl(target), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        // GitHub rejects API requests that carry no User-Agent.
        'User-Agent': 'pegproof-collector',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ ref: DISPATCH_REF }),
      signal: AbortSignal.timeout(DISPATCH_TIMEOUT_MS),
    });
    if (response.status >= 200 && response.status < 300) return { kind: 'dispatched' };
    if (response.status === 401 || response.status === 403) return { kind: 'auth-rejected', status: response.status };
    if (response.status === 404 || response.status === 422) return { kind: 'workflow-missing', status: response.status };
    return { kind: 'failed', reason: `HTTP ${response.status}` };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { kind: 'failed', reason: redact(message, token) };
  }
}
