#!/usr/bin/env node
/**
 * 生成「内置示例皮套」（自带 CC0，可随便分发/商用）
 *
 * 为什么需要它：开源商城里的模型要去官方页面下载，用户第一次打开时工作台是空的。
 * 这里用 Blender 程序化生成一个简化风格小人（GLB），**自带口型/眨眼/表情 shape key**，
 * 正好用来验证整条链路：加载 → 口型驱动 → 眨眼 → 情绪表情 → 透明播送。
 *
 * 产物：assets/avatars/demo-avatar.glb（约几百 KB，CC0）
 *
 * 用法：
 *   node --import tsx scripts/make-demo-avatar.mjs
 *   （需要本机有 Blender 4.x；路径会自动探测，也可用 STARNEST_BLENDER 指定）
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'assets', 'avatars');
const OUT_GLB = path.join(OUT_DIR, 'demo-avatar.glb');

function findBlender() {
  const envPath = process.env.STARNEST_BLENDER;
  if (envPath && fs.existsSync(envPath)) return envPath;
  const candidates = [
    'G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe',
    'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe',
    'C:\\Program Files\\Blender Foundation\\Blender 4.1\\blender.exe',
    'C:\\Program Files\\Blender Foundation\\Blender 4.0\\blender.exe',
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  // 扫描 Program Files
  const base = 'C:\\Program Files\\Blender Foundation';
  if (fs.existsSync(base)) {
    for (const dir of fs.readdirSync(base)) {
      const exe = path.join(base, dir, 'blender.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

const PY = `
import bpy, math, os

bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

def mat(name, color):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    bsdf = m.node_tree.nodes.get("Principled BSDF")
    bsdf.inputs["Base Color"].default_value = (*color, 1)
    bsdf.inputs["Roughness"].default_value = 0.6
    return m

skin = mat("Skin", (0.96, 0.80, 0.72))
hair = mat("Hair", (0.20, 0.24, 0.34))
cloth = mat("Cloth", (0.28, 0.42, 0.72))
dark = mat("Dark", (0.05, 0.05, 0.07))
mouth_mat = mat("Mouth", (0.55, 0.20, 0.24))

parts = []

# 身体（胶囊感：圆柱 + 上下球）
bpy.ops.mesh.primitive_cylinder_add(radius=0.13, depth=0.52, location=(0, 0, 1.10))
body = bpy.context.active_object
body.data.materials.append(cloth)
parts.append(body)

bpy.ops.mesh.primitive_uv_sphere_add(radius=0.13, location=(0, 0, 1.36))
chest = bpy.context.active_object
chest.scale = (1, 0.9, 0.7)
chest.data.materials.append(cloth)
parts.append(chest)

# 头
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.115, location=(0, 0, 1.55), segments=28, ring_count=20)
head = bpy.context.active_object
head.data.materials.append(skin)
parts.append(head)

# 头发（半球壳）
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.122, location=(0, 0.006, 1.578), segments=28, ring_count=20)
hair_mesh = bpy.context.active_object
hair_mesh.scale = (1, 1, 0.85)
hair_mesh.data.materials.append(hair)
parts.append(hair_mesh)

# 眼睛
for x in (-0.042, 0.042):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.019, location=(x, -0.103, 1.572), segments=16, ring_count=12)
    eye = bpy.context.active_object
    eye.data.materials.append(dark)
    parts.append(eye)

# 嘴（小扁球）
bpy.ops.mesh.primitive_uv_sphere_add(radius=0.024, location=(0, -0.104, 1.505), segments=16, ring_count=12)
mouth = bpy.context.active_object
mouth.scale = (1.0, 0.5, 0.55)
mouth.data.materials.append(mouth_mat)
parts.append(mouth)

# 手臂
for x in (-0.165, 0.165):
    bpy.ops.mesh.primitive_cylinder_add(radius=0.035, depth=0.42, location=(x, 0, 1.12))
    arm = bpy.context.active_object
    arm.rotation_euler = (0, math.radians(8 if x > 0 else -8), 0)
    arm.data.materials.append(cloth)
    parts.append(arm)
    bpy.ops.mesh.primitive_uv_sphere_add(radius=0.038, location=(x, 0, 0.9), segments=16, ring_count=12)
    hand = bpy.context.active_object
    hand.data.materials.append(skin)
    parts.append(hand)

# 腿
for x in (-0.06, 0.06):
    bpy.ops.mesh.primitive_cylinder_add(radius=0.045, depth=0.55, location=(x, 0, 0.58))
    leg = bpy.context.active_object
    leg.data.materials.append(hair)
    parts.append(leg)

# 合并成一个网格（shape key 需要单网格）
bpy.ops.object.select_all(action='DESELECT')
for p in parts:
    p.select_set(True)
bpy.context.view_layer.objects.active = parts[0]
bpy.ops.object.join()
avatar = bpy.context.active_object
avatar.name = "StarNestDemoAvatar"

# 平滑
bpy.ops.object.shade_smooth()

# ---- shape keys ----
basis = avatar.shape_key_add(name="Basis")
key_aa = avatar.shape_key_add(name="aa")
key_blink = avatar.shape_key_add(name="vrc.v_blink")
key_joy = avatar.shape_key_add(name="Fcl_ALL_Joy")

# 口型：把鼻子以下、脸前部的顶点向下/向前推（张嘴）
for i, v in enumerate(avatar.data.vertices):
    co = v.co
    if co.z < 1.53 and co.z > 1.48 and co.y < -0.06:
        key_aa.data[i].co = (co.x, co.y - 0.0, co.z - 0.035)
# 眨眼：眼睛附近顶点压扁
for i, v in enumerate(avatar.data.vertices):
    co = v.co
    if co.z > 1.545 and co.z < 1.60 and co.y < -0.055:
        key_blink.data[i].co = (co.x, co.y, 1.572 + (co.z - 1.572) * 0.15)
# 表情：嘴角上扬 + 头微仰
for i, v in enumerate(avatar.data.vertices):
    co = v.co
    if co.z < 1.53 and co.z > 1.48 and co.y < -0.06:
        key_joy.data[i].co = (co.x * 1.25, co.y, co.z + 0.012)

# 让模型面向 -Y（three 相机在 +Z，需绕 Z 轴转 180 度到 +Z 朝向）
avatar.rotation_euler = (0, 0, math.radians(180))
bpy.context.view_layer.objects.active = avatar
bpy.ops.object.select_all(action='DESELECT')
avatar.select_set(True)
bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)

os.makedirs(r"${OUT_DIR}", exist_ok=True)
bpy.ops.export_scene.gltf(
    filepath=r"${OUT_GLB}",
    export_format='GLB',
    export_morph=True,
    export_morph_normal=True,
    export_apply=False,
    use_selection=True,
)
print("DEMO_AVATAR_OK", r"${OUT_GLB}", os.path.getsize(r"${OUT_GLB}"))
`;

const blender = findBlender();
if (!blender) {
  console.error('找不到 Blender：请安装 Blender 4.x，或设置 STARNEST_BLENDER 指向 blender.exe');
  process.exit(1);
}
fs.mkdirSync(path.join(ROOT, '.tmp'), { recursive: true });
const pyFile = path.join(ROOT, '.tmp', `make-demo-avatar-${Date.now()}.py`);
fs.writeFileSync(pyFile, PY, 'utf8');
console.log(`使用 Blender: ${blender}`);
const result = spawnSync(blender, ['-b', '--python', pyFile], { stdio: 'inherit', windowsHide: true });
try {
  fs.unlinkSync(pyFile);
} catch {
  /* ignore */
}
if (result.status !== 0 || !fs.existsSync(OUT_GLB)) {
  console.error(`生成失败（exit=${result.status}）`);
  process.exit(result.status ?? 1);
}
const size = fs.statSync(OUT_GLB).size;
fs.writeFileSync(
  path.join(OUT_DIR, 'LICENSE.txt'),
  [
    'StarNest 内置示例皮套（demo-avatar.glb）',
    '',
    '作者：StarNest 项目（程序化生成，非人工雕刻）',
    '许可：CC0 1.0 公共领域（可自由使用、修改、商用，无需署名）',
    '生成脚本：scripts/make-demo-avatar.mjs',
    `生成时间：${new Date().toISOString()}`,
    '',
    '说明：这是一个简化风格小人，带 aa(口型) / vrc.v_blink(眨眼) / Fcl_ALL_Joy(表情) 三个 morph target，',
    '用于验证星巢的皮套链路（加载/口型/眨眼/情绪/透明播送）。正式直播请使用你自己导入的模型。',
  ].join('\n'),
  'utf8',
);
console.log(`✓ 已生成 ${OUT_GLB}（${(size / 1024).toFixed(1)}KB，CC0）`);
console.log('下一步：打开星巢 → 虚拟形象 → 模型列表里会出现「内置示例皮套」→ 设为默认即可看到嘴动/眨眼。');
