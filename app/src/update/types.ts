export const DOCKER_SOCK = "/var/run/docker.sock";
export const DEFAULT_IMAGE_REF = "ghcr.io/syntaxy-lab/amicite-app:latest";
export const DEFAULT_GHCR_MIRRORS = ["ghcr.1ms.run", "ghcr.nju.edu.cn"] as const;
export const DOCKER_CLIENT_USER_AGENT =
  "docker/27.3.1 go/go1.22.7 git-commit/41ca978 kernel/6.8.0 os/linux arch/amd64";
export const MAX_BUNDLE_LAYER_BYTES = 80 * 1024 * 1024;
export const TAR_BLOCK_SIZE = 512;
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

export interface DockerContainerInspect {
  Id: string;
  Name: string;
  Image: string;
  Config?: {
    Image?: string;
    Env?: string[];
    Cmd?: string[] | null;
    Labels?: Record<string, string>;
    ExposedPorts?: Record<string, Record<string, never>>;
  };
  HostConfig?: Record<string, unknown>;
  NetworkSettings?: {
    Networks?: Record<string, Record<string, unknown>>;
  };
}

export interface DockerImageInspect {
  Id: string;
  Created?: string;
  RepoDigests?: string[];
}

export interface InspectedSelfContainer {
  container: DockerContainerInspect;
  image: DockerImageInspect | null;
}

export interface SelfUpdateOptions {
  dockerSockPath?: string;
  watchtowerUrl?: string;
  inspectSelf?: () => Promise<InspectedSelfContainer | null>;
  onRestartRequested?: (exitCode: number) => void;
  pullStallTimeoutMs?: number;
  canStartUpdate?: () =>
    | Promise<{ allowed: boolean; reason?: string }>
    | { allowed: boolean; reason?: string };
}
