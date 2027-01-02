import { join } from "node:path";
import { readJson } from "./util.ts";

type Identity = { set: string; system: string; part: string | null };

/** The identity comes from the file name. A whole default suite writes
 * part: null. */
export function readResult<T>(dir: string, file: string, expected: Identity, log = console.error): T | null {
  let r;
  try {
    r = readJson(join(dir, file));
  } catch {
    log(`${file} doesn't parse; counting it as missing`);
    return null;
  }
  for (const [field, value] of Object.entries(expected)) {
    if (r?.[field] !== value) {
      log(`${file}: ${field} is ${JSON.stringify(r?.[field])}, expected ${JSON.stringify(value)}; counting it as missing`);
      return null;
    }
  }
  return r;
}
