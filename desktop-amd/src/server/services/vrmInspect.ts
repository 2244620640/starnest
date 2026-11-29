import fs from 'node:fs';
import path from 'node:path';

/**
 * VRM / GLB 自检（纯 Node，不依赖 three.js）
 *
 * 用途：用户拿到皮套模型后，先看清楚它「有什么」——再决定怎么校准：
 *  - 是不是 VRM（0.x 用 `VRM` 扩展，1.0 用 `VRMC_vrm`）；
 *  - 有哪些 morph target（口型 `aa/ee/ih/oh/ou` 或 `vrc.v_aa`、眨眼 `blink`、表情 `Fcl_*`）；
 *  - 有没有骨骼（人形模型一般 50–60 根）、身体包围盒尺寸（判断单位是米还是厘米）；
 *  - 文件是否完整（GLB 头/chunk 长度校验）。
 *
 * 只读 GLB 容器 + JSON chunk，不解析几何体 → 毫秒级，几十 MB 也不吃内存。
 */

export interface VrmInspectResult {
  ok: boolean;
  file: string;
  name: string;
  sizeBytes: number;
  /** glTF 版本（2 目前都是 2） */
  gltfVersion?: number;
  generator?: string;
  /** VRM 版本：0.0 / 1.0 / 未检测到 */
  vrmVersion: '0.0' | '1.0' | null;
  extensionsUsed: string[];
  /** 网格数 / 材质数 / 节点数 */
  meshes: number;
  materials: number;
  nodes: number;
  /** 骨骼（skin joints 去重） */
  boneCount: number;
  /** 所有 morph target 名（去重、排序） */
  morphTargets: string[];
  /** 按用途猜的分类（口型/眨眼/表情） */
  guesses: {
    mouth: string[];
    blink: string[];
    expressions: string[];
  };
  /** 身体包围盒（米，来自 POSITION accessor 的 min/max 汇总） */
  bbox?: { width: number; height: number; depth: number };
  /** 动画数量 */
  animations: number;
  warnings: string[];
  error?: string;
}

const GLB_MAGIC = 0x46546c67; // 'glTF'
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;

const MOUTH_PATTERN = /^(vrc\.v_aa|aa|a|mouth_open|mouthopen|fcl_mth_a|fcl_mth_ai)$/i;
const BLINK_PATTERN = /^(vrc\.v_blink|blink|blink_1|fcl_eye_close.*|eyeclose.*|eyesclosed.*)$/i;
const EXPRESSION_PATTERN = /^(fcl_all_|fcl_eye_|fcl_brow_|fcl_mth_|vrc\.v_(angry|happy|sad|relaxed|surprised)|joy|angry|sorrow|fun|surprised|relaxed)/i;

interface GltfJson {
  asset?: { version?: string; generator?: string };
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  nodes?: Array<{ name?: string; mesh?: number; skin?: number }>;
  meshes?: Array<{ name?: string; extras?: { targetNames?: string[] }; primitives?: Array<{ targets?: unknown[] }> }>;
  materials?: unknown[];
  skins?: Array<{ joints?: number[] }>;
  accessors?: Array<{ min?: number[]; max?: number[] }>;
  animations?: unknown[];
}

/** 解析 GLB：返回 JSON chunk（失败抛错，带中文原因） */
export function readGlbJson(file: string): { json: GltfJson; version: number; binBytes: number } {
  const stat = fs.statSync(file);
  if (stat.size < 20) throw new Error('文件太小，不是有效的 GLB/VRM');
  const head = Buffer.alloc(12);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, 12, 0);
    if (head.readUInt32LE(0) !== GLB_MAGIC) throw new Error('不是 GLB 容器（VRM 必须是 GLB 格式；.vrm 扩展名但内容不是 GLB）');
    const version = head.readUInt32LE(4);
    if (version !== 2) throw new Error(`GLB 版本 ${version} 不支持（需要 glTF 2.0）`);
    const total = head.readUInt32LE(8);
    if (total > stat.size + 16) throw new Error(`GLB 头声明的长度(${total})大于文件大小(${stat.size})，文件可能被截断`);

    // 读第一个 chunk 头
    const chunkHead = Buffer.alloc(8);
    fs.readSync(fd, chunkHead, 0, 8, 12);
    const chunkLen = chunkHead.readUInt32LE(0);
    const chunkType = chunkHead.readUInt32LE(4);
    if (chunkType !== CHUNK_JSON) throw new Error('第一个 chunk 不是 JSON（GLB 结构异常）');
    if (chunkLen <= 0 || 12 + 8 + chunkLen > stat.size + 16) throw new Error('JSON chunk 长度异常，文件可能损坏');
    const jsonBuf = Buffer.alloc(chunkLen);
    fs.readSync(fd, jsonBuf, 0, chunkLen, 20);
    const json = JSON.parse(jsonBuf.toString('utf8').replace(/\u0000+$/, '')) as GltfJson;

    let binBytes = 0;
    const binHead = Buffer.alloc(8);
    const binOff = 20 + chunkLen;
    if (binOff + 8 <= stat.size) {
      fs.readSync(fd, binHead, 0, 8, binOff);
      if (binHead.readUInt32LE(4) === CHUNK_BIN) binBytes = binHead.readUInt32LE(0);
    }
    return { json, version, binBytes };
  } finally {
    fs.closeSync(fd);
  }
}

/** 自检一个 VRM/GLB 文件 */
export function inspectVrm(file: string): VrmInspectResult {
  const base: VrmInspectResult = {
    ok: false,
    file,
    name: path.basename(file),
    sizeBytes: 0,
    vrmVersion: null,
    extensionsUsed: [],
    meshes: 0,
    materials: 0,
    nodes: 0,
    boneCount: 0,
    morphTargets: [],
    guesses: { mouth: [], blink: [], expressions: [] },
    animations: 0,
    warnings: [],
  };
  try {
    base.sizeBytes = fs.statSync(file).size;
    const { json } = readGlbJson(file);
    const ext = json.extensionsUsed ?? [];
    base.extensionsUsed = ext;
    base.gltfVersion = Number(json.asset?.version ?? 2);
    base.generator = json.asset?.generator;
    base.vrmVersion = ext.includes('VRMC_vrm') ? '1.0' : ext.includes('VRM') ? '0.0' : null;
    base.meshes = json.meshes?.length ?? 0;
    base.materials = json.materials?.length ?? 0;
    base.nodes = json.nodes?.length ?? 0;
    base.animations = json.animations?.length ?? 0;

    const joints = new Set<number>();
    for (const skin of json.skins ?? []) for (const joint of skin.joints ?? []) joints.add(joint);
    base.boneCount = joints.size;

    // morph target 名：优先 mesh.extras.targetNames，否则用 target 数量占位
    const names = new Set<string>();
    for (const mesh of json.meshes ?? []) {
      const targetNames = mesh.extras?.targetNames;
      if (Array.isArray(targetNames)) for (const name of targetNames) if (name) names.add(String(name));
      else {
        const count = mesh.primitives?.[0]?.targets?.length ?? 0;
        if (count > 0) base.warnings.push(`网格「${mesh.name ?? '(未命名)'}」有 ${count} 个 morph target 但没有名字（部分导出器不写 targetNames）`);
      }
    }
    base.morphTargets = [...names].sort();
    base.guesses = {
      mouth: base.morphTargets.filter((name) => MOUTH_PATTERN.test(name)),
      blink: base.morphTargets.filter((name) => BLINK_PATTERN.test(name)),
      expressions: base.morphTargets.filter((name) => EXPRESSION_PATTERN.test(name)),
    };

    // 包围盒：把带 POSITION 的 accessor 的 min/max 汇总（单位通常是米）
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const accessor of json.accessors ?? []) {
      if (!accessor.min || !accessor.max) continue;
      if (accessor.min.length !== 3) continue;
      minX = Math.min(minX, accessor.min[0]);
      minY = Math.min(minY, accessor.min[1]);
      minZ = Math.min(minZ, accessor.min[2]);
      maxX = Math.max(maxX, accessor.max[0]);
      maxY = Math.max(maxY, accessor.max[1]);
      maxZ = Math.max(maxZ, accessor.max[2]);
    }
    if (Number.isFinite(minY) && Number.isFinite(maxY)) {
      base.bbox = {
        width: Math.round((maxX - minX) * 1000) / 1000,
        height: Math.round((maxY - minY) * 1000) / 1000,
        depth: Math.round((maxZ - minZ) * 1000) / 1000,
      };
    }

    // 结论性提醒
    if (!base.vrmVersion) base.warnings.push('不是 VRM（没有 VRM / VRMC_vrm 扩展）：可以当普通 GLB 显示，但没有标准表情/口型约定');
    if (base.vrmVersion && !base.guesses.mouth.length) base.warnings.push('没找到口型 morph（aa/ee/ih/oh/ou 或 vrc.v_aa）：说话时只能做整体起伏');
    if (base.vrmVersion && !base.guesses.blink.length) base.warnings.push('没找到眨眼 morph（blink / vrc.v_blink）');
    if (base.bbox && base.bbox.height > 0) {
      if (base.bbox.height > 10) base.warnings.push(`身高 ${base.bbox.height} 看起来是厘米单位（VRM 规范要求米），显示时会被自动缩放`);
      else if (base.bbox.height < 0.5) base.warnings.push(`身高 ${base.bbox.height}m 偏小，可能不是完整人形或单位异常`);
    }
    if (!base.warnings.length) base.warnings.push('未发现明显问题');
    base.ok = true;
    return base;
  } catch (err) {
    base.error = `无法解析：${(err as Error).message}`;
    return base;
  }
}
