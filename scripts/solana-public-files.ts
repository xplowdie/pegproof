/**
 * The files of solana/ that the public token2022-powers repo holds besides solana/publish/: the two
 * commands, every module they load, and their pure tests with the fixtures those read
 * (scripts/export-solana.ts; test/solana-public-files.test.ts checks the list is closed under imports).
 */
export const SOLANA_PUBLIC_FILES = [
  'scripts/read.ts',
  'scripts/uses.ts',
  'scripts/cli-common.ts',
  'src/rpc.ts',
  'src/sleep.ts',
  'src/core/types.ts',
  'src/core/mint.ts',
  'src/core/classify.ts',
  'src/core/diff.ts',
  'test/rpc.test.ts',
  'test/mint.test.ts',
  'test/classify.test.ts',
  'test/diff.test.ts',
  'test/cli.test.ts',
  'test/fixtures/mint-aaplx.json',
  'test/fixtures/mint-aaplon.json',
  'test/fixtures/tx-mint.json',
  'test/fixtures/tx-burn_from_other.json',
  'test/fixtures/tx-freeze.json',
  'test/fixtures/tx-thaw.json',
  'test/fixtures/tx-set_authority.json',
  'test/fixtures/tx-create_mint.json',
  'test/fixtures/tx-reference.json',
  'test/fixtures/tx-spl_token_only.json',
  'test/fixtures/tx-failed.json',
  'test/fixtures/tx-transfer_own.json',
  'test/fixtures/tx-transfer_from_other-synthetic.json',
  'test/fixtures/tx-pause-synthetic.json',
  'test/fixtures/tx-resume-synthetic.json',
  'test/fixtures/tx-multiplier_update-synthetic.json',
] as const;
