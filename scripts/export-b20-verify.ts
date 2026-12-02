/**
 * `npm run export:b20`: assembles the public b20-verify repository (Coinbase B20 checks, rebuilt from
 * public data) in dist/b20-verify (scripts/export-standalone.ts). Local only: it pushes nothing.
 */
import { B20_PUBLIC_FILES } from './b20-public-files.js';
import { exportStandalone } from './export-standalone.js';

await exportStandalone({ pkg: 'b20', name: 'b20-verify', files: B20_PUBLIC_FILES });
