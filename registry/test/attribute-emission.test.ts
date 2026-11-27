import { describe, it, expect } from 'vitest';
import {
  attributeEmission,
  attributeBurnOrigin,
  projectTransferShareAfterBackfill,
  computeAttributions,
  MIN_MINT_SHARE,
  MIN_MINT_EVENTS,
  MAX_TRANSFER_SHARE_AFTER_BACKFILL,
  ROBINHOOD_EMISSION_ADDRESSES,
} from '../../collector/scripts/attribute-emission.mjs';

/**
 * The declarative attribution rule (collector/scripts/attribute-emission.mjs):
 * "the address receiving >=95% of a token's mint-destination volume, across >=10 mint events,
 * becomes the token's observed emission address." Both thresholds are exported constants
 * (MIN_MINT_SHARE=0.95, MIN_MINT_EVENTS=10) so these tests assert against the real values, not
 * copies that could silently drift from the implementation.
 *
 * Opsfix (burn-attribution) — attributeBurnOrigin is the symmetric counterpart, over burn-origin
 * (from_addr) groups instead of mint-destination (to_addr) groups, reusing the SAME two
 * thresholds. Its test block below mirrors attributeEmission's cases one-for-one.
 */

const TREASURY = '0xcfaece2151502da2a21d47234ae1f08618a60a94';
const OTHER = '0x1a18a8b96eac3f980133a18402d04194f1faa4e7';
const RANDOM = '0x9999999999999999999999999999999999999a99';
// The real dedicated burner/redemption address discovered in production (opsfix, burn-attribution)
// — used only as a generic "some dominant burn-origin address" in these pure-function tests, not
// asserted as anything burner-specific.
const BURNER = '0xa8553db0049fc6843c0d00d0efc08d31848e3c74';

describe('attributeEmission (pure rule)', () => {
  it('a single dominant address with well over the thresholds is attributed', () => {
    const result = attributeEmission([{ to_addr: TREASURY, cnt: 21, from_block: 100, to_block: 5000 }]);
    expect(result).toEqual({ address: TREASURY, addresses: [TREASURY], count: 21, totalCount: 21, share: 1, fromBlock: 100, toBlock: 5000 });
  });

  it('the share threshold is inclusive (===MIN_MINT_SHARE, not just >)', () => {
    // Exact 95% split: winner=19, other=1, total=20 -> share=0.95 exactly, count=19>=MIN_MINT_EVENTS.
    const result = attributeEmission([
      { to_addr: TREASURY, cnt: 19, from_block: 1, to_block: 100 },
      { to_addr: RANDOM, cnt: 1, from_block: 50, to_block: 50 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.address).toBe(TREASURY);
    expect(result!.share).toBeCloseTo(0.95, 10);
  });

  it('share just under the threshold is NOT attributed', () => {
    // winner=18, other=2, total=20 -> share=0.90 < 0.95
    const result = attributeEmission([
      { to_addr: TREASURY, cnt: 18, from_block: 1, to_block: 100 },
      { to_addr: RANDOM, cnt: 2, from_block: 50, to_block: 50 },
    ]);
    expect(result).toBeNull();
  });

  it('100% share but below the absolute event-count floor is NOT attributed (both thresholds required)', () => {
    const result = attributeEmission([{ to_addr: TREASURY, cnt: MIN_MINT_EVENTS - 1, from_block: 1, to_block: 10 }]);
    expect(result).toBeNull();
  });

  it('exactly at the absolute event-count floor, with full share, IS attributed', () => {
    const result = attributeEmission([{ to_addr: TREASURY, cnt: MIN_MINT_EVENTS, from_block: 1, to_block: 10 }]);
    expect(result).not.toBeNull();
    expect(result!.count).toBe(MIN_MINT_EVENTS);
  });

  it('picks the group with the highest count as the winner among several candidates (and that winner still clears the share threshold)', () => {
    const result = attributeEmission([
      { to_addr: RANDOM, cnt: 1, from_block: 1, to_block: 10 },
      { to_addr: TREASURY, cnt: 100, from_block: 1, to_block: 200 },
      { to_addr: OTHER, cnt: 1, from_block: 1, to_block: 10 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.address).toBe(TREASURY);
    expect(result!.totalCount).toBe(102); // 1+100+1
    expect(result!.share).toBeCloseTo(100 / 102, 10);
  });

  it('a meaningful minority destination keeps the winner below 95% even though it still has the most mints', () => {
    // winner=15, two others sum to 6 -> total=21, share=15/21≈0.714 < 0.95
    const result = attributeEmission([
      { to_addr: TREASURY, cnt: 15, from_block: 1, to_block: 100 },
      { to_addr: RANDOM, cnt: 3, from_block: 1, to_block: 10 },
      { to_addr: OTHER, cnt: 3, from_block: 1, to_block: 10 },
    ]);
    expect(result).toBeNull();
  });

  it('empty groups -> null (nothing to attribute)', () => {
    expect(attributeEmission([])).toBeNull();
    expect(attributeEmission(undefined)).toBeNull();
  });
});

describe('attributeEmission: the two known Robinhood emission addresses count as one set', () => {
  const [A, B] = ROBINHOOD_EMISSION_ADDRESSES;

  it('mints split across both known addresses (minted before and after the switch) -> both attributed, oldest first', () => {
    const result = attributeEmission([
      { to_addr: B, cnt: 31, from_block: 92_588_762, to_block: 107_119_314 },
      { to_addr: A, cnt: 105, from_block: 153_777, to_block: 90_332_438 },
    ]);
    expect(result).toEqual({
      address: A, addresses: [A, B], count: 136, totalCount: 136, share: 1, fromBlock: 153_777, toBlock: 107_119_314, viaKnownSet: true,
      parts: [
        { address: A, count: 105, fromBlock: 153_777, toBlock: 90_332_438 },
        { address: B, count: 31, fromBlock: 92_588_762, toBlock: 107_119_314 },
      ],
    });
  });

  it('a split between one known address and an unknown one is NOT attributed', () => {
    expect(attributeEmission([
      { to_addr: A, cnt: 60, from_block: 1, to_block: 100 },
      { to_addr: RANDOM, cnt: 40, from_block: 1, to_block: 100 },
    ])).toBeNull();
  });

  it('an unknown address never joins the set: known 94% + unknown 6% is NOT attributed', () => {
    expect(attributeEmission([
      { to_addr: A, cnt: 60, from_block: 1, to_block: 100 },
      { to_addr: B, cnt: 34, from_block: 101, to_block: 200 },
      { to_addr: RANDOM, cnt: 6, from_block: 1, to_block: 100 },
    ])).toBeNull();
  });

  it('a token minted only to the newer address still gets that one address alone', () => {
    const result = attributeEmission([{ to_addr: B, cnt: 20, from_block: 92_500_000, to_block: 107_000_000 }]);
    expect(result).toMatchObject({ address: B, addresses: [B] });
    expect(result!.viaKnownSet).toBeUndefined();
  });

  it('the combined count below the absolute floor is NOT attributed', () => {
    expect(attributeEmission([
      { to_addr: A, cnt: 5, from_block: 1, to_block: 100 },
      { to_addr: B, cnt: 4, from_block: 101, to_block: 200 },
    ])).toBeNull();
  });

  it('the projection reclassifies a transfer through the second address of a set attribution', () => {
    const result = projectTransferShareAfterBackfill(
      { total_events: 1000, transfer_events: 400 },
      [{ token_id: 1, from_addr: B, to_addr: RANDOM, cnt: 300 }],
      new Map([[1, { address: A, addresses: [A, B] }]])
    );
    expect(result.reclassified).toBe(300);
  });

  it('a set attribution makes both addresses known to the burn pass: a burn origin equal to either is not re-added', () => {
    const data = {
      mintStats: [
        { token_id: 1, address: '0xaaaa0000000000000000000000000000000001', to_addr: A, cnt: 12, from_block: 1, to_block: 100 },
        { token_id: 1, address: '0xaaaa0000000000000000000000000000000001', to_addr: B, cnt: 8, from_block: 101, to_block: 200 },
      ],
      totals: { total_events: 100, transfer_events: 0 },
      transferGroups: [],
      burnStats: [{ token_id: 1, address: '0xaaaa0000000000000000000000000000000001', from_addr: B, cnt: 12, from_block: 101, to_block: 200 }],
    };
    const result = computeAttributions(data, {});
    expect(result.attributionsByTokenId.get(1)).toMatchObject({ addresses: [A, B] });
    expect(result.burnAttributionsByTokenId.size).toBe(0);
  });
});

describe('attributeBurnOrigin (pure rule — symmetric to attributeEmission, keyed by from_addr)', () => {
  it('a single dominant address with well over the thresholds is attributed', () => {
    const result = attributeBurnOrigin([{ from_addr: BURNER, cnt: 21, from_block: 100, to_block: 5000 }]);
    expect(result).toEqual({ address: BURNER, count: 21, totalCount: 21, share: 1, fromBlock: 100, toBlock: 5000 });
  });

  it('the share threshold is inclusive (===MIN_MINT_SHARE, not just >)', () => {
    // Exact 95% split: winner=19, other=1, total=20 -> share=0.95 exactly, count=19>=MIN_MINT_EVENTS.
    const result = attributeBurnOrigin([
      { from_addr: BURNER, cnt: 19, from_block: 1, to_block: 100 },
      { from_addr: RANDOM, cnt: 1, from_block: 50, to_block: 50 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.address).toBe(BURNER);
    expect(result!.share).toBeCloseTo(0.95, 10);
  });

  it('share just under the threshold is NOT attributed', () => {
    // winner=18, other=2, total=20 -> share=0.90 < 0.95
    const result = attributeBurnOrigin([
      { from_addr: BURNER, cnt: 18, from_block: 1, to_block: 100 },
      { from_addr: RANDOM, cnt: 2, from_block: 50, to_block: 50 },
    ]);
    expect(result).toBeNull();
  });

  it('100% share but below the absolute event-count floor is NOT attributed (both thresholds required)', () => {
    const result = attributeBurnOrigin([{ from_addr: BURNER, cnt: MIN_MINT_EVENTS - 1, from_block: 1, to_block: 10 }]);
    expect(result).toBeNull();
  });

  it('exactly at the absolute event-count floor, with full share, IS attributed', () => {
    const result = attributeBurnOrigin([{ from_addr: BURNER, cnt: MIN_MINT_EVENTS, from_block: 1, to_block: 10 }]);
    expect(result).not.toBeNull();
    expect(result!.count).toBe(MIN_MINT_EVENTS);
  });

  it('picks the group with the highest count as the winner among several candidates (and that winner still clears the share threshold)', () => {
    const result = attributeBurnOrigin([
      { from_addr: RANDOM, cnt: 1, from_block: 1, to_block: 10 },
      { from_addr: BURNER, cnt: 100, from_block: 1, to_block: 200 },
      { from_addr: OTHER, cnt: 1, from_block: 1, to_block: 10 },
    ]);
    expect(result).not.toBeNull();
    expect(result!.address).toBe(BURNER);
    expect(result!.totalCount).toBe(102); // 1+100+1
    expect(result!.share).toBeCloseTo(100 / 102, 10);
  });

  it('a meaningful minority origin keeps the winner below 95% even though it still has the most burns', () => {
    // winner=15, two others sum to 6 -> total=21, share=15/21≈0.714 < 0.95
    const result = attributeBurnOrigin([
      { from_addr: BURNER, cnt: 15, from_block: 1, to_block: 100 },
      { from_addr: RANDOM, cnt: 3, from_block: 1, to_block: 10 },
      { from_addr: OTHER, cnt: 3, from_block: 1, to_block: 10 },
    ]);
    expect(result).toBeNull();
  });

  it('empty groups -> null (nothing to attribute)', () => {
    expect(attributeBurnOrigin([])).toBeNull();
    expect(attributeBurnOrigin(undefined)).toBeNull();
  });

  it('is independent of attributeEmission — the same groups shaped with from_addr instead of to_addr do not accidentally share state', () => {
    const mintResult = attributeEmission([{ to_addr: TREASURY, cnt: 21, from_block: 100, to_block: 5000 }]);
    const burnResult = attributeBurnOrigin([{ from_addr: BURNER, cnt: 21, from_block: 100, to_block: 5000 }]);
    expect(mintResult!.address).toBe(TREASURY);
    expect(burnResult!.address).toBe(BURNER);
  });
});

describe('projectTransferShareAfterBackfill (pure projection, no D1 writes)', () => {
  const totals = { total_events: 1000, transfer_events: 400 };

  it('no attributions -> nothing reclassifies, share is transfer_events/total_events unchanged', () => {
    const result = projectTransferShareAfterBackfill(totals, [{ token_id: 1, from_addr: TREASURY, to_addr: RANDOM, cnt: 50 }], new Map());
    expect(result).toEqual({ reclassified: 0, transferAfter: 400, share: 0.4 });
  });

  it('a transfer group whose from_addr matches the token\'s attributed address reclassifies (would become issue)', () => {
    const attributions = new Map([[1, { address: TREASURY }]]);
    const result = projectTransferShareAfterBackfill(
      totals,
      [{ token_id: 1, from_addr: TREASURY, to_addr: RANDOM, cnt: 300 }],
      attributions
    );
    expect(result).toEqual({ reclassified: 300, transferAfter: 100, share: 0.1 });
  });

  it('a transfer group whose to_addr matches the token\'s attributed address ALSO reclassifies (would become redeem)', () => {
    const attributions = new Map([[1, { address: TREASURY }]]);
    const result = projectTransferShareAfterBackfill(
      totals,
      [{ token_id: 1, from_addr: RANDOM, to_addr: TREASURY, cnt: 200 }],
      attributions
    );
    expect(result.reclassified).toBe(200);
  });

  it('a transfer group for a token with NO attribution this run does not reclassify', () => {
    const attributions = new Map([[1, { address: TREASURY }]]);
    const result = projectTransferShareAfterBackfill(
      totals,
      [{ token_id: 2, from_addr: TREASURY, to_addr: RANDOM, cnt: 300 }], // token_id 2, not attributed
      attributions
    );
    expect(result.reclassified).toBe(0);
  });

  it('the same address value attributed to a DIFFERENT token does not cross-contaminate (scoped by token_id)', () => {
    const attributions = new Map([[1, { address: TREASURY }]]); // only token 1 is attributed to TREASURY
    const result = projectTransferShareAfterBackfill(
      totals,
      [{ token_id: 2, from_addr: TREASURY, to_addr: RANDOM, cnt: 300 }], // token 2 happens to share the address in this row, but isn't attributed
      attributions
    );
    expect(result.reclassified).toBe(0);
  });

  it('multiple attributed tokens each contribute their own reclassifiable rows', () => {
    const attributions = new Map([
      [1, { address: TREASURY }],
      [2, { address: OTHER }],
    ]);
    const result = projectTransferShareAfterBackfill(
      totals,
      [
        { token_id: 1, from_addr: TREASURY, to_addr: RANDOM, cnt: 150 },
        { token_id: 2, to_addr: OTHER, from_addr: RANDOM, cnt: 100 },
        { token_id: 3, from_addr: RANDOM, to_addr: RANDOM, cnt: 50 }, // unattributed token, ignored
      ],
      attributions
    );
    expect(result.reclassified).toBe(250);
    expect(result.transferAfter).toBe(150);
    expect(result.share).toBe(0.15);
  });

  it('total_events=0 does not produce NaN (returns share 0)', () => {
    const result = projectTransferShareAfterBackfill({ total_events: 0, transfer_events: 0 }, [], new Map());
    expect(result.share).toBe(0);
  });
});

describe('computeAttributions', () => {
  // A token whose mint side clears the threshold (10 mints, 100% share) but whose transferGroups
  // are set up so the projected remaining transfer share stays >=5% either way, depending on the
  // test — isolates the gate's pass/fail outcome from everything else.
  const MINT_ADDR = TREASURY;
  const BURN_ADDR = BURNER;

  function mintStatsFor(tokenId: number, address: string, toAddr: string, cnt = MIN_MINT_EVENTS) {
    return [{ token_id: tokenId, address, to_addr: toAddr, cnt, from_block: 100, to_block: 200 }];
  }
  function burnStatsFor(tokenId: number, address: string, fromAddr: string, cnt = MIN_MINT_EVENTS) {
    return [{ token_id: tokenId, address, from_addr: fromAddr, cnt, from_block: 100, to_block: 200 }];
  }

  it('gate FAILS (mint-side backfill alone does not clear 5%): the burn-origin/redemption pass still runs and writes — the whole-script abort this used to be is gone', () => {
    const data = {
      mintStats: mintStatsFor(1, '0xaaaa0000000000000000000000000000000001', MINT_ADDR),
      // Deliberately NO transferGroup reclassifies against MINT_ADDR, so the projected share after
      // backfill stays exactly transfer_events/total_events — comfortably >= the 5% gate.
      totals: { total_events: 1000, transfer_events: 950 },
      transferGroups: [],
      burnStats: burnStatsFor(2, '0xbbbb0000000000000000000000000000000002', BURN_ADDR),
    };

    const result = computeAttributions(data, {});
    expect(result.emissionGatePassed).toBe(false);
    expect(result.projection.share).toBeGreaterThanOrEqual(MAX_TRANSFER_SHARE_AFTER_BACKFILL);

    // Finding 11 (a): emission attribution is computed but cleared — never surfaced as if it were
    // going to be written.
    expect(result.attributionsByTokenId.size).toBe(0);

    // Finding 11 (b): the independent burn-origin/redemption attribution for the OTHER token is
    // NOT blocked by the emission-side gate failure — this is the actual regression the finding
    // describes (before the fix, the whole script — including this — would `process.exit(1)`).
    expect(result.burnAttributionsByTokenId.size).toBe(1);
    expect(result.burnAttributionsByTokenId.get(2)).toMatchObject({ address: BURN_ADDR, isNewEntry: true });
  });

  it('gate PASSES: unchanged behavior — both emission and burn attributions are produced', () => {
    const data = {
      mintStats: mintStatsFor(1, '0xaaaa0000000000000000000000000000000001', MINT_ADDR),
      // This transferGroup reclassifies all 950 transfer events against MINT_ADDR, dropping the
      // projected share to 0 — comfortably under the 5% gate.
      totals: { total_events: 1000, transfer_events: 950 },
      transferGroups: [{ token_id: 1, from_addr: MINT_ADDR, to_addr: '0xzz', cnt: 950 }],
      burnStats: burnStatsFor(2, '0xbbbb0000000000000000000000000000000002', BURN_ADDR),
    };

    const result = computeAttributions(data, {});
    expect(result.emissionGatePassed).toBe(true);
    expect(result.attributionsByTokenId.size).toBe(1);
    expect(result.attributionsByTokenId.get(1)).toMatchObject({ address: MINT_ADDR });
    expect(result.burnAttributionsByTokenId.size).toBe(1);
    expect(result.burnAttributionsByTokenId.get(2)).toMatchObject({ address: BURN_ADDR });
  });

  it('gate FAILS + same token\'s burn-winner address equals its (unwritten) mint-winner address: the burn attribution is NOT suppressed — it must not be treated as "already known" when the emission write that would have made it known is itself being skipped', () => {
    const SAME_ADDR = MINT_ADDR;
    const data = {
      mintStats: mintStatsFor(1, '0xaaaa0000000000000000000000000000000001', SAME_ADDR),
      burnStats: burnStatsFor(1, '0xaaaa0000000000000000000000000000000001', SAME_ADDR),
      totals: { total_events: 1000, transfer_events: 950 },
      transferGroups: [], // gate fails: nothing reclassifies
    };

    const result = computeAttributions(data, {});
    expect(result.emissionGatePassed).toBe(false);
    expect(result.attributionsByTokenId.size).toBe(0); // cleared

    expect(result.burnAttributionsByTokenId.size).toBe(1);
    expect(result.burnAttributionsByTokenId.get(1)).toMatchObject({ address: SAME_ADDR, isNewEntry: true });
    expect(result.counts.burnAlreadyKnown).toBe(0); // NOT suppressed as "already known"
  });

  it('gate PASSES + same token\'s burn-winner address equals its mint-winner address: the burn attribution IS suppressed as already-known (this run\'s own mint write will cover it) — unchanged from before the fix', () => {
    const SAME_ADDR = MINT_ADDR;
    const data = {
      mintStats: mintStatsFor(1, '0xaaaa0000000000000000000000000000000001', SAME_ADDR),
      burnStats: burnStatsFor(1, '0xaaaa0000000000000000000000000000000001', SAME_ADDR),
      totals: { total_events: 1000, transfer_events: 950 },
      transferGroups: [{ token_id: 1, from_addr: SAME_ADDR, to_addr: '0xzz', cnt: 950 }], // gate passes
    };

    const result = computeAttributions(data, {});
    expect(result.emissionGatePassed).toBe(true);
    expect(result.attributionsByTokenId.size).toBe(1);

    expect(result.burnAttributionsByTokenId.size).toBe(0);
    expect(result.counts.burnAlreadyKnown).toBe(1);
  });

  it('an existing on-file treasury entry still suppresses a matching burn attribution regardless of the gate (unaffected by finding 11 — the file-based check is unconditional)', () => {
    const SAME_ADDR = MINT_ADDR;
    const existingTreasuries = {
      '4663:0xaaaa0000000000000000000000000000000001': {
        treasury_addresses: [SAME_ADDR],
        redemption_addresses: [],
        emission_mechanism: 'treasury',
        evidence: 'hand-verified',
      },
    };
    const data = {
      mintStats: [], // already has a treasury entry — the mint pass would skip it anyway
      burnStats: burnStatsFor(1, '0xaaaa0000000000000000000000000000000001', SAME_ADDR),
      totals: { total_events: 1000, transfer_events: 950 },
      transferGroups: [],
    };

    const result = computeAttributions(data, existingTreasuries);
    expect(result.burnAttributionsByTokenId.size).toBe(0);
    expect(result.counts.burnAlreadyKnown).toBe(1);
  });
});
