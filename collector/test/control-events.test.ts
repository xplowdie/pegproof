import { describe, it, expect } from 'vitest';
import { keccak256, toEventSelector, toHex } from 'viem';
import { CONTROL_TOPICS, MULTIPLIER_TOPICS, REGISTRY_FIRST_BLOCK, ROLE_NAMES, ROLE_REGISTRY, decodeControlLog, decodeMultiplierLog } from '../src/control-events.js';

// Logs as HyperSync returned them from Robinhood's role registry on 2026-11-18.
const BLOCKED = {
  log_index: 0,
  transaction_hash: '0x34ade022b651c60d33f167def1aaa7e3fe7fc27d3d2a13b447b89f182f953d8b',
  block_number: 43543,
  address: '0xe10b6f6b275de231345c20d14ab812db62151b00',
  data: '0x',
  topic0: '0x75e91ce73c1d3352d8dd3610443539cd33dfe13b1de8f8caae54ec26dd0dc9cb',
  topic1: '0x00000000000000000000000019aa5fe80d33a56d56c78e82ea5e50e5d80b4dff',
};
const GRANTED = {
  log_index: 2,
  transaction_hash: '0x50d52c88de0912bade41f9daa8ef7f4c54d15d434558c77b2a3f829aaa0ab6aa',
  block_number: 95361240,
  address: '0xe10b6f6b275de231345c20d14ab812db62151b00',
  data: '0x',
  topic0: '0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d',
  topic1: '0x9f2df0fed2c77648de5860a4cc508cd0818c85b8b8a1ab4ceeef8d981c8956a6',
  topic2: '0x00000000000000000000000013643b89b19245201b29d556edde5cf18f749c08',
  topic3: '0x000000000000000000000000d6f8378f8e440c65f8382f5f2728c78dfd55b66d',
};
const PAUSED = {
  log_index: 0,
  transaction_hash: '0x04b200d0fc66e443d7f6765267a9c271cffc9f8d3fc7a2d48cbe9587123d6bd5',
  block_number: 611101,
  address: '0xe10b6f6b275de231345c20d14ab812db62151b00',
  data: '0x',
  topic0: '0x9e87fac88ff661f02d44f95383c817fece4bce600a3dab7a54406878b965e752',
};
const UPGRADED = {
  log_index: 0,
  transaction_hash: '0xd97e3d6483547c0b5ec7d0b83df3bd2cbff5a978a012e599513274e6257107a9',
  block_number: 7796,
  address: '0xe10b6f6b275de231345c20d14ab812db62151b00',
  data: '0x',
  topic0: '0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b',
  topic1: '0x000000000000000000000000b35490d6f9163de4f80d88dc75c3516eb64c5ae2',
};
const TS = '2026-06-08T20:01:33.000Z';

describe('control events of Robinhood’s role registry', () => {
  it('names the registry and where its history starts', () => {
    expect(ROLE_REGISTRY).toBe('0xe10b6f6b275de231345c20d14ab812db62151b00');
    expect(REGISTRY_FIRST_BLOCK).toBe(7_662);
  });

  it('the topics are the selectors of the seven events', () => {
    expect(CONTROL_TOPICS).toEqual({
      Blocked: toEventSelector('Blocked(address)'),
      Unblocked: toEventSelector('Unblocked(address)'),
      Paused: toEventSelector('Paused()'),
      Unpaused: toEventSelector('Unpaused()'),
      Upgraded: toEventSelector('Upgraded(address)'),
      RoleGranted: toEventSelector('RoleGranted(bytes32,address,address)'),
      RoleRevoked: toEventSelector('RoleRevoked(bytes32,address,address)'),
    });
  });

  it('knows the thirteen role names and the default admin', () => {
    expect(ROLE_NAMES[keccak256(toHex('MINTER_ROLE'))]).toBe('MINTER_ROLE');
    expect(ROLE_NAMES['0x' + '0'.repeat(64)]).toBe('DEFAULT_ADMIN_ROLE');
    expect(Object.keys(ROLE_NAMES)).toHaveLength(13);
  });

  it('decodes a block', () => {
    expect(decodeControlLog(BLOCKED, TS)).toEqual({
      tx_hash: BLOCKED.transaction_hash,
      log_index: 0,
      block: 43543,
      ts: TS,
      contract: ROLE_REGISTRY,
      event: 'Blocked',
      role: null,
      account: '0x19aa5fe80d33a56d56c78e82ea5e50e5d80b4dff',
      sender: null,
    });
  });

  it('decodes a role grant with its role name, account and sender', () => {
    expect(decodeControlLog(GRANTED, TS)).toMatchObject({
      event: 'RoleGranted',
      role: 'MINTER_ROLE',
      account: '0x13643b89b19245201b29d556edde5cf18f749c08',
      sender: '0xd6f8378f8e440c65f8382f5f2728c78dfd55b66d',
    });
  });

  it('an unknown role keeps its hash', () => {
    const odd = { ...GRANTED, topic1: '0x' + 'ab'.repeat(32) };
    expect(decodeControlLog(odd, TS)?.role).toBe('0x' + 'ab'.repeat(32));
  });

  it('decodes a pause with no account, and an upgrade with its implementation as the account', () => {
    expect(decodeControlLog(PAUSED, TS)).toMatchObject({ event: 'Paused', account: null, role: null, sender: null });
    expect(decodeControlLog(UPGRADED, TS)).toMatchObject({ event: 'Upgraded', account: '0xb35490d6f9163de4f80d88dc75c3516eb64c5ae2' });
  });

  it('ignores another contract and an unknown event', () => {
    expect(decodeControlLog({ ...BLOCKED, address: '0x0000000000000000000000000000000000000001' }, TS)).toBeNull();
    expect(decodeControlLog({ ...BLOCKED, topic0: '0x' + '11'.repeat(32) }, TS)).toBeNull();
  });
});

// A scheduled x3 change of SOXX, with the values the chain emitted.
const SOXX = '0x75742c18bc1f1c5c5f448f4c9d9c6f66dafaaa38';
const TOKENS = new Set([SOXX]);
const words = (...v: bigint[]) => '0x' + v.map((x) => x.toString(16).padStart(64, '0')).join('');
const SOXX_X3 = {
  log_index: 18,
  transaction_hash: '0x9120b4256309caa0ba67b4496e53cd6c08ea4168450d952525f85c79c4d2620f',
  block_number: 105928538,
  address: '0x75742C18bc1f1c5c5f448f4c9d9c6f66dafaaa38',
  data: words(1000450838210425960n, 3001352514631277879n, 1793802600n),
  topic0: '0x2205df4534432b2f60654a3fdb48737ffdaf3e9edb1a498bd985bc026b15b055',
};
const SENT = '2026-11-04T13:16:31.000Z';

describe('multiplier events of the registry tokens', () => {
  it("the three selectors are the ones the multiplier worker read Robinhood's events with", () => {
    expect(MULTIPLIER_TOPICS).toEqual({
      UIMultiplierUpdated: '0x2205df4534432b2f60654a3fdb48737ffdaf3e9edb1a498bd985bc026b15b055',
      UIMultiplierUpdateCancelled: '0x883856335ba5f60c18b9817c4505d3c7d3f6223dcf39516b30c508c46a5e1cad',
      MultiplierUpdated: '0x4dbe4840d7465bd162f67814cea0b519567a2e0e578bcde61e7f4ced361e5a3d',
    });
  });

  it("SOXX's scheduled x3 decodes to its old, new and effective time", () => {
    expect(decodeMultiplierLog(SOXX_X3, SENT, TOKENS)).toEqual({
      tx_hash: '0x9120b4256309caa0ba67b4496e53cd6c08ea4168450d952525f85c79c4d2620f',
      log_index: 18,
      block: 105928538,
      ts: SENT,
      token: SOXX,
      event: 'UIMultiplierUpdated',
      old: '1000450838210425960',
      new: '3001352514631277879',
      effective_at: 1793802600,
    });
  });

  it('a cancelled change and a direct update carry no old value', () => {
    const cancelled = decodeMultiplierLog(
      { ...SOXX_X3, topic0: MULTIPLIER_TOPICS.UIMultiplierUpdateCancelled, data: words(3001352514631277879n, 1793802600n) },
      SENT,
      TOKENS
    );
    expect(cancelled).toMatchObject({ event: 'UIMultiplierUpdateCancelled', old: null, new: '3001352514631277879', effective_at: 1793802600 });
    const direct = decodeMultiplierLog({ ...SOXX_X3, topic0: MULTIPLIER_TOPICS.MultiplierUpdated, data: words(2n * 10n ** 18n) }, SENT, TOKENS);
    expect(direct).toMatchObject({ event: 'MultiplierUpdated', old: null, new: '2000000000000000000', effective_at: Date.parse(SENT) / 1000 });
  });

  it('a contract outside the registry tokens, another topic or short data decodes to nothing', () => {
    expect(decodeMultiplierLog({ ...SOXX_X3, address: '0x00000000000000000000000000000000000000aa' }, SENT, TOKENS)).toBeNull();
    expect(decodeMultiplierLog({ ...SOXX_X3, topic0: CONTROL_TOPICS.Paused }, SENT, TOKENS)).toBeNull();
    expect(decodeMultiplierLog({ ...SOXX_X3, data: words(1n, 2n) }, SENT, TOKENS)).toBeNull();
  });
});
