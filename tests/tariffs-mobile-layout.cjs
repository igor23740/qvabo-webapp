// tariffs-mobile-layout.cjs — реальная геометрическая проверка вёрстки карточек тарифов
// (github-fresh/tariffs.html + tariffs.js) в Chromium Headless через stdio pipe (без сокетов)
// на мобильных (320/360/390/412) и десктопных (680/1280) ширинах экрана.
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');

function findBrowser() {
  const cacheDir = path.join(os.homedir(), '.cache', 'hyperframes');
  if (fs.existsSync(cacheDir)) {
    const stack = [cacheDir];
    while (stack.length) {
      const cur = stack.pop();
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (ent.name === 'chrome-headless-shell.exe' || ent.name === 'chrome-headless-shell') return full;
      }
    }
  }
  const candidates = [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  throw new Error('Chromium/Edge binary not found for layout test');
}

const TG_STUB = `<script>window.Telegram = {
  WebApp: {
    initData: '',
    initDataUnsafe: { user: { id: 371324849, first_name: 'Test' } },
    ready: function(){},
    expand: function(){},
    close: function(){},
    BackButton: { show: function(){}, onClick: function(){} },
    HapticFeedback: { impactOccurred: function(){} }
  }
};</script>`;

function buildTestableHtml() {
  const rawHtml = fs.readFileSync(path.join(ROOT, 'tariffs.html'), 'utf8');
  const rawJs = fs.readFileSync(path.join(ROOT, 'tariffs.js'), 'utf8');
  return rawHtml
    .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, '')
    .replace('<script src="https://telegram.org/js/telegram-web-app.js"></script>', TG_STUB)
    .replace(/<script src="tariffs\.js[^"]*"><\/script>/, () => `<script>${rawJs}</script>`);
}

class PipeCdpClient {
  constructor(proc) {
    this.proc = proc;
    this. pipeIn = proc.stdio[3];
    this.pipeOut = proc.stdio[4];
    this.seq = 0;
    this.pending = new Map();
    this.events = new Map();
    this.buf = Buffer.alloc(0);

    this.pipeOut.on('data', (chunk) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      let idx;
      while ((idx = this.buf.indexOf(0)) !== -1) {
        const raw = this.buf.subarray(0, idx).toString('utf8');
        this.buf = this.buf.subarray(idx + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.id) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message));
            else p.resolve(msg.result);
          }
        } else if (msg.method) {
          const list = this.events.get(`${msg.sessionId || ''}:${msg.method}`);
          if (list) for (const fn of list) fn(msg.params);
        }
      }
    });
  }

  send(method, params = {}, sessionId = undefined) {
    const id = ++this.seq;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.pipeIn.write(JSON.stringify(payload) + '\0');
    });
  }

  close() {
    try { this.pipeIn.end(); } catch (_) {}
  }
}

const CLAUDE_TMP = 'C:\\Users\\igor2\\OneDrive\\Desktop\\CLAUDE_TMP';

(async () => {
  const bin = findBrowser();
  let userData;
  try {
    userData = fs.mkdtempSync(path.join(CLAUDE_TMP, 'qv-tariffs-pipe-'));
  } catch (_) {
    userData = fs.mkdtempSync(path.join(os.tmpdir(), 'qv-tariffs-pipe-'));
  }
  const proc = spawn(bin, [
    '--headless',
    '--no-sandbox',
    '--disable-setuid-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${userData}`,
    '--remote-debugging-pipe',
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });

  const cdp = new PipeCdpClient(proc);
  const html = buildTestableHtml();
  const shotDir = process.env.SHOT_DIR || '';
  if (shotDir) fs.mkdirSync(shotDir, { recursive: true });

  try {
    const { targetInfos } = await cdp.send('Target.getTargets');
    const pageTarget = targetInfos.find((t) => t.type === 'page');
    assert.ok(pageTarget, 'No page target found');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    const frameTree = await cdp.send('Page.getFrameTree', {}, sessionId);
    const frameId = frameTree.frameTree.frame.id;

    const widths = [320, 360, 390, 412, 680, 1280];
    const failures = [];

    for (const width of widths) {
      const isMobile = width < 600;
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 2,
        mobile: isMobile,
      }, sessionId);

      await cdp.send('Page.setDocumentContent', { frameId, html }, sessionId);
      // Даём браузеру завершить синхронный скрипт и раскладку
      await cdp.send('Runtime.evaluate', {
        awaitPromise: true,
        expression: 'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))',
      }, sessionId);

      if (shotDir && (width === 360 || width === 390 || width === 412 || width === 680)) {
        // Скроллим строго по вертикали (scrollX = 0, как на реальном телефоне) к блоку Vidu Q4 карточки «Для видео»
        await cdp.send('Runtime.evaluate', {
          expression: `(() => {
            const row = Array.from(document.querySelectorAll('#videoPlan .vr-row'))
              .find(r => r.textContent.includes('Vidu Q4'));
            if (row) {
              const y = row.getBoundingClientRect().top + window.scrollY - 240;
              window.scrollTo(0, Math.max(0, y));
            }
          })()`,
        }, sessionId);
        await cdp.send('Runtime.evaluate', {
          awaitPromise: true,
          expression: 'new Promise(r => requestAnimationFrame(r))',
        }, sessionId);
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, sessionId);
        fs.writeFileSync(path.join(shotDir, `tariffs-${width}px.png`), Buffer.from(shot.data, 'base64'));
      }

      const evalRes = await cdp.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          window.scrollTo(0, 0);
          const docScrollW = document.documentElement.scrollWidth;
          const innerW = window.innerWidth;
          const plans = Array.from(document.querySelectorAll('.plan'));
          const visiblePlans = plans.filter(p => getComputedStyle(p).display !== 'none' && p.offsetHeight > 0);
          const issues = [];
          let totalRows = 0;

          if (docScrollW > innerW + 1) {
            issues.push({ scope: 'document', msg: 'scrollWidth ' + docScrollW + ' > innerWidth ' + innerW });
          }

          for (const plan of visiblePlans) {
            const planName = (plan.querySelector('.plan-name')?.textContent || '?').trim();
            const planRect = plan.getBoundingClientRect();
            if (planRect.right > innerW + 1 || planRect.left < -1) {
              issues.push({ scope: planName, msg: 'plan overflows viewport: left=' + planRect.left.toFixed(1) + ' right=' + planRect.right.toFixed(1) });
            }
            const rate = plan.querySelector('.vid-rate');
            if (!rate) {
              issues.push({ scope: planName, msg: 'missing .vid-rate' });
              continue;
            }
            const rateStyle = getComputedStyle(rate);
            const rateRect = rate.getBoundingClientRect();
            const padR = parseFloat(rateStyle.paddingRight) + parseFloat(rateStyle.borderRightWidth);
            const padL = parseFloat(rateStyle.paddingLeft) + parseFloat(rateStyle.borderLeftWidth);
            const innerLeft = rateRect.left + padL;
            const innerRight = rateRect.right - padR;

            const rows = Array.from(rate.querySelectorAll('.vr-row'));
            totalRows += rows.length;
            for (const row of rows) {
              const m = row.querySelector('.m');
              const b = row.querySelector('.b');
              if (!m || !b) continue;
              const label = m.textContent.trim();
              const rowRect = row.getBoundingClientRect();
              const mRect = m.getBoundingClientRect();
              const bRect = b.getBoundingClientRect();

              if (rowRect.right > innerRight + 1.5 || bRect.right > innerRight + 1.5 || mRect.right > innerRight + 1.5) {
                issues.push({
                  scope: planName + ' :: ' + label,
                  msg: 'overflows .vid-rate innerRight (' + innerRight.toFixed(1) + '): m.right=' + mRect.right.toFixed(1) + ', b.right=' + bRect.right.toFixed(1)
                });
              }
              if (mRect.left < innerLeft - 1.5 || bRect.left < innerLeft - 1.5) {
                issues.push({
                  scope: planName + ' :: ' + label,
                  msg: 'overflows .vid-rate innerLeft (' + innerLeft.toFixed(1) + ')'
                });
              }
              const verticalOverlap = Math.min(mRect.bottom, bRect.bottom) - Math.max(mRect.top, bRect.top);
              if (verticalOverlap > 4 && mRect.right > bRect.left + 1.5) {
                issues.push({
                  scope: planName + ' :: ' + label,
                  msg: 'columns overlap: m.right=' + mRect.right.toFixed(1) + ' > b.left=' + bRect.left.toFixed(1)
                });
              }
              const minMultiLineB = innerW <= 330 ? 78 : 95;
              if (bRect.height > 26 && bRect.width < minMultiLineB) {
                issues.push({
                  scope: planName + ' :: ' + label,
                  msg: 'price column .b squashed on wrap: width=' + bRect.width.toFixed(1) + 'px, height=' + bRect.height.toFixed(1) + 'px'
                });
              }
              if (mRect.height > 26 && mRect.width < 80) {
                issues.push({
                  scope: planName + ' :: ' + label,
                  msg: 'title column .m squashed on wrap: width=' + mRect.width.toFixed(1) + 'px'
                });
              }
              if (innerW >= 680 && mRect.height > 26) {
                issues.push({
                  scope: planName + ' :: ' + label,
                  msg: 'desktop .m wrapped unexpectedly: height=' + mRect.height.toFixed(1) + 'px'
                });
              }
            }
          }
          return { visiblePlanCount: visiblePlans.length, totalRows, issues };
        })()`,
      }, sessionId);

      const report = evalRes.result.value;
      assert.equal(report.visiblePlanCount, 7, `Expected 7 visible tariff cards at ${width}px, got ${report.visiblePlanCount}`);
      assert.ok(report.totalRows >= 280, `Expected >= 280 rate rows across 7 cards at ${width}px, got ${report.totalRows}`);

      if (report.issues.length > 0) {
        failures.push({ width, count: report.issues.length, sample: report.issues.slice(0, 8) });
      }
    }

    if (failures.length > 0) {
      console.error('TARIFFS LAYOUT FAILURES:');
      for (const f of failures) {
        console.error(`  [${f.width}px] ${f.count} issue(s):`);
        for (const s of f.sample) console.error(`    - ${s.scope}: ${s.msg}`);
      }
      process.exitCode = 1;
    } else {
      console.log('PASS: All 7 tariff cards and all rate rows fit cleanly across 320/360/390/412/680/1280px');
    }
  } finally {
    cdp.close();
    const exited = proc.exitCode !== null
      ? Promise.resolve()
      : new Promise((resolve) => {
          proc.once('exit', resolve);
          try { proc.kill(); } catch (_) { resolve(); }
          setTimeout(resolve, 1500);
        });
    await exited;
    try { fs.rmSync(userData, { recursive: true, force: true }); } catch (_) {}
  }
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
