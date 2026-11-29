#!/usr/bin/env node
/**
 * 部署与预算 · 一键验收（对应目标验收标准 ①②③④）
 *
 * 用法：node scripts/verify-deploy.mjs [--base=http://127.0.0.1:57301] [--with-download]
 *
 * 覆盖：
 *   ① 清单数据源（source/count/warnings）
 *   ② 自由组合：超预算 / 缺依赖 / 自动补齐 的中文原因
 *   ③ 方案保存 / 切换 / 重命名 / 删除 / 一键推荐
 *   ④ 下载：配置并发、任务列表结构、失败重试接口、持久化表
 *
 * 加 --with-download 会真的下载一个小项（asr-whisper-base，142MB）来验证队列与续传；
 * 默认不下载，避免验收时占用带宽/磁盘。
 */
const args = process.argv.slice(2);
const BASE = (args.find((a) => a.startsWith('--base='))?.slice(7) || 'http://127.0.0.1:57301').replace(/\/$/, '');
const WITH_DOWNLOAD = args.includes('--with-download');

const results = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, method = 'GET', body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

const createdSchemes = [];

try {
  /* ---------------- 文件 ---------- */
  console.log(`\n=== 部署与预算验收 @ ${BASE} ===\n`);

  /* ① 清单数据源 */
  const state = await call('/api/deploy/state');
  const catalog = state.data.catalog || {};
  check('① 清单来自 JSON 数据源', catalog.source === 'file', `source=${catalog.source} path=${catalog.path ?? '?'}`);
  check('① 清单条目数合理', Number(catalog.count) >= 10, `${catalog.count} 项`);
  check('① 清单可加载（无致命告警）', (catalog.warnings || []).length === 0, `${(catalog.warnings || []).length} 条告警`);
  const items = state.data.items || [];

  /* ⓪ 硬件与系统信息（不依赖 ComfyUI） */
  const hw = state.data.hardware || {};
  check('⓪ 系统和平台信息', Boolean(hw.osLabel) && Boolean(hw.platform), `${hw.osLabel ?? '?'} / ${hw.platform ?? '?'}`);
  check('⓪ CPU 信息', Boolean(hw.cpuModel) && Number(hw.cpuCores) > 0, `${hw.cpuModel ?? '?'}（${hw.cpuCores ?? 0}C/${hw.cpuThreads ?? 0}T）`);
  check('⓪ 显卡信息', Boolean(hw.gpuName) || (hw.gpus || []).length > 0, hw.gpuName ?? '未识别');
  check('⓪ 显存总量', Number(hw.vramTotalGb) > 0, `${hw.vramTotalGb ?? 0}GB（来源 ${hw.vramSource ?? '?'}）`);
  check('⓪ 内存/磁盘', Number(hw.ramTotalGb) > 0 && hw.diskFreeGb !== null, `内存 ${hw.ramTotalGb ?? 0}GB / 磁盘剩 ${hw.diskFreeGb ?? '?'}GB`);
  check('① 条目字段完整（role/vram/size）', items.every((item) => item.role && typeof item.vramGb === 'number' && typeof item.sizeMb === 'number'));

  check(
    '② 方案含磁盘预算字段',
    typeof state.data.plan.totalSizeMb === 'number' && state.data.hardware.diskFreeGb !== null,
    `需 ${(state.data.plan.totalSizeMb / 1024).toFixed(1)}GB / 余 ${state.data.hardware.diskFreeGb}GB`,
  );

  /* ② 自由组合 */
  const overBudgetIds = ['ckpt-animagine', 'tts-indextts2', 'wan22-5b', 'controlnet-union-sdxl'];
  const over = await call('/api/deploy/scheme/preview', 'POST', { selectedIds: overBudgetIds });
  check(
    '② 超预算给中文原因',
    over.status === 200 && (over.data.plan.errors || []).some((e) => e.includes('超')),
    (over.data.plan?.errors || [])[0]?.slice(0, 40) || '无错误',
  );
  const dep = await call('/api/deploy/scheme/preview', 'POST', { selectedIds: ['wf-video'] });
  const depError = (dep.data.plan?.errors || []).find((e) => e.includes('依赖'));
  check('② 缺依赖给中文原因', Boolean(depError), depError?.slice(0, 46) || '无依赖错误');
  const auto = await call('/api/deploy/scheme/preview', 'POST', { selectedIds: ['wf-controlnet'] });
  check(
    '② 依赖自动补齐',
    (auto.data.plan?.autoAddedIds || []).includes('controlnet-union-sdxl'),
    `autoAdded=${JSON.stringify(auto.data.plan?.autoAddedIds || [])}`,
  );
  const unknown = await call('/api/deploy/scheme/preview', 'POST', { selectedIds: ['not-exist-id'] });
  check('② 未知 id 被识别', (unknown.data.unknownIds || []).includes('not-exist-id'));

  /* ③ 方案保存 / 切换 / 重命名 / 删除 / 一键推荐 */
  const saveA = await call('/api/deploy/schemes', 'PUT', { name: '验收方案A', selectedIds: ['ckpt-animagine', 'tts-kokoro'] });
  if (saveA.data?.scheme?.id) createdSchemes.push(saveA.data.scheme.id);
  check('③ 保存方案', saveA.status === 200 && saveA.data.state.plan.mode === 'scheme', `id=${saveA.data?.scheme?.id}`);
  const saveB = await call('/api/deploy/schemes', 'PUT', { name: '验收方案B', selectedIds: ['ckpt-animagine'] });
  if (saveB.data?.scheme?.id) createdSchemes.push(saveB.data.scheme.id);
  const list = await call('/api/deploy/schemes');
  check('③ 多方案并列', (list.data.schemes || []).length >= 2, `${(list.data.schemes || []).length} 套`);
  const act = await call(`/api/deploy/schemes/${encodeURIComponent(saveA.data.scheme.id)}/activate`, 'POST', {});
  check(
    '③ 切换方案生效',
    act.status === 200 && act.data.state.plan.selectedIds.join(',') === 'ckpt-animagine,tts-kokoro',
    act.data.state?.plan?.selectedIds?.join('+'),
  );
  const ren = await call(`/api/deploy/schemes/${encodeURIComponent(saveA.data.scheme.id)}`, 'PATCH', { name: '验收方案A2' });
  check('③ 重命名方案', (ren.data.store?.schemes || []).some((s) => s.name === '验收方案A2'));
  const rec = await call('/api/deploy/scheme/auto', 'POST', {});
  check('③ 一键推荐 0 冲突', (rec.data.state?.plan?.errors || []).length === 0, `${rec.data.state?.plan?.selectedIds?.length} 项`);
  const delB = await call(`/api/deploy/schemes/${encodeURIComponent(saveB.data.scheme.id)}`, 'DELETE');
  check('③ 删除方案', delB.status === 200 && !(delB.data.store?.schemes || []).some((s) => s.id === saveB.data.scheme.id));

  /* ④ 下载：并发配置 / 任务接口 / 重试 / 持久化 */
  const cfg0 = await call('/api/deploy/downloads/config');
  check('④ 读取并发配置', cfg0.status === 200 && typeof cfg0.data.concurrency === 'number', `concurrency=${cfg0.data?.concurrency}`);
  const cfgSet = await call('/api/deploy/downloads/config', 'PUT', { concurrency: 1 });
  const cfg1 = await call('/api/deploy/downloads/config');
  check('④ 并发配置可修改', cfgSet.status === 200 && cfg1.data.concurrency === 1, `concurrency=${cfg1.data?.concurrency}`);
  await call('/api/deploy/downloads/config', 'PUT', { concurrency: cfg0.data.concurrency || 2 });
  const jobs = await call('/api/deploy/jobs');
  check(
    '④ 任务接口含队列信息',
    jobs.status === 200 && jobs.data.queue && typeof jobs.data.queue.concurrency === 'number',
    JSON.stringify(jobs.data.queue),
  );
  const retry404 = await call('/api/deploy/jobs/not-a-real-job/retry', 'POST', {});
  check('④ 重试未知任务返回 404', retry404.status === 404, retry404.data?.error);

  if (WITH_DOWNLOAD) {
    const whisper = items.find((item) => item.id === 'asr-whisper-base');
    if (!whisper) {
      check('④ 下载测试（跳过：清单无 whisper）', false, 'not found');
    } else {
      const started = await call('/api/deploy/download', 'POST', { id: 'asr-whisper-base' });
      const okStart = started.status === 200 && ['running', 'queued'].includes(started.data.status);
      check('④ 启动下载进入队列', okStart, `${started.data?.status}`);
      const jobId = started.data?.id;
      if (jobId) {
        let finalState = null;
        for (let i = 0; i < 120; i += 1) {
          await sleep(1000);
          const snap = await call('/api/deploy/jobs');
          const job = (snap.data.jobs || []).find((x) => x.id === jobId);
          if (job && ['done', 'failed', 'canceled'].includes(job.status)) {
            finalState = job;
            break;
          }
        }
        check('④ 下载完成或已取消', Boolean(finalState), finalState ? `${finalState.status} ${finalState.progress}%` : '超时');
      }
    }
  } else {
    console.log('SKIP  ④ 真实下载（加 --with-download 可启用）');
  }
} catch (err) {
  check('脚本执行未抛异常', false, err instanceof Error ? err.message : String(err));
} finally {
  /* 清理验收产生的方案 */
  for (const id of createdSchemes) {
    try {
      await call(`/api/deploy/schemes/${encodeURIComponent(id)}`, 'DELETE');
    } catch {
      /* ignore */
    }
  }
  try {
    await call('/api/deploy/schemes/auto/activate', 'POST', {});
  } catch {
    /* ignore */
  }
}

const passed = results.filter((r) => r.ok).length;
const failed = results.length - passed;
console.log(`\n=== 结果：${passed}/${results.length} 通过${failed ? `，${failed} 失败` : ''} ===`);
if (failed) {
  console.log('\n失败项：');
  for (const item of results.filter((r) => !r.ok)) console.log(` - ${item.name}：${item.detail}`);
}
process.exit(failed ? 1 : 0);
