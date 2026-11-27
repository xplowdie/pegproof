import { describe, it, expect } from 'vitest';
import { ondoFacts, xstocksFacts, RESERVES_LINE } from '../scripts/issuer-facts-core.js';
import { validateIssuerFacts } from '../api/src/issuer-facts.js';

const CHAINS = [
  { chain_id: 1, listed: 458, with_supply: 458, block: 26_379_768 },
  { chain_id: 56, listed: 458, with_supply: null, block: null },
];
const MANAGER = '0x2c158BC456e027b2AfFCCadF1BDBD9f5fC4c5C8c';

describe('ondoFacts', () => {
  it('names the manager as minter only where the read confirmed it', () => {
    const f = ondoFacts('2026-11-09', CHAINS, { sample: 'TSLAon', managerIsMinter: [{ chain_id: 1, manager: MANAGER, holds: true }, { chain_id: 56, manager: MANAGER, holds: null }] }, null);
    expect(f.minting.text).toContain('GMTokenManager holds MINTER_ROLE on TSLAon (0x2c15…5C8c on Ethereum)');
    expect(f.minting.text).not.toContain('BNB Chain');
    expect(f.reserves_line).toBe(RESERVES_LINE);
    expect(validateIssuerFacts([f])).toEqual([f]);
  });

  it('a failed read leaves the role unconfirmed, in words', () => {
    const f = ondoFacts('2026-11-09', CHAINS, { sample: 'TSLAon', managerIsMinter: [{ chain_id: 1, manager: MANAGER, holds: null }] }, null);
    expect(f.minting.text).toContain('was not confirmed on-chain in this read');
    expect(f.control).toBe('Minting through a manager contract, per the issuer docs');
  });
});

describe('xstocksFacts', () => {
  const TSLAX = '0x8ad3c73f833d3f9a523ab01476625f269aeb7cf0';
  it('states what minter() and multiplierUpdater() returned, sourced to the token', () => {
    const f = xstocksFacts('2026-11-09', CHAINS, {
      sample: 'TSLAx',
      sample_address: TSLAX,
      roles: [{ chain_id: 1, minter: '0x0a930000000000000000000000000000000c4c2a', multiplier_updater: '0x5f7a00000000000000000000000000000000a2ad' }],
    }, null);
    expect(f.minting.text).toBe("TSLAx's minter() returns one address (0x0a93…4c2a on Ethereum).");
    expect(f.minting.source).toBe(`https://etherscan.io/address/${TSLAX}`);
    expect(f.control).toBe('One minter address per token');
    expect(validateIssuerFacts([f])).toEqual([f]);
  });

  it('nothing read: says so', () => {
    const f = xstocksFacts('2026-11-09', CHAINS, { sample: 'TSLAx', sample_address: TSLAX, roles: [{ chain_id: 1, minter: null, multiplier_updater: null }] }, null);
    expect(f.control).toBe('Minter not read yet');
    expect(f.minting.text).toContain('could not be read');
  });
});
