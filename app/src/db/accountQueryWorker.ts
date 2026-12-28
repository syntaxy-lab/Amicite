import { Worker } from "node:worker_threads";
import type { AccountDb } from "./accountDb.js";

type Query = "searchGlobal" | "queryAnalytics" | "queryYearlyInfo" | "queryAvailableYears" | "countExportMessages";

// Run indivisible SQLite scans off the HTTP event loop. Reuse the same query
// implementations as synchronous callers, without running schema migrations.
const script = `
  const { workerData, parentPort } = require("node:worker_threads");
  (async () => {
    const { url, file, method, args } = workerData;
    const { AccountDb } = url.endsWith(".ts")
      ? await require("tsx/esm/api").tsImport(url, url)
      : await import(url);
    const db = new AccountDb(file, { queryWorker: true });
    let result;
    try {
      result = db[method](...args);
    } finally {
      db.db.close();
    }
    parentPort.postMessage(result);
  })().catch(err => { throw err; });
`;

let running = 0;
const waiting: Array<() => void> = [];

export async function runAccountQuery<K extends Query>(
  db: AccountDb, method: K, ...args: Parameters<AccountDb[K]>
): Promise<ReturnType<AccountDb[K]>> {
  if (running >= 2) {
    if (waiting.length >= 32) throw new Error("查询繁忙，请稍后重试");
    await new Promise<void>((resolve) => waiting.push(resolve));
  } else {
    running++;
  }
  try {
    const url = new URL(import.meta.url.endsWith(".ts") ? "./accountDb.ts" : "./accountDb.js", import.meta.url);
    return await new Promise<ReturnType<AccountDb[K]>>((resolve, reject) => {
      const worker = new Worker(script, {
        eval: true,
        workerData: { url: url.href, file: db.filePath, method, args },
      });
      worker.once("message", resolve);
      worker.once("error", reject);
      worker.once("exit", (code) => reject(new Error(`查询线程退出 (${code})`)));
    });
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}
