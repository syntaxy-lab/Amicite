#!/usr/bin/env node
/**
 * Amicite · 兰言 架构适应度门禁（Architecture Fitness Functions）
 *
 * 自动审计项：
 * 1. [ADP] 后端 `app/src` 与前端 `app/client/src` 文件级 & 包级零循环依赖（Tarjan SCC）
 * 2. [DR-01..06] 后端包单向分层依赖规则（严禁基础设施/领域层反向依赖上层编排与 API）
 * 3. [FSD] 前端基础 UI 原语层 `components/ui` 零反向依赖业务组件、Hooks 或页面
 * 4. [Encapsulation] `app/src/db` 之外零 `.db.` 裸 SQLite 句柄穿透
 * 5. [Config SSOT] `app/src` 中除 `src/core/config.ts` 外零直接读取 `process.env`
 * 6. [Martin Metrics] 输出各后端组件的 Ca、Ce、不稳定性 I、抽象度 A 与主序列距离 D = |A + I - 1|
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const BACKEND_SRC = path.join(ROOT_DIR, "app/src");
const FRONTEND_SRC = path.join(ROOT_DIR, "app/client/src");

const ROOT_COMPAT_SHIMS = new Set([
  "constants.ts",
  "brand.ts",
  "config.ts",
  "logger.ts",
  "runtime.ts",
]);

/**
 * 后端包严格拓扑分层（数值越小越靠近核心/底层；仅允许同层无环或高层依赖低层）
 */
const BACKEND_PACKAGE_LAYER = {
  shared: 0,
  core: 1,
  domain: 1,
  context: 1,
  tar: 1,
  docker: 1,
  errors: 2,
  events: 2,
  "xb-parser": 2,
  media: 3,
  update: 3,
  transport: 3,
  db: 3,
  auth: 4,
  session: 4,
  sync: 5,
  backup: 6,
  api: 7,
  root: 8,
};

function walkSourceFiles(dir, exts = [".ts", ".tsx"]) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkSourceFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext)) && !entry.name.endsWith(".d.ts")) {
      results.push(full);
    }
  }
  return results.sort();
}

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:\\])\/\/.*$/gm, "$1");
}

function parseModuleSpecifiers(source) {
  const cleaned = stripComments(source);
  const specs = [];
  const staticRe =
    /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  let m;
  while ((m = staticRe.exec(cleaned)) !== null) {
    specs.push(m[1]);
  }
  while ((m = dynamicRe.exec(cleaned)) !== null) {
    specs.push(m[1]);
  }
  return specs;
}

function resolveImportTarget(fromFile, spec) {
  let candidateBase = null;
  if (spec.startsWith("@/")) {
    candidateBase = path.join(FRONTEND_SRC, spec.slice(2));
  } else if (spec.startsWith("@shared/")) {
    candidateBase = path.join(BACKEND_SRC, "shared", spec.slice("@shared/".length));
  } else if (spec.startsWith(".")) {
    candidateBase = path.resolve(path.dirname(fromFile), spec);
  } else {
    return null;
  }

  const stripped = candidateBase.replace(/\.(?:js|jsx|mjs|cjs)$/, "");
  const candidates = [
    candidateBase,
    stripped,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    path.join(stripped, "index.ts"),
    path.join(stripped, "index.tsx"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) {
      return path.normalize(c);
    }
  }
  return null;
}

function findStronglyConnectedComponents(nodes, edges) {
  let index = 0;
  const indices = new Map();
  const lowlink = new Map();
  const onStack = new Set();
  const stack = [];
  const cycles = [];

  function strongConnect(v) {
    indices.set(v, index);
    lowlink.set(v, index);
    index += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of edges.get(v) ?? []) {
      if (!nodes.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        scc.push(w);
      } while (w !== v);

      if (scc.length > 1) {
        cycles.push(scc.reverse());
      } else if ((edges.get(v) ?? new Set()).has(v)) {
        cycles.push([v]);
      }
    }
  }

  for (const n of nodes) {
    if (!indices.has(n)) {
      strongConnect(n);
    }
  }
  return cycles;
}

function getBackendPackage(filePath) {
  const rel = path.relative(BACKEND_SRC, filePath).split(path.sep);
  if (rel.length === 1) {
    return ROOT_COMPAT_SHIMS.has(rel[0]) ? "__shim__" : "root";
  }
  return rel[0];
}

function countAbstractDeclarations(source) {
  const cleaned = stripComments(source);
  const interfaces = (cleaned.match(/\bexport\s+interface\s+\w+/g) ?? []).length;
  const typeAliases = (cleaned.match(/\bexport\s+type\s+\w+/g) ?? []).length;
  const abstractClasses = (cleaned.match(/\bexport\s+abstract\s+class\s+\w+/g) ?? []).length;
  const concreteClasses = (cleaned.match(/\bexport\s+class\s+\w+/g) ?? []).length;
  const concreteFns = (cleaned.match(/\bexport\s+(?:async\s+)?function\s+\w+/g) ?? []).length;
  const concreteConsts = (cleaned.match(/\bexport\s+const\s+\w+/g) ?? []).length;
  return {
    abstractCount: interfaces + typeAliases + abstractClasses,
    totalCount:
      interfaces +
      typeAliases +
      abstractClasses +
      concreteClasses +
      concreteFns +
      concreteConsts,
  };
}

const violations = [];

// ---- 1. Backend Graph & Rules ----
const backendFiles = walkSourceFiles(BACKEND_SRC, [".ts"]);
const backendNodeSet = new Set(backendFiles);
const backendFileEdges = new Map();
const pkgNodes = new Set();
const pkgEdges = new Map();
const pkgAbstractStats = new Map();

for (const file of backendFiles) {
  const relFromSrc = path.relative(BACKEND_SRC, file).replace(/\\/g, "/");
  const source = fs.readFileSync(file, "utf8");
  const cleaned = stripComments(source);
  const fromPkg = getBackendPackage(file);

  if (fromPkg !== "__shim__") {
    pkgNodes.add(fromPkg);
    if (!pkgEdges.has(fromPkg)) pkgEdges.set(fromPkg, new Set());
    const curStats = pkgAbstractStats.get(fromPkg) ?? { abstractCount: 0, totalCount: 0 };
    const fileStats = countAbstractDeclarations(source);
    curStats.abstractCount += fileStats.abstractCount;
    curStats.totalCount += fileStats.totalCount;
    pkgAbstractStats.set(fromPkg, curStats);
  }

  // Rule: Config SSOT (process.env only allowed in core/config.ts)
  if (relFromSrc !== "core/config.ts" && /\bprocess\.env\b/.test(cleaned)) {
    violations.push(
      `[Config-SSOT] 禁止在 core/config.ts 之外直接读取 process.env: app/src/${relFromSrc}`
    );
  }

  // Rule: SQLite handle encapsulation (.db.prepare / .db.exec outside src/db/**)
  if (!relFromSrc.startsWith("db/") && /\.db\.(?:prepare|exec|close)\s*\(/.test(cleaned)) {
    violations.push(
      `[DB-Encapsulation] 禁止在 src/db 之外穿透访问底层 SQLite 句柄 (.db.*): app/src/${relFromSrc}`
    );
  }

  const targets = new Set();
  for (const spec of parseModuleSpecifiers(source)) {
    const resolved = resolveImportTarget(file, spec);
    if (!resolved || !backendNodeSet.has(resolved)) continue;
    targets.add(resolved);

    const toRel = path.relative(BACKEND_SRC, resolved).replace(/\\/g, "/");
    const toPkg = getBackendPackage(resolved);

    if (fromPkg !== "__shim__" && toPkg === "__shim__") {
      violations.push(
        `[Shim-Isolation] 内部模块禁止反向引用顶层兼容垫片: app/src/${relFromSrc} -> app/src/${toRel}`
      );
    }

    if (fromPkg !== "__shim__" && toPkg !== "__shim__" && fromPkg !== toPkg) {
      pkgEdges.get(fromPkg).add(toPkg);
      const fromLayer = BACKEND_PACKAGE_LAYER[fromPkg];
      const toLayer = BACKEND_PACKAGE_LAYER[toPkg];
      if (fromLayer === undefined || toLayer === undefined) {
        violations.push(
          `[Layer-Unregistered] 未注册分层包名: ${fromPkg} -> ${toPkg} (${relFromSrc})`
        );
      } else if (toLayer > fromLayer) {
        violations.push(
          `[DR-Layer] 违反整洁架构单向依赖规则: ${fromPkg} (L${fromLayer}) -> ${toPkg} (L${toLayer}) @ app/src/${relFromSrc} -> app/src/${toRel}`
        );
      }
    }
  }
  backendFileEdges.set(file, targets);
}

const backendFileCycles = findStronglyConnectedComponents(backendNodeSet, backendFileEdges);
for (const cycle of backendFileCycles) {
  const formatted = cycle
    .map((f) => `app/src/${path.relative(BACKEND_SRC, f).replace(/\\/g, "/")}`)
    .join(" -> ");
  violations.push(`[ADP-Backend-File] 检测到后端文件循环依赖: ${formatted}`);
}

const backendPkgCycles = findStronglyConnectedComponents(pkgNodes, pkgEdges);
for (const cycle of backendPkgCycles) {
  violations.push(`[ADP-Backend-Package] 检测到后端组件包循环依赖: ${cycle.join(" -> ")}`);
}

// ---- 2. Frontend Graph & FSD UI Layer Rule ----
const frontendFiles = walkSourceFiles(FRONTEND_SRC, [".ts", ".tsx"]);
const frontendNodeSet = new Set([...frontendFiles, ...walkSourceFiles(path.join(BACKEND_SRC, "shared"), [".ts"])]);
const frontendEdges = new Map();

for (const file of frontendFiles) {
  const relFromClient = path.relative(FRONTEND_SRC, file).replace(/\\/g, "/");
  const source = fs.readFileSync(file, "utf8");
  const isUiPrimitive = relFromClient.startsWith("components/ui/");
  const targets = new Set();

  for (const spec of parseModuleSpecifiers(source)) {
    const resolved = resolveImportTarget(file, spec);
    if (!resolved || !frontendNodeSet.has(resolved)) continue;
    targets.add(resolved);

    if (isUiPrimitive && resolved.startsWith(FRONTEND_SRC)) {
      const toRel = path.relative(FRONTEND_SRC, resolved).replace(/\\/g, "/");
      const allowedFromUi =
        toRel.startsWith("components/ui/") || toRel === "lib/utils.ts";
      if (!allowedFromUi) {
        violations.push(
          `[FSD-UI-Primitive] 基础 UI 原语禁止向上依赖业务模块: app/client/src/${relFromClient} -> app/client/src/${toRel}`
        );
      }
    }
  }
  frontendEdges.set(file, targets);
}

const frontendFileCycles = findStronglyConnectedComponents(frontendNodeSet, frontendEdges);
for (const cycle of frontendFileCycles) {
  const formatted = cycle
    .map((f) => `app/${path.relative(path.join(ROOT_DIR, "app"), f).replace(/\\/g, "/")}`)
    .join(" -> ");
  violations.push(`[ADP-Frontend-File] 检测到前端文件循环依赖: ${formatted}`);
}

// ---- 3. Compute Martin Component Metrics (Ca, Ce, I, A, D) ----
const metricRows = [];
let totalD = 0;
for (const pkg of [...pkgNodes].sort()) {
  const ce = (pkgEdges.get(pkg) ?? new Set()).size;
  let ca = 0;
  for (const [other, deps] of pkgEdges.entries()) {
    if (other !== pkg && deps.has(pkg)) ca += 1;
  }
  const instability = ca + ce === 0 ? 0 : ce / (ca + ce);
  const stats = pkgAbstractStats.get(pkg) ?? { abstractCount: 0, totalCount: 0 };
  const abstractness = stats.totalCount === 0 ? 0 : stats.abstractCount / stats.totalCount;
  const distance = Math.abs(abstractness + instability - 1);
  totalD += distance;
  metricRows.push({
    pkg,
    layer: `L${BACKEND_PACKAGE_LAYER[pkg] ?? "?"}`,
    ca,
    ce,
    I: instability.toFixed(2),
    A: abstractness.toFixed(2),
    D: distance.toFixed(2),
  });
}

const avgD = metricRows.length > 0 ? (totalD / metricRows.length).toFixed(2) : "0.00";

console.log(
  `[arch:check] Audited ${backendFiles.length} backend files (${pkgNodes.size} packages) & ${frontendFiles.length} frontend files.`
);
console.log(
  `[arch:check] Cycles: backend_pkg=${backendPkgCycles.length}, backend_file=${backendFileCycles.length}, frontend_file=${frontendFileCycles.length} | Mean Distance <D>=${avgD}`
);
for (const r of metricRows) {
  console.log(
    `  - ${r.pkg.padEnd(11)} (${r.layer}) | Ca=${String(r.ca).padStart(2)} Ce=${String(r.ce).padStart(2)} | I=${r.I} A=${r.A} D=${r.D}`
  );
}

if (violations.length > 0) {
  console.error(`\n[arch:check] FAILED with ${violations.length} architectural violation(s):`);
  for (const v of violations) {
    console.error(`  ✗ ${v}`);
  }
  process.exit(1);
}

console.log("[arch:check] PASSED: 0 dependency cycles, 0 layer violations, 0 encapsulation breaches.");
