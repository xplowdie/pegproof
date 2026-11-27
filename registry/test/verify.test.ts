import { describe, it, expect } from 'vitest';
import { createPublicClient, custom, encodeAbiParameters, keccak256, toHex, padHex } from 'viem';
import { verifyToken } from '../src/verify.js';

const CODE = '0x6001600101' as const;
const ADDR = '0x72EAd0C700F07B645a8f91badd82be5C545b9D37' as const;

const str = (s: string) => encodeAbiParameters([{ type: 'string' }], [s]);
const u256 = (n: bigint) => padHex(toHex(n), { size: 32 });

function mockClient(code: `0x${string}`) {
  return createPublicClient({ transport: custom({ request: async ({ method, params }: any) => {
    if (method === 'eth_getCode') return code;
    if (method === 'eth_blockNumber') return '0x312d00';
    if (method === 'eth_call') {
      const sel = (params[0].data as string).slice(0, 10);
      if (sel === '0x06fdde03') return str('NVIDIA Robinhood Coin');
      if (sel === '0x95d89b41') return str('NVDA');
      if (sel === '0x313ce567') return u256(18n);
      if (sel === '0x18160ddd') return u256(10n ** 27n);
      throw new Error(`unmocked selector ${sel}`);
    }
    throw new Error(`unmocked method ${method}`);
  }})});
}

describe('verifyToken', () => {
  it('returns on-chain facts with stringified supply and bytecode hash', async () => {
    const facts = await verifyToken(mockClient(CODE), ADDR);
    expect(facts).toEqual({
      address: ADDR, name: 'NVIDIA Robinhood Coin', symbol: 'NVDA', decimals: 18,
      totalSupply: (10n ** 27n).toString(), bytecodeHash: keccak256(CODE), asOfBlock: String(0x312d00),
    });
  });
  it('throws for an address with no code', async () => {
    await expect(verifyToken(mockClient('0x'), ADDR)).rejects.toThrow(/no contract code/);
  });
});
