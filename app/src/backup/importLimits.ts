import fs from "node:fs";
import { Transform } from "node:stream";

// One disk-intensive import at a time, including the upload and background cleanup.
let occupied = false;
export function tryReserveImport() {
  if (occupied) return undefined;
  occupied = true;
  let handedOff = false;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    occupied = false;
  };
  return {
    release,
    handOff() { handedOff = true; },
    [Symbol.dispose]() { if (!handedOff) release(); },
  };
}

export class ImportSpaceError extends Error {
  constructor() { super("导入磁盘空间不足"); }
}

export async function importBudget(dir: string, required = 0): Promise<number> {
  const { bavail, bsize } = await fs.promises.statfs(dir);
  const budget = bavail * bsize - 64 * 1024 * 1024;
  if (budget <= 0 || required > budget) throw new ImportSpaceError();
  return budget;
}

export function limitUpload(remaining: number): Transform {
  return new Transform({
    transform(chunk, _encoding, done) {
      remaining -= chunk.length;
      if (remaining < 0) done(new ImportSpaceError());
      else done(null, chunk);
    },
  });
}
