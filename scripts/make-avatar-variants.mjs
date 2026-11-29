#!/usr/bin/env node
/**
 * 生成多套「皮套方案」并给出可量化对比数据（本机离线，无需权重/网络）
 *
 * 背景：AI 图生皮套（TripoSR / SF3D / InstantMesh / Hunyuan3D-2 / CharacterGen / Charakuru）都需要下载权重，
 * 本机到 GitHub/HuggingFace 直连不可达（实测 000）。为了不让「多方案对比」卡住，这里用**程序化生成**先交付
 * 4 套可直接使用的方案，并给出真实的生成耗时/文件大小/面数/morph 情况/渲染预览，供人工按「时间 vs 效果」挑选。
 *
 * 产物：assets/avatars/variants/<id>.glb + <id>.png（预览）+ variants.json（指标）
 *
 * 用法：
 *   node --import tsx scripts/make-avatar-variants.mjs            # 生成全部方案
 *   node --import tsx scripts/make-avatar-variants.mjs A C        # 只生成指定方案
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'assets', 'avatars', 'variants');

/** 四套方案：靠参数区分风格（比例、配色、发型、配饰） */
const VARIANTS = [
  {
    id: 'A-q-round',
    name: 'A · Q 版圆润（大头短身，粉发）',
    headScale: 1.35,
    bodyScale: 0.85,
    height: 1.2,
    hair: [0.98, 0.55, 0.72],
    cloth: [0.98, 0.86, 0.92],
    skin: [0.98, 0.84, 0.78],
    hairStyle: 'bob',
    accent: [1.0, 0.72, 0.85],
  },
  {
    id: 'B-fresh-boy',
    name: 'B · 清爽少年（中等比例，蓝灰短发）',
    headScale: 1.0,
    bodyScale: 1.0,
    height: 1.42,
    hair: [0.32, 0.40, 0.52],
    cloth: [0.30, 0.44, 0.68],
    skin: [0.95, 0.80, 0.72],
    hairStyle: 'short',
    accent: [0.45, 0.78, 0.98],
  },
  {
    id: 'C-tall-girl',
    name: 'C · 高挑少女（长身，紫发长发型）',
    headScale: 0.92,
    bodyScale: 1.12,
    height: 1.55,
    hair: [0.55, 0.36, 0.82],
    cloth: [0.22, 0.20, 0.30],
    skin: [0.97, 0.84, 0.78],
    hairStyle: 'long',
    accent: [0.78, 0.62, 1.0],
  },
  {
    id: 'D-mecha',
    name: 'D · 机械助手（深色 + 青色光带）',
    headScale: 1.0,
    bodyScale: 0.98,
    height: 1.45,
    hair: [0.16, 0.19, 0.24],
    cloth: [0.13, 0.15, 0.19],
    skin: [0.52, 0.56, 0.62],
    hairStyle: 'cap',
    accent: [0.25, 0.95, 0.98],
  },
];

function findBlender() {
  if (process.env.STARNEST_BLENDER && fs.existsSync(process.env.STARNEST_BLENDER)) return process.env.STARNEST_BLENDER;
  const candidates = [
    'G:\\Blender\\blender-4.2.23-windows-x64\\blender.exe',
    'C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe',
  ];
  for (const candidate of candidates) if (fs.existsSync(candidate)) return candidate;
  const base = 'C:\\Program Files\\Blender Foundation';
  if (fs.existsSync(base)) {
    for (const dir of fs.readdirSync(base)) {
      const exe = path.join(base, dir, 'blender.exe');
      if (fs.existsSync(exe)) return exe;
    }
  }
  return null;
}

function buildPython(v, glbPath, pngPath) {
  return `
import bpy, math, os, time
t0 = time.time()
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

def mat(name, color, metal=0.0, rough=0.65):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes.get("Principled BSDF")
    b.inputs["Base Color"].default_value = (*color, 1)
    b.inputs["Roughness"].default_value = rough
    b.inputs["Metallic"].default_value = metal
    return m

skin = mat("Skin", (${v.skin[0]}, ${v.skin[1]}, ${v.skin[2]}))
hair = mat("Hair", (${v.hair[0]}, ${v.hair[1]}, ${v.hair[2]}), 0.1)
cloth = mat("Cloth", (${v.cloth[0]}, ${v.cloth[1]}, ${v.cloth[2]}))
accent = mat("Accent", (${v.accent[0]}, ${v.accent[1]}, ${v.accent[2]}), 0.6, 0.3)
dark = mat("Dark", (0.04, 0.04, 0.06))

H = ${v.height}
head_r = 0.115 * ${v.headScale}
body_top = H - head_r * 2.25
body_h = body_top * 0.55
body_r = 0.13 * ${v.bodyScale}

parts = []

# 躯干（上宽下窄：圆柱 + 球肩）
bpy.ops.mesh.primitive_cylinder_add(radius=body_r, depth=body_h, location=(0, 0, body_h * 0.5 + H * 0.16))
torso = bpy.context.active_object
torso.data.materials.append(cloth)
parts.append(torso)

bpy.ops.mesh.primitive_uv_sphere_add(radius=body_r, location=(0, 0, body_h + H * 0.16))
chest = bpy.context.active_object
chest.scale = (1, 0.9, 0.62)
chest.data.materials.append(cloth)
parts.append(chest)

# 头
head_z = H - head_r * 1.15
bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r, location=(0, 0, head_z), segments=32, ring_count=24)
head = bpy.context.active_object
head.data.materials.append(skin)
parts.append(head)

# 发型
if "${v.hairStyle}" == "long":
    bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 1.04, location=(0, 0.008, head_z + head_r * 0.22), segments=32, ring_count=24)
    cap = bpy.context.active_object
    cap.scale = (1.02, 1.02, 0.9)
    cap.data.materials.append(hair)
    parts.append(cap)
    bpy.ops.mesh.primitive_cube_add(size=1, location=(0, head_r * 0.78, head_z - head_r * 1.15))
    back = bpy.context.active_object
    back.scale = (head_r * 1.85, head_r * 0.42, head_r * 2.6)
    back.data.materials.append(hair)
    parts.append(back)
elif "${v.hairStyle}" == "cap":
    bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 1.06, location=(0, 0.004, head_z + head_r * 0.18), segments=32, ring_count=16)
    cap = bpy.context.active_object
    cap.scale = (1.03, 1.03, 0.72)
    cap.data.materials.append(hair)
    parts.append(cap)
    bpy.ops.mesh.primitive_torus_add(major_radius=head_r * 1.02, minor_radius=head_r * 0.06, location=(0, 0, head_z + head_r * 0.05))
    band = bpy.context.active_object
    band.data.materials.append(accent)
    parts.append(band)
elif "${v.hairStyle}" == "bob":
    bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 1.06, location=(0, 0.004, head_z + head_r * 0.16), segments=32, ring_count=24)
    cap = bpy.context.active_object
    cap.scale = (1.05, 1.05, 0.95)
    cap.data.materials.append(hair)
    parts.append(cap)
    for sx in (-1, 1):
        bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 0.42, location=(sx * head_r * 0.92, 0.01, head_z - head_r * 0.35), segments=20, ring_count=14)
        side = bpy.context.active_object
        side.scale = (1, 1, 1.5)
        side.data.materials.append(hair)
        parts.append(side)
else:
    bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 1.05, location=(0, 0.004, head_z + head_r * 0.2), segments=32, ring_count=20)
    cap = bpy.context.active_object
    cap.scale = (1.04, 1.04, 0.78)
    cap.data.materials.append(hair)
    parts.append(cap)

# 眼睛（发光/深色）
for sx in (-1, 1):
    bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 0.16, location=(sx * head_r * 0.36, -head_r * 0.9, head_z + head_r * 0.05), segments=18, ring_count=14)
    eye = bpy.context.active_object
    eye.scale = (1, 0.68, 1.15)
    eye.data.materials.append(accent if "${v.hairStyle}" == "cap" else dark)
    parts.append(eye)

# 嘴
bpy.ops.mesh.primitive_uv_sphere_add(radius=head_r * 0.2, location=(0, -head_r * 0.94, head_z - head_r * 0.42), segments=18, ring_count=12)
mouth = bpy.context.active_object
mouth.scale = (1.0, 0.45, 0.55)
m_mouth = mat("Mouth", (0.62, 0.24, 0.28))
mouth.data.materials.append(m_mouth)
parts.append(mouth)

# 手臂 + 手
for sx in (-1, 1):
    bpy.ops.mesh.primitive_cylinder_add(radius=body_r * 0.26, depth=body_h * 0.9, location=(sx * (body_r + body_r * 0.3), 0, body_h * 0.55 + H * 0.16))
    arm = bpy.context.active_object
    arm.rotation_euler = (0, math.radians(10 * sx), 0)
    arm.data.materials.append(cloth if "${v.hairStyle}" != "cap" else skin)
    parts.append(arm)
    bpy.ops.mesh.primitive_uv_sphere_add(radius=body_r * 0.28, location=(sx * (body_r + body_r * 0.42), 0, body_h * 0.1 + H * 0.14))
    hand = bpy.context.active_object
    hand.data.materials.append(skin)
    parts.append(hand)

# 腿
for sx in (-1, 1):
    bpy.ops.mesh.primitive_cylinder_add(radius=body_r * 0.34, depth=H * 0.34, location=(sx * body_r * 0.45, 0, H * 0.17))
    leg = bpy.context.active_object
    leg.data.materials.append(hair if "${v.hairStyle}" != "cap" else cloth)
    parts.append(leg)

# 合并
bpy.ops.object.select_all(action='DESELECT')
for p in parts:
    p.select_set(True)
bpy.context.view_layer.objects.active = parts[0]
bpy.ops.object.join()
avatar = bpy.context.active_object
avatar.name = "${v.id}"
bpy.ops.object.shade_smooth()
bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

# shape keys：口型 / 眨眼 / 表情
basis = avatar.shape_key_add(name="Basis")
key_aa = avatar.shape_key_add(name="aa")
key_blink = avatar.shape_key_add(name="vrc.v_blink")
key_joy = avatar.shape_key_add(name="Fcl_ALL_Joy")

mouth_c = (0, -head_r * 0.94, head_z - head_r * 0.42)
eye_z = head_z + head_r * 0.05
for i, vert in enumerate(avatar.data.vertices):
    co = vert.co
    # 嘴部：向下张开
    dm = math.dist(co, mouth_c)
    if dm < head_r * 0.34:
        key_aa.data[i].co = (co.x, co.y - 0.004, co.z - head_r * 0.22 * (1 - dm / (head_r * 0.34)))
    # 眼睛：压扁
    if abs(co.z - eye_z) < head_r * 0.16 and co.y < -head_r * 0.5:
        key_blink.data[i].co = (co.x, co.y, eye_z + (co.z - eye_z) * 0.12)
    # 表情：嘴角上扬
    if dm < head_r * 0.34:
        key_joy.data[i].co = (co.x * 1.25, co.y, co.z + head_r * 0.05)

# 朝向 +Z（星巢相机在 +Z）
avatar.rotation_euler = (0, 0, math.pi)
bpy.context.view_layer.objects.active = avatar
bpy.ops.object.select_all(action='DESELECT')
avatar.select_set(True)
bpy.ops.object.transform_apply(location=False, rotation=True, scale=True)

os.makedirs(r"${path.dirname(glbPath)}", exist_ok=True)
bpy.ops.export_scene.gltf(filepath=r"${glbPath}", export_format='GLB', export_morph=True, export_apply=False, use_selection=True)

verts = len(avatar.data.vertices)
tris = len(avatar.data.polygons)
gen_ms = int((time.time() - t0) * 1000)

# 预览渲染（EEVEE，透明背景）
scene.render.engine = 'BLENDER_EEVEE_NEXT' if 'BLENDER_EEVEE_NEXT' in [e.identifier for e in bpy.types.RenderSettings.bl_rna.properties['engine'].enum_items] else 'BLENDER_EEVEE'
scene.render.resolution_x = 480
scene.render.resolution_y = 640
scene.render.film_transparent = True
cam_data = bpy.data.cameras.new("Cam")
cam_data.lens = 60
cam = bpy.data.objects.new("Cam", cam_data)
scene.collection.objects.link(cam)
cam.location = (0, -H * 2.15, H * 0.62)
cam.rotation_euler = (math.radians(84), 0, 0)
scene.camera = cam
light_data = bpy.data.lights.new("Key", type='AREA')
light_data.energy = 220
light_data.size = 3
light = bpy.data.objects.new("Key", light_data)
scene.collection.objects.link(light)
light.location = (1.6, -2.2, H * 1.5)
light.rotation_euler = (math.radians(55), 0, math.radians(35))
fill_data = bpy.data.lights.new("Fill", type='AREA')
fill_data.energy = 80
fill_data.size = 4
fill = bpy.data.objects.new("Fill", fill_data)
scene.collection.objects.link(fill)
fill.location = (-2.0, -1.4, H * 0.9)
fill.rotation_euler = (math.radians(75), 0, math.radians(-55))
r0 = time.time()
scene.render.filepath = r"${pngPath}"
bpy.ops.render.render(write_still=True)
render_ms = int((time.time() - r0) * 1000)

print("VARIANT_STATS", "${v.id}", verts, tris, gen_ms, render_ms)
`;
}

const blender = findBlender();
if (!blender) {
  console.error('找不到 Blender：请安装 Blender 4.x 或设置 STARNEST_BLENDER');
  process.exit(1);
}
fs.mkdirSync(OUT_DIR, { recursive: true });
const only = process.argv.slice(2);
const targets = only.length ? VARIANTS.filter((v) => only.some((id) => v.id.includes(id))) : VARIANTS;
if (!targets.length) {
  console.error(`没有匹配的方案：${only.join(', ')}`);
  process.exit(1);
}

const results = [];
for (const v of targets) {
  const glbPath = path.join(OUT_DIR, `${v.id}.glb`);
  const pngPath = path.join(OUT_DIR, `${v.id}.png`);
  const pyFile = path.join(ROOT, '.tmp', `variant-${v.id}-${Date.now()}.py`);
  fs.writeFileSync(pyFile, buildPython(v, glbPath, pngPath), 'utf8');
  console.log(`\n▶ 生成 ${v.name}`);
  const started = Date.now();
  const run = spawnSync(blender, ['-b', '--python', pyFile], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, encoding: 'utf8' });
  const totalMs = Date.now() - started;
  try {
    fs.unlinkSync(pyFile);
  } catch {
    /* ignore */
  }
  const stdout = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const match = stdout.match(new RegExp(`VARIANT_STATS ${v.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} (\\d+) (\\d+) (\\d+) (\\d+)`));
  const ok = run.status === 0 && fs.existsSync(glbPath);
  const record = {
    id: v.id,
    name: v.name,
    glb: path.relative(ROOT, glbPath).replace(/\\/g, '/'),
    preview: fs.existsSync(pngPath) ? path.relative(ROOT, pngPath).replace(/\\/g, '/') : null,
    ok,
    totalMs,
    genMs: match ? Number(match[3]) : null,
    renderMs: match ? Number(match[4]) : null,
    verts: match ? Number(match[1]) : null,
    tris: match ? Number(match[2]) : null,
    sizeBytes: fs.existsSync(glbPath) ? fs.statSync(glbPath).size : 0,
    exitCode: run.status,
    error: ok ? null : stdout.split(/\r?\n/).filter((line) => /Error|Traceback|Exception/.test(line)).slice(-3).join(' | ') || `exit=${run.status}`,
  };
  results.push(record);
  console.log(
    ok
      ? `  ✓ ${(record.sizeBytes / 1024).toFixed(0)}KB · ${record.verts} 顶点 / ${record.tris} 面 · 生成 ${record.genMs}ms · 渲染 ${record.renderMs}ms · 总计 ${totalMs}ms`
      : `  ✗ 失败：${record.error}`,
  );
}

const manifestFile = path.join(OUT_DIR, 'variants.json');
fs.writeFileSync(
  manifestFile,
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      blender,
      note: '本文件由 scripts/make-avatar-variants.mjs 生成：每套方案的耗时/体积/面数/预览图。挑一套后可在星巢「虚拟形象」页一键导入。',
      variants: results,
    },
    null,
    2,
  ) + '\n',
  'utf8',
);
console.log(`\n清单：${path.relative(ROOT, manifestFile)}`);
console.log('下一步：打开星巢 → 虚拟形象 → 商城下方选择/导入对应方案，或把 assets/avatars/variants/*.glb 拷到 data/avatars/');
