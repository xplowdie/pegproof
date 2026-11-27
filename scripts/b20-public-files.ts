/**
 * The files of b20/ that the public b20-verify repo holds besides b20/publish/: the rebuild CLI, every
 * module it loads, and their pure tests (scripts/export-b20-verify.ts; test/b20-public-files.test.ts
 * checks the list is closed under imports).
 */
export const B20_PUBLIC_FILES = [
  'scripts/b20-verify.ts',
  'src/config.ts',
  'src/coinbase.ts',
  'src/hypersync.ts',
  'src/rpc.ts',
  'src/sleep.ts',
  'src/core/abi.ts',
  'src/core/all-checks.ts',
  'src/core/brackets.ts',
  'src/core/checks.ts',
  'src/core/decode.ts',
  'src/core/filters.ts',
  'src/core/summary.ts',
  'src/core/types.ts',
  'test/checks.test.ts',
  'test/decode.test.ts',
  'test/summary.test.ts',
  'test/hypersync.test.ts',
  'test/rpc.test.ts',
  'test/fixtures/hypersync-sample.json',
] as const;
