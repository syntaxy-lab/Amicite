import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readFfmpegBinaryPath } from "../core/config.js";

export interface FfmpegAtomicRunOptions {
  outputPath: string;
  outputExt: string;
  buildArgs: (tmpPath: string) => string[];
  timeoutMs: number;
  label: string;
  minValidBytes?: number;
}

/**
 * Unified non-blocking ffmpeg executor writing to an isolated `.tmp.<pid>.<ts>` file
 * and atomically renaming onto `outputPath` upon non-empty validation.
 */
export async function runFfmpegToAtomicTarget(opts: FfmpegAtomicRunOptions): Promise<void> {
  const ffmpegBin = readFfmpegBinaryPath();
  const dir = path.dirname(opts.outputPath);
  await fs.promises.mkdir(dir, { recursive: true });
  const ext = opts.outputExt.replace(/^\./, "");
  const tmpPath = path.join(
    dir,
    `${path.basename(opts.outputPath, `.${ext}`)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 6)}.${ext}`
  );
  const args = opts.buildArgs(tmpPath);
  const minBytes = opts.minValidBytes ?? 1;

  await new Promise<void>((resolve, reject) => {
    const child = spawn(ffmpegBin, args, {
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail += chunk.toString("utf8");
      if (stderrTail.length > 4096) {
        stderrTail = stderrTail.slice(-4096);
      }
    });

    const cleanupTmp = () => fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      void cleanupTmp();
      reject(
        new Error(`ffmpeg ${opts.label}转码超时（>${Math.round(opts.timeoutMs / 1000)}s）`)
      );
    }, opts.timeoutMs);

    child.once("error", (err) => {
      clearTimeout(timer);
      void cleanupTmp();
      reject(new Error(`启动 ffmpeg 失败: ${err.message}`));
    });

    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        void cleanupTmp();
        const detail = stderrTail.trim().split("\n").slice(-3).join(" | ");
        reject(
          new Error(
            `ffmpeg ${opts.label}转码失败 (exit=${code ?? -1})${detail ? `: ${detail}` : ""}`
          )
        );
        return;
      }
      void (async () => {
        try {
          const st = await fs.promises.stat(tmpPath);
          if (!st.isFile() || st.size < minBytes) {
            await cleanupTmp();
            reject(new Error(`ffmpeg 未生成有效的输出${opts.label}文件`));
            return;
          }
          await fs.promises.rename(tmpPath, opts.outputPath);
          resolve();
        } catch (err) {
          await cleanupTmp();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  });
}
