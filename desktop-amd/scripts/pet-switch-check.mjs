// Pet window CDP test: verifies click-through toggling + live character switching.
// Usage: node pet_cdp_test.mjs   (expects Electron with --remote-debugging-port=9333 running)
const CDP = 'http://127.0.0.1:9333';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listTargets() {
  const res = await fetch(`${CDP}/json/list`);
  return res.json();
}

async function waitForTargets(timeoutMs = 25000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const list = await listTargets();
      const pet = list.find((t) => t.type === 'page' && t.url.includes('#/pet'));
      const main = list.find((t) => t.type === 'page' && !t.url.includes('#/pet'));
      if (pet && main) return { pet, main };
    } catch {
      /* not ready */
    }
    await sleep(400);
  }
  throw new Error('CDP targets not ready');
}

class Cdp {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        this.pending.get(msg.id)(msg);
        this.pending.delete(msg.id);
      }
    };
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const msg = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (msg.result && msg.result.exceptionDetails) {
      return { error: String(msg.result.exceptionDetails.text || msg.result.exceptionDetails.exception?.description || '') };
    }
    return msg.result?.result?.value;
  }
}

const { pet, main } = await waitForTargets();
const port = new URL(main.url).port;
const api = `http://127.0.0.1:${port}`;
const ws = new WebSocket(pet.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
const cdp = new Cdp(ws);
await cdp.send('Runtime.enable');
await sleep(600);

const out = { port };
out.initial = JSON.parse(
  await cdp.eval(`(() => { const p = document.querySelector('.pet-window'); const c = document.querySelector('.pet-sprite'); return JSON.stringify({ roommate: p?.dataset.roommateId || null, sprite: p?.dataset.sprite || null, canvas: c ? { w: c.width, h: c.height } : null, hasSetIgnoreMouse: typeof window.starnestDesktop?.setIgnoreMouse === 'function', electron: window.starnestDesktop?.electron || null }); })()`),
);

const original = await (await fetch(`${api}/api/settings`)).json();
out.original = { petRoommateId: original.petRoommateId, petSize: original.petSize };

// 1) hover over pet pixels -> renderer should call setIgnoreMouse(false), PowerShell checks WS_EX_TRANSPARENT
out.hover = await cdp.eval(`(() => { const c = document.querySelector('.pet-sprite'); if (!c) return 'no-canvas'; const r = c.getBoundingClientRect(); const x = r.left + r.width / 2; const y = r.top + r.height / 2; window.dispatchEvent(new MouseEvent('mousemove', { clientX: x, clientY: y, bubbles: true })); return JSON.stringify({ x: Math.round(x), y: Math.round(y) }); })()`);
await sleep(2500);

// 2) leave pet pixels -> renderer should call setIgnoreMouse(true) again
out.leave = await cdp.eval(`(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1, bubbles: true })); return 'left'; })()`);
await sleep(2000);

// 3) switch character from the main app's settings API; pet window should follow within ~3s
const target = original.petRoommateId === 'claude' ? 'gemini' : 'claude';
const patchRes = await fetch(`${api}/api/settings`, {
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ petRoommateId: target }),
});
out.patch = { status: patchRes.status, to: target };
await sleep(5000);
out.afterSwitch = JSON.parse(
  await cdp.eval(`(() => { const p = document.querySelector('.pet-window'); const c = document.querySelector('.pet-sprite'); return JSON.stringify({ roommate: p?.dataset.roommateId || null, sprite: p?.dataset.sprite || null, canvas: c ? { w: c.width, h: c.height } : null, bodyClass: document.body.className }); })()`),
);

// 4) restore original character
const restoreRes = await fetch(`${api}/api/settings`, {
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ petRoommateId: original.petRoommateId || 'shenxue', petSize: original.petSize || 'm' }),
});
out.restore = { status: restoreRes.status };
await sleep(3500);
out.afterRestore = JSON.parse(
  await cdp.eval(`(() => { const p = document.querySelector('.pet-window'); return JSON.stringify({ roommate: p?.dataset.roommateId || null, sprite: p?.dataset.sprite || null }); })()`),
);

console.log(JSON.stringify(out, null, 2));
ws.close();
