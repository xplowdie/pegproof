/** Reads curated/*.json, validates each file (any problem stops the build), writes src/curated.gen.ts.
 * Run: npm run gen. */
import { readFile, writeFile } from 'node:fs/promises';
import { validateCorporateActions } from '../../registry/src/corporate-actions.js';
import { validateMintersHistory } from '../src/minters-history.js';
import { validateOpenQuestions } from '../src/open-questions.js';
import { validateIssuerFacts } from '../src/issuer-facts.js';
import { ISSUER_IDS } from '../src/pill-types.js';
import { validateMarketValues } from '../src/market-values.js';
import { renderCuratedGenTs } from './curated-build.js';

const read = async (name: string): Promise<unknown> => JSON.parse(await readFile(new URL(`../../curated/${name}`, import.meta.url), 'utf8'));

const corporateActions = validateCorporateActions(await read('corporate-actions.json'));
const openQuestions = validateOpenQuestions(await read('open-questions.json'));
const mintersHistory = validateMintersHistory(await read('minters-history.json'));
const marketValues = validateMarketValues(await read('market-values.json'));
const issuerFacts = validateIssuerFacts(await Promise.all(ISSUER_IDS.map((id) => read(`issuer-facts/${id}.json`))));

await writeFile(new URL('../src/curated.gen.ts', import.meta.url), renderCuratedGenTs({ corporateActions, openQuestions, mintersHistory, issuerFacts, marketValues }));
console.log(
  `gen-curated: ${corporateActions.actions.length} corporate actions, ${corporateActions.reviews.length} reviews, ` +
    `${openQuestions.length} open questions, Minters history through block ${mintersHistory.through_block}, ` +
    `facts for ${issuerFacts.map((f) => `${f.issuer} (${f.read_on})`).join(', ')}, market values of ${marketValues.data_time}`
);
