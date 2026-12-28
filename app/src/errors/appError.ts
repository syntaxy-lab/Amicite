import { appLogStore } from "../core/logger.js";
import type { FastifyReply } from "fastify";
import { getRequestContext, getRequestId } from "../context/requestContext.js";

export interface ProblemFieldError {
  field?: string;
  message: string;
  code?: string;
}

export interface ProblemOptions {
  status: number;
  title: string;
  detail: string;
  errorCode?: string;
  type?: string;
  legacyCode?: number;
  errors?: ProblemFieldError[];
  extra?: Record<string, unknown>;
}

export class AppError extends Error {
  readonly httpStatus: number;
  readonly title: string;
  readonly errorCode: string;
  readonly type?: string;
  readonly legacyCode: number;
  readonly errors?: ProblemFieldError[];
  readonly extra?: Record<string, unknown>;
  readonly isOperational: boolean;

  constructor(opts: {
    httpStatus: number;
    title: string;
    message: string;
    errorCode?: string;
    type?: string;
    legacyCode?: number;
    errors?: ProblemFieldError[];
    extra?: Record<string, unknown>;
    isOperational?: boolean;
  }) {
    super(opts.message);
    this.name = "AppError";
    this.httpStatus = opts.httpStatus;
    this.title = opts.title;
    this.errorCode = opts.errorCode ?? "APP_ERROR";
    this.type = opts.type;
    this.legacyCode = opts.legacyCode ?? opts.httpStatus;
    this.errors = opts.errors;
    this.extra = opts.extra;
    this.isOperational = opts.isOperational ?? true;
  }
}

/** 原始异常只写服务日志，客户端只接收固定文案。 */
export function publicErrorMessage(err: unknown, message: string): string {
  appLogStore.warn("api", message, err instanceof Error ? err.message : undefined);
  return message;
}

export function sendProblem(reply: FastifyReply, opts: ProblemOptions): FastifyReply {
  const ctx = getRequestContext();
  const requestId = getRequestId();
  const payload: Record<string, unknown> = {
    type: opts.type ?? `urn:amicite:problem:${(opts.errorCode ?? "error").toLowerCase()}`,
    title: opts.title,
    status: opts.status,
    detail: opts.detail,
    error_code: opts.errorCode ?? "APP_ERROR",
    ...(ctx?.path ? { instance: ctx.path } : {}),
    ...(requestId ? { request_id: requestId } : {}),
    ...(opts.errors ? { errors: opts.errors } : {}),
    // 兼容现有前端与测试契约（code / msg）
    code: opts.legacyCode ?? opts.status,
    msg: opts.detail,
    ...(opts.extra ?? {}),
  };

  return reply
    .code(opts.status)
    .header("Content-Type", "application/problem+json; charset=utf-8")
    .send(payload);
}
