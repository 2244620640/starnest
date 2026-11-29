#!/usr/bin/env node
/**
 * 端到端冒烟测试：按模块逐个打真实 HTTP 接口，验证工作台主链路可用。
 *
 * 用法：
 *   node scripts/smoke.mjs                     # 默认测 http://127.0.0.1:57301
 *   node scripts/smoke.mjs --base=http://127.0.0.1:57302
 *
 * 注意：会创建测试会话/文档/媒体任务/打卡记录（都会写入 data/）。
 *       测试完成后可用 --clean 删除本次创建的会话与文档（默认不删）。
 */
const args = process.argv.slice(2);
const BASE = (args.find((a) => a.startsWith('--base='))?.slice(7) || 'http://127.0.0.1:57301').replace(/\/$/, '');
const CLEAN = args.includes('--clean');

const results = [];
const created = { conversations: [], docs: [] };

async function step(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ ok: true, name, ms: Date.now() - started, detail: detail ?? '' });
    console.log(`  \x1b[32m✓\x1b[0m ${name}  \x1b[90m${Date.now() - started}ms\x1b[0m  ${detail ?? ''}`);
  } catch (err) {
    results.push({ ok: false, name, ms: Date.now() - started, detail: err.message });
    console.log(`  \x1b[31m✗\x1b[0m ${name}  ${err.message}`);
  }
}

async function json(path, init) {
  const res = await fetch(`${BASE}${path}`, init);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) throw new Error(`${res.status} ${typeof data === 'object' && data?.error ? data.error : text.slice(0, 160)}`);
  return data;
}

const post = (path, body) => json(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) });
const get = (path) => json(path);

async function main() {
  console.log(`\n\x1b[36m星巢 StarNest · 冒烟测试\x1b[0m  ${BASE}\n`);

  await step('健康检查', async () => {
    const health = await get('/api/health');
    if (!health.ok) throw new Error('health.ok=false');
    return `v${health.version} · ${health.providers} 个厂商`;
  });

  await step('厂商列表 / 模型目录', async () => {
    const providers = await get('/api/providers');
    const models = await get('/api/models');
    if (!providers.length) throw new Error('没有厂商');
    if (!models.length) throw new Error('没有可用模型');
    return `${providers.length} 厂商 / ${models.length} 模型`;
  });

  await step('首页静态资源', async () => {
    const res = await fetch(`${BASE}/`);
    if (!res.ok) throw new Error(`${res.status}`);
    const html = await res.text();
    if (!html.includes('星巢')) throw new Error('HTML 里没有应用标题（前端可能未构建）');
    return `${(html.length / 1024).toFixed(1)}KB`;
  });

  await step('对话流式（mock）', async () => {
    const res = await fetch(`${BASE}/api/chat/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'mock', model: 'nest-pro', content: '冒烟测试：请用一句话介绍星巢' }),
    });
    if (!res.ok) throw new Error(`${res.status} ${await res.text().then((t) => t.slice(0, 120))}`);
    const text = await res.text();
    const events = text.split('\n').filter((line) => line.startsWith('data:')).map((line) => JSON.parse(line.slice(5)));
    const conversationId = events.find((e) => e.type === 'meta')?.conversationId;
    if (conversationId) created.conversations.push(conversationId);
    const done = events.find((e) => e.type === 'done');
    if (!done?.content) throw new Error('没有收到完成事件');
    return `${events.length} 事件 · ${done.content.length} 字`;
  });

  await step('会话持久化', async () => {
    const list = await get('/api/conversations');
    if (!list.length) throw new Error('会话列表为空');
    return `${list.length} 个会话`;
  });

  await step('文档上传 + 正文抽取', async () => {
    const form = new FormData();
    form.append('file', new Blob(['# 星巢冒烟测试\n\n这是一份用于验证文档解析的 Markdown。\n\n- 第一点\n- 第二点'], { type: 'text/markdown' }), 'smoke-test.md');
    const result = await json('/api/docs', { method: 'POST', body: form });
    const docs = Array.isArray(result) ? result : (result.documents ?? []);
    if (!docs.length) throw new Error(`上传未返回文档：${JSON.stringify(result).slice(0, 160)}`);
    created.docs.push(docs[0].id);
    if (!docs[0].text?.includes('星巢冒烟测试')) throw new Error('正文抽取失败');
    return `${docs[0].name} · ${docs[0].kind} · ${docs[0].text.length} 字`;
  });

  await step('文档 AI 变换（mock）', async () => {
    if (!created.docs.length) throw new Error('没有可用的测试文档');
    const result = await post(`/api/docs/${created.docs[0]}/transform`, { action: 'summarize', providerId: 'mock', model: 'nest-pro' });
    if (!result.text) throw new Error('没有返回内容');
    return `${result.text.length} 字`;
  });

  await step('图像生成（mock）', async () => {
    const job = await post('/api/media/image', { providerId: 'mock', prompt: '冒烟测试：星巢的一束极光', width: 768, height: 768 });
    if (job.status !== 'succeeded' || !job.outputs?.length) throw new Error(`任务状态 ${job.status} ${job.error ?? ''}`);
    const url = job.outputs[0].url;
    const res = await fetch(`${BASE}${url}`);
    if (!res.ok) throw new Error(`产出不可访问：${url} ${res.status}`);
    return `${url} · ${(await res.text()).length} 字节`;
  });

  await step('视频生成（mock）', async () => {
    const job = await post('/api/media/video', { providerId: 'mock', prompt: '冒烟测试：镜头缓慢推进', aspect: '16:9', duration: 4 });
    if (job.status !== 'succeeded' || !job.outputs?.length) throw new Error(`任务状态 ${job.status} ${job.error ?? ''}`);
    return job.outputs[0].url;
  });

  await step('画廊', async () => {
    const gallery = await get('/api/media/gallery');
    if (!gallery.length) throw new Error('画廊为空');
    return `${gallery.length} 个产出`;
  });

  await step('3D 状态 / 脚本 / 渲染', async () => {
    const status = await get('/api/3d/status');
    const script = await post('/api/3d/script', { prompt: '冒烟测试：一个光滑的环面与漂浮小球' });
    if (!script.script) throw new Error('没有生成脚本');
    const render = await post('/api/3d/render', { prompt: '冒烟测试渲染', script: script.script });
    if (!render.outputUrl && render.status !== 'succeeded') throw new Error(`渲染失败：${render.error ?? 'unknown'}`);
    return `Blender=${status.installed ? '已安装' : '未安装(演示)'} · 脚本 ${script.script.length} 字 · ${render.outputUrl ?? ''}`;
  });

  await step('宿舍总览 / 打卡', async () => {
    const overview = await get('/api/dorm/overview');
    if (!overview.roommates?.length) throw new Error('没有住客');
    const roommate = overview.roommates[0];
    const before = roommate.affinity;
    const checkin = await post('/api/dorm/checkin', { roommateId: roommate.id });
    if (!checkin.state) throw new Error('打卡没有返回状态');
    return `${overview.roommates.length} 位住客 · ${roommate.name} 好感 ${before} → ${checkin.state.affinity}`;
  });

  await step('每日日常', async () => {
    const progress = await post('/api/dorm/progress', { kind: 'image' });
    if (!progress.ok) throw new Error('进度更新失败');
    return `已完成 ${progress.completed.length} 项`;
  });

  await step('桌宠素材索引', async () => {
    const pets = await get('/api/pets');
    return `${pets.packs?.length ?? 0} 个素材包 · ${(pets.packs ?? []).reduce((sum, pack) => sum + pack.actions.length, 0)} 个动作`;
  });

  if (CLEAN) {
    await step('清理测试数据', async () => {
      for (const id of created.conversations) await fetch(`${BASE}/api/conversations/${id}`, { method: 'DELETE' });
      for (const id of created.docs) await fetch(`${BASE}/api/docs/${id}`, { method: 'DELETE' });
      return `删除 ${created.conversations.length} 会话 / ${created.docs.length} 文档`;
    });
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? `\x1b[31m${failed.length} 项失败\x1b[0m` : '\x1b[32m全部通过\x1b[0m'}  ·  ${results.length - failed.length}/${results.length}\n`);
  process.exit(failed.length ? 1 : 0);
}

main().catch((err) => {
  console.error('\x1b[31m冒烟测试异常：\x1b[0m', err);
  process.exit(1);
});
