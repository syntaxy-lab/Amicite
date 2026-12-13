/**
 * Framework-agnostic HTTP byte-stream request/responder ports so domain/media transcoders
 * and range servers never depend on Fastify concrete types (DIP / Clean Architecture).
 */
export interface HttpByteStreamRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: {
    readonly range?: string;
    readonly [key: string]: string | string[] | undefined;
  };
}

export interface HttpByteStreamResponder {
  code(statusCode: number): unknown;
  header(key: string, value: string): unknown;
  send(payload?: unknown): unknown;
  redirect(url: string, code?: number): unknown;
}
