/**
 * `npm run export:solana`: assembles the public token2022-powers repository (who controls Token-2022
 * mints and what their keys did, from public chain data) in dist/token2022-powers
 * (scripts/export-standalone.ts). Local only: it pushes nothing.
 */
import { SOLANA_PUBLIC_FILES } from './solana-public-files.js';
import { exportStandalone } from './export-standalone.js';

await exportStandalone({ pkg: 'solana', name: 'token2022-powers', files: SOLANA_PUBLIC_FILES });
