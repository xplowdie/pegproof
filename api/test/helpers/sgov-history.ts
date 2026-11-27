import { MINTERS_HISTORY } from '../../src/curated.gen.js';

// SGOV's seven mints into the replicator contract 0x1364…9c08 (2026-10-30 and 11-02), as the Minters history pass
// listed them outside the emission set until that contract joined it on 2026-11-24: the fixture keeps the
// open-question and R2 paths tested now that today's pass lists no mint outside.
export const SGOV_OUTSIDE = [
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0x9f560ecdb95539a8f4e0ac66f0ef0ce447ed102fd521e3497aa98181317fed3f', log_index: 6, block: 101504011, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '9758658612869264' },
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0x4b4a8e95181afaa8b49513479d28727fd9bd58807a1231adc792ec45bbf12078', log_index: 13, block: 101580305, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '9758449108247699' },
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0x74ff96c555d817addf00775b9206dcd8354c90f042ad1d1b58e835f9506c86ad', log_index: 8, block: 101581508, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '9758449108247699' },
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0xff3aa202f40184e0a371faf86e1c1eb57cb41774c0ccc8cdd448bf5a29923c0e', log_index: 30, block: 101582676, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '0' },
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0xcbf952584c72bb3306c66d10cb4e51942dfa28cf86c3431fa8df5c85ac4efcd1', log_index: 4, block: 101584666, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '9758458630989892' },
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0xdc4d3291ff9f5c28d391b74b1e13deb8980b8214c52a29d6a1fdaf3a9363a150', log_index: 8, block: 104159042, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '9766693231118374' },
  { token: '0x92fd66527192e3e61d4ddd13322aa222de86f9b5', tx_hash: '0xd3abda22c03c81e6b05a15d7870eb310ee40617510148b0e6ed7f7fee2f090bf', log_index: 4, block: 104166164, to: '0x13643b89b19245201b29d556edde5cf18f749c08', value: '0' },
] as const;
export const SGOV_HISTORY = { ...MINTERS_HISTORY, outside: [...SGOV_OUTSIDE] };
