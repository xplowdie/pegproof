import { createRequire } from 'node:module';
import AjvModule from 'ajv';
import addFormatsModule from 'ajv-formats';
import type { ValidateFunction, ErrorObject } from 'ajv';

const require = createRequire(import.meta.url);
const registrySchema = require('../schema/registry.schema.json');
const impostorsSchema = require('../schema/impostors.schema.json');

const Ajv = (AjvModule as any).default ?? AjvModule;
const addFormats = (addFormatsModule as any).default ?? addFormatsModule;

const ajv = new Ajv({ allErrors: true });
addFormats(ajv);
const vReg = ajv.compile(registrySchema);
const vImp = ajv.compile(impostorsSchema);

function run(validateFn: ValidateFunction, data: unknown): { ok: boolean; errors: string[] } {
  const ok = validateFn(data) as boolean;
  const errors = ((validateFn.errors as ErrorObject[] | null) ?? []).map(e => `${e.instancePath} ${e.message ?? ''} (${JSON.stringify(e.params)})`);
  return { ok, errors };
}
export const validateRegistry = (data: unknown) => run(vReg, data);
export const validateImpostors = (data: unknown) => run(vImp, data);
export { isSafeImpostorTicker } from './impostor-ticker.js';
