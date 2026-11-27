declare module 'cloudflare:test' {
  export const env: any;
  export function createExecutionContext(): ExecutionContext;
  export function waitOnExecutionContext(ctx: ExecutionContext): Promise<void>;
}

/** Vite's `?raw` import (tests only): the file's text. */
declare module '*?raw' {
  const text: string;
  export default text;
}
