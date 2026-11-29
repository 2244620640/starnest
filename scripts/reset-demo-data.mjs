/**
 * 一次性清理脚本：清空开发/验证阶段产生的测试数据，保留厂商、住客、设置。
 * 用法（需先停止后端）：node scripts/reset-demo-data.mjs [--keep-pets]
 */
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDirs = ['data/uploads', 'data/media/images', 'data/media/videos', 'data/media/renders', 'data/exports', 'data/scripts', 'data/backup'];
const workspaceDir = path.join(ROOT, 'workspace');

const dbFile = path.join(ROOT, 'data', 'starnest.db');
if (fs.existsSync(dbFile)) {
  const db = new DatabaseSync(dbFile);
  for (const table of ['messages', 'conversations', 'documents', 'media_jobs', 'assets']) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
  db.prepare("DELETE FROM activities").run();
  db.prepare("DELETE FROM kv WHERE key LIKE 'dorm.skins' OR key LIKE 'dorm.profiles'").run();
  db.prepare("INSERT INTO activities (kind, text, created_at) VALUES ('system', '星巢已就绪：接一个模型，或直接用内置演示引擎开始。', ?)").run(Date.now());
  db.exec('VACUUM');
  db.close();
  console.log('已清空测试会话 / 文档 / 媒体任务 / 上传物');
}

for (const dir of dataDirs) {
  const full = path.join(ROOT, dir);
  if (!fs.existsSync(full)) continue;
  for (const entry of fs.readdirSync(full)) {
    fs.rmSync(path.join(full, entry), { recursive: true, force: true });
  }
}
console.log('已清理 data 下的上传 / 生成物 / 导出 / 脚本 / 备份');

if (fs.existsSync(workspaceDir)) {
  for (const entry of fs.readdirSync(workspaceDir)) {
    fs.rmSync(path.join(workspaceDir, entry), { recursive: true, force: true });
  }
  console.log('已清空 workspace/（代码工作室沙箱）');
}

console.log('完成。重新启动后端即可得到干净的工作台。');
