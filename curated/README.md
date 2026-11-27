# curated/

Data pegproof curates by hand for the comparison site: corporate actions and per-transaction reviews behind
the Multiplier pill, open questions behind the blue "?" pills, the Minters history pass, issuer facts, market
values, and the dated copies of other issuers' published token lists. `api/scripts/gen-curated.ts` validates
it and writes `api/src/curated.gen.ts`.

Before launch it held internal findings, so a `.prelaunch` marker kept it out of both public exports
(nothing here is under `registry/`, exported whole to rwa-registry, and `npm run export:source` refused while
`.prelaunch` was committed). The marker was removed at launch (2026-11-26) after a last read for internal notes.
