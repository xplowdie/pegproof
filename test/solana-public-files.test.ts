import { SOLANA_PUBLIC_FILES } from '../scripts/solana-public-files.js';
import { describePublicFiles } from './helpers/public-files.js';

describePublicFiles({ name: 'token2022-powers', pkg: 'solana', files: SOLANA_PUBLIC_FILES, workerSide: /from 'cloudflare:|from '[^']*\/(env|store|tick|index)\.js'|from '[^']*lists\.gen/ });
