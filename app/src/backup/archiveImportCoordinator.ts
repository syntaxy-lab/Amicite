import { ImportSpaceError } from "./importLimits.js";
import { ADMIN_SCOPE_KEY } from "../auth/accountAuth.js";
import crypto from "node:crypto";
import fs from "node:fs";
import type { AppConfig } from "../core/config.js";
import { appLogStore } from "../core/logger.js";
import type { SqliteStore } from "../db/sqliteStore.js";
import type { AppEventBus } from "../events/eventBus.js";
import {
  importAccountArchiveFile,
  type ArchiveImportPhase,
  type ImportArchiveResult,
} from "./archivePackage.js";

export class ArchiveAccountLockedError extends Error {
  constructor(readonly wxid: string) {
    super(`账号 ${wxid} 已开启访问密码保护`);
    this.name = "ArchiveAccountLockedError";
  }
}

export interface ArchiveImportJob {
  job_id: string;
  status: "running" | "completed" | "error";
  phase: ArchiveImportPhase | "completed" | "error";
  proc: number;
  msg: string;
  wxid?: string;
  nickname?: string;
  imported?: ImportArchiveResult;
  error?: string;
  updated_at: number;
}

const ARCHIVE_JOB_TTL_SEC = 3600;
const MAX_ARCHIVE_JOBS = 128;

/**
 * Bounded background archive-import job coordinator extracted from the HTTP route layer.
 */
export class ArchiveImportCoordinator {
  private readonly cfg: AppConfig;
  private readonly store: SqliteStore;
  private readonly eventBus: AppEventBus;
  private readonly jobs = new Map<string, ArchiveImportJob>();

  constructor(cfg: AppConfig, store: SqliteStore, eventBus: AppEventBus) {
    this.cfg = cfg;
    this.store = store;
    this.eventBus = eventBus;
  }

  private pruneFinishedJobs(): void {
    const cutoffSec = Math.floor(Date.now() / 1000) - ARCHIVE_JOB_TTL_SEC;
    for (const [id, job] of this.jobs.entries()) {
      if (job.status !== "running" && job.updated_at < cutoffSec) {
        this.jobs.delete(id);
      }
    }
    while (this.jobs.size >= MAX_ARCHIVE_JOBS) {
      let evicted = false;
      for (const [id, job] of this.jobs.entries()) {
        if (job.status !== "running") {
          this.jobs.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  private emitJobEvent(job: ArchiveImportJob): void {
    this.eventBus.emit({
      type: "archive_import_progress",
      job_id: job.job_id,
      status: job.status,
      phase: job.phase,
      proc: job.proc,
      msg: job.msg,
      ...(job.wxid ? { wxid: job.wxid } : {}),
      ...(job.nickname ? { nickname: job.nickname } : {}),
      ...(job.imported ? { imported: job.imported } : {}),
      ...(job.error ? { error: job.error } : {}),
    });
  }

  getJob(jobId: string): ArchiveImportJob | undefined {
    this.pruneFinishedJobs();
    return jobId ? this.jobs.get(jobId) : undefined;
  }

  startAsyncImportJob(params: {
    uploadPath: string;
    onFinished?: () => void;
    tmpDir: string;
    overrideWxid?: string;
    overrideNickname?: string;
    unlockedMap: Record<string, number>;
  }): ArchiveImportJob {
    this.pruneFinishedJobs();
    const nowSec = Math.floor(Date.now() / 1000);
    const jobId = `imp_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
    const job: ArchiveImportJob = {
      job_id: jobId,
      status: "running",
      phase: "unpacking",
      proc: 0.02,
      msg: "已接收上传文件，准备开始解析...",
      ...(params.overrideWxid ? { wxid: params.overrideWxid } : {}),
      ...(params.overrideNickname ? { nickname: params.overrideNickname } : {}),
      updated_at: nowSec,
    };
    this.jobs.set(jobId, job);
    this.emitJobEvent(job);

    void (async () => {
      try {
        const imported = await importAccountArchiveFile(
          this.cfg,
          this.store,
          params.uploadPath,
          {
            overrideWxid: params.overrideWxid,
            overrideNickname: params.overrideNickname,
            authorizeAccount: (targetWxid) => {
              if (this.store.hasPassword(targetWxid)) {
                const exp = Math.max(
                  params.unlockedMap[ADMIN_SCOPE_KEY] ?? 0,
                  params.unlockedMap[targetWxid] ?? 0
                );
                if (exp <= Math.floor(Date.now() / 1000)) {
                  throw new ArchiveAccountLockedError(targetWxid);
                }
              }
            },
            onProgress: (p) => {
              job.phase = p.phase;
              job.proc = Math.max(0.01, Math.min(0.99, p.proc));
              job.msg = p.msg;
              if (p.wxid) job.wxid = p.wxid;
              if (p.nickname) job.nickname = p.nickname;
              job.updated_at = Math.floor(Date.now() / 1000);
              this.emitJobEvent(job);
            },
          }
        ).finally(async () => {
          // 轮询和 SSE 看到终态时，下一次导入应当已经可以开始。
          await fs.promises.rm(params.tmpDir, { recursive: true, force: true }).catch(() => undefined);
          params.onFinished?.();
        });
        job.status = "completed";
        job.phase = "completed";
        job.proc = 1;
        job.wxid = imported.wxid;
        job.nickname = imported.nickname;
        job.imported = imported;
        job.msg = `已导入备份账号 ${imported.nickname} (${imported.wxid})`;
        job.updated_at = Math.floor(Date.now() / 1000);
        this.emitJobEvent(job);
        this.eventBus.emit({
          type: "account_changed",
          wxid: imported.wxid,
          reason: "archive_import_completed",
          status: 1,
        });
        appLogStore.info(
          "backup",
          `已导入备份账号 ${imported.nickname} (${imported.wxid}) · ${imported.sessions_count} 会话 · ${imported.messages_count} 条消息`
        );
      } catch (err) {
        const errMsg =
          err instanceof ArchiveAccountLockedError
            ? "该账号已设置访问口令，请先解锁后再导入迁移包"
            : err instanceof ImportSpaceError ? err.message : "导入备份文件失败";
        job.status = "error";
        job.phase = "error";
        job.error = errMsg;
        job.msg = errMsg;
        job.updated_at = Math.floor(Date.now() / 1000);
        this.emitJobEvent(job);
        appLogStore.warn("backup", "导入迁移包失败", err instanceof Error ? err.message : errMsg);
      }
    })();

    return job;
  }
}
