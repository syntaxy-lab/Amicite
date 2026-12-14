import {
  DOCKER_SOCK,
  type DockerContainerInspect,
  type DockerImageInspect,
  type InspectedSelfContainer,
} from "../docker/dockerEngineClient.js";
import { TAR_BLOCK_SIZE } from "../tar/tarHeader.js";

export {
  DOCKER_SOCK,
  TAR_BLOCK_SIZE,
  type DockerContainerInspect,
  type DockerImageInspect,
  type InspectedSelfContainer,
};

export const DEFAULT_IMAGE_REF = "ghcr.io/syntaxy-lab/amicite-app:latest";
export const DEFAULT_GHCR_MIRRORS = [
  "ghcr.dockerproxy.net",
  "ghcr.milu.moe",
  "ghcr.1ms.run",
  "ghcr.m.daocloud.io",
  "ghcr.nju.edu.cn",
] as const;
export const DOCKER_CLIENT_USER_AGENT =
  "docker/27.3.1 go/go1.22.7 git-commit/41ca978 kernel/6.8.0 os/linux arch/amd64";
export const MAX_BUNDLE_LAYER_BYTES = 80 * 1024 * 1024;
export const SHA256_DIGEST_RE = /^sha256:([0-9a-f]{64})$/i;
export const LAYER_DOWNLOAD_TIMEOUT_MS = 120_000;
export const REGISTRY_MIRROR_CACHE_TTL_MS = 15 * 60_000;

export interface ParsedImageRef {
  raw: string;
  registry: string;
  repository: string;
  tag: string;
  scheme: "http" | "https";
}

export interface RegistryCredentials {
  username: string;
  password: string;
}

export interface UpdateCheckResult {
  supported: boolean;
  update_method: "docker_socket" | "watchtower" | "bundle" | "none";
  unsupported_reason?: string;
  auth_required?: boolean;
  has_saved_auth?: boolean;
  current: {
    version: string;
    vcs_ref: string;
    build_date: string;
    image_ref: string;
    digest: string;
  };
  remote: {
    version?: string;
    digest: string;
    vcs_ref: string;
    build_date: string;
  } | null;
  has_update: boolean;
  checked_at: number;
  check_error?: string;
  resolved_registry?: string;
  registry_latency_ms?: number;
}

export type UpdateRunPhase =
  | "idle"
  | "pulling"
  | "recreating"
  | "restarting"
  | "done"
  | "error";

export interface UpdateRunState {
  phase: UpdateRunPhase;
  progress: number;
  message: string;
  error?: string;
  started_at?: number;
  updated_at?: number;
}

export interface SelfUpdateOptions {
  dockerSockPath?: string;
  watchtowerUrl?: string;
  inspectSelf?: () => Promise<InspectedSelfContainer | null>;
  onRestartRequested?: (exitCode: number) => void;
  pullStallTimeoutMs?: number;
  hostPackageJsonPath?: string;
  bundlePublicKeyPem?: string;
  requireBundleSignature?: boolean;
  allowBundleUpdate?: boolean;
  canStartUpdate?: () =>
    | Promise<{ allowed: boolean; reason?: string }>
    | { allowed: boolean; reason?: string };
}
