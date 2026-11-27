// Rolling windows public_token_summary reports coverage/activity over, in blocks (nominal 24h/7d at
// ~0.1s/block, the same basis as materialize.ts's BUCKET_BLOCKS). A module of its own so the api
// worker can share them without bundling the materializer and the collector's registry.
export const WINDOW_24H_BLOCKS = 855_000;
export const WINDOW_7D_BLOCKS = 5_985_000;
