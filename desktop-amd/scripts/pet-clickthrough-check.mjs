// Focused click-through test: find an opaque sprite pixel, hover it, hold, then leave.
const CDP = 'http://127.0.0.1:9333';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitPetTarget(timeoutMs = 20000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const list = await (await fetch(`${CDP}/json/list`)).json();
      const pet = list.find((t) => t.type === 'page' && t.url.includes('#/pet'));
      if (pet) return pet;
    } catch {
      /* not ready */
    }
    await sleep(300);
  }
  throw new Error('pet target not ready');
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

const pet = await waitPetTarget();
const ws = new WebSocket(pet.webSocketDebuggerUrl);
await new Promise((resolve, reject) => {
  ws.onopen = resolve;
  ws.onerror = reject;
});
const cdp = new Cdp(ws);
await cdp.send('Runtime.enable');
await sleep(700);

const scan = await cdp.eval(`(() => {
  const c = document.querySelector('.pet-sprite');
  if (!c || !c.width || !c.height) return JSON.stringify({ ok: false, reason: 'no-canvas' });
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const data = ctx.getImageData(0, 0, c.width, c.height).data;
  const rect = c.getBoundingClientRect();
  let best = null;
  for (let y = Math.floor(c.height * 0.25); y < c.height; y += 2) {
    for (let x = Math.floor(c.width * 0.2); x < c.width * 0.8; x += 2) {
      const a = data[(y * c.width + x) * 4 + 3];
      if (a > 160) { best = { x, y, alpha: a }; break; }
    }
    if (best) break;
  }
  if (!best) return JSON.stringify({ ok: false, reason: 'no-opaque-pixel' });
  const clientX = rect.left + (best.x / c.width) * rect.width;
  const clientY = rect.top + (best.y / c.height) * rect.height;
  window.dispatchEvent(new MouseEvent('mousemove', { clientX, clientY, bubbles: true }));
  return JSON.stringify({ ok: true, clientX: Math.round(clientX), clientY: Math.round(clientY), alpha: best.alpha, canvas: { w: c.width, h: c.height } });
})()`);
console.log('SCAN ' + scan);
await sleep(6000); // PowerShell checks WS_EX_TRANSPARENT during this window

const leave = await cdp.eval(`(() => { window.dispatchEvent(new MouseEvent('mousemove', { clientX: 1, clientY: 1, bubbles: true })); return 'left'; })()`);
console.log('LEAVE ' + leave);
await sleep(2500);
console.log('HOVER_TEST_DONE');
ws.close();
