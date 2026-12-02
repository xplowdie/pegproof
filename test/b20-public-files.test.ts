import { B20_PUBLIC_FILES } from '../scripts/b20-public-files.js';
import { describePublicFiles } from './helpers/public-files.js';

describePublicFiles({ name: 'b20-verify', pkg: 'b20', files: B20_PUBLIC_FILES, workerSide: /from 'cloudflare:|\/env\.js'|\/ingest\.js'|\/index\.js'|public-summary-store/ });
