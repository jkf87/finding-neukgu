const express = require('express');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 8090;
const ROOT = __dirname;
const UTIC_HOST_RE = /(^|\.)utic\.go\.kr$/i;
const LOGS_DIR = path.join(ROOT, 'detection_logs');

// ── JSON body parser ──
app.use(express.json({ limit: '10mb' }));

// ── Ensure logs dir ──
if (!fs.existsSync(LOGS_DIR)) fs.mkdirSync(LOGS_DIR, { recursive: true });

// ─────────────────────────────────────────────────────
// Detection state
// ─────────────────────────────────────────────────────
const detectionState = {
  /** @type {Record<string, {cctv_id:string, cctv_name:string, status:'detecting'|'stopped'|'error', lastResult?:object, startedAt:string, tracker?:object}>} */
  cameras: {},
  worker: null,
  workerReady: false,
  requestId: 0,
  pendingRequests: new Map(), // requestId → {resolve, timer}
  captureIntervals: new Map() // cctv_id → intervalId
};

function bboxIou(a, b) {
  if (!a || !b) return 0;
  const x1 = Math.max(a.x1, b.x1);
  const y1 = Math.max(a.y1, b.y1);
  const x2 = Math.min(a.x2, b.x2);
  const y2 = Math.min(a.y2, b.y2);
  const interW = Math.max(0, x2 - x1);
  const interH = Math.max(0, y2 - y1);
  const inter = interW * interH;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.x2 - a.x1) * Math.max(0, a.y2 - a.y1);
  const areaB = Math.max(0, b.x2 - b.x1) * Math.max(0, b.y2 - b.y1);
  const union = areaA + areaB - inter;
  return union > 0 ? inter / union : 0;
}

function ensureTracker(camera) {
  if (!camera.tracker) {
    camera.tracker = { nextId: 1, tracks: [] };
  }
  return camera.tracker;
}

function trackEntities(camera, detections, ts) {
  const tracker = ensureTracker(camera);
  const prevTracks = tracker.tracks || [];
  const assigned = new Set();
  const activeTracks = [];
  const events = [];

  for (const det of detections) {
    let bestTrack = null;
    let bestScore = 0;
    for (const track of prevTracks) {
      if (assigned.has(track.entity_id)) continue;
      if (track.entity_class !== det.class) continue;
      const score = bboxIou(track.bbox, det.bbox);
      if (score > bestScore) {
        bestScore = score;
        bestTrack = track;
      }
    }

    if (bestTrack && bestScore >= 0.35) {
      assigned.add(bestTrack.entity_id);
      det.entity_id = bestTrack.entity_id;
      det.first_seen_at = bestTrack.first_seen_at;
      det.last_seen_at = ts;
      det.event_type = 'update';
      det.duration_ms = Math.max(0, new Date(ts) - new Date(bestTrack.first_seen_at));
      events.push(det);
      activeTracks.push({
        entity_id: det.entity_id,
        entity_class: det.class,
        entity_group: det.entity_group || 'unknown',
        bbox: det.bbox,
        first_seen_at: det.first_seen_at,
        last_seen_at: ts
      });
    } else {
      const entityId = `${det.class}-${tracker.nextId++}`;
      det.entity_id = entityId;
      det.first_seen_at = ts;
      det.last_seen_at = ts;
      det.event_type = 'appear';
      det.duration_ms = 0;
      events.push(det);
      activeTracks.push({
        entity_id: entityId,
        entity_class: det.class,
        entity_group: det.entity_group || 'unknown',
        bbox: det.bbox,
        first_seen_at: ts,
        last_seen_at: ts
      });
    }
  }

  for (const track of prevTracks) {
    if (assigned.has(track.entity_id)) continue;
    events.push({
      entity_id: track.entity_id,
      class: track.entity_class,
      entity_group: track.entity_group || 'unknown',
      confidence: 0,
      bbox: track.bbox,
      first_seen_at: track.first_seen_at,
      last_seen_at: ts,
      duration_ms: Math.max(0, new Date(ts) - new Date(track.first_seen_at)),
      event_type: 'disappear'
    });
  }

  tracker.tracks = activeTracks;
  return events;
}

// ─────────────────────────────────────────────────────
// YOLO worker lifecycle
// ─────────────────────────────────────────────────────
function startWorker() {
  if (detectionState.worker && !detectionState.worker.killed) return;

  const py = process.platform === 'win32' ? 'python' : 'python3';
  const worker = spawn(py, [path.join(ROOT, 'yolo_worker.py')], {
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let readyReceived = false;

  worker.stdout.on('data', (buf) => {
    for (const line of buf.toString().split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const msg = JSON.parse(trimmed);
        if (msg.status === 'ready' && !readyReceived) {
          readyReceived = true;
          detectionState.workerReady = true;
          console.log('[YOLO] Worker ready');
          return;
        }
        // Resolve pending request
        const rid = msg.request_id;
        if (rid && detectionState.pendingRequests.has(rid)) {
          const { resolve, timer } = detectionState.pendingRequests.get(rid);
          clearTimeout(timer);
          detectionState.pendingRequests.delete(rid);
          resolve(msg);
        }
      } catch (e) {
        console.warn('[YOLO] Parse error:', trimmed);
      }
    }
  });

  worker.stderr.on('data', (buf) => {
    console.error('[YOLO stderr]', buf.toString().slice(0, 500));
  });

  worker.on('close', (code) => {
    console.log(`[YOLO] Worker exited with code ${code}`);
    detectionState.workerReady = false;
    detectionState.worker = null;
    // Reject all pending
    for (const [rid, { resolve, timer }] of detectionState.pendingRequests) {
      clearTimeout(timer);
      resolve({ error: 'Worker crashed', request_id: rid });
    }
    detectionState.pendingRequests.clear();
  });

  detectionState.worker = worker;
}

function sendDetect(imageBase64, cctvId, cctvName) {
  return new Promise((resolve) => {
    if (!detectionState.workerReady || !detectionState.worker) {
      resolve({ error: 'YOLO worker not ready' });
      return;
    }
    const rid = String(++detectionState.requestId);
    const timer = setTimeout(() => {
      detectionState.pendingRequests.delete(rid);
      resolve({ error: 'Timeout', request_id: rid });
    }, 30000);

    detectionState.pendingRequests.set(rid, { resolve, timer });

    const payload = JSON.stringify({
      cmd: 'detect',
      image_base64: imageBase64,
      cctv_id: cctvId,
      cctv_name: cctvName,
      request_id: rid
    }) + '\n';

    detectionState.worker.stdin.write(payload);
  });
}

// ─────────────────────────────────────────────────────
// Capture: Playwright screenshot of proxy page
// ─────────────────────────────────────────────────────
let playwrightChromium = null;
let captureBrowserPromise = null;
let captureQueue = Promise.resolve();

function resetCaptureBrowser() {
  const current = captureBrowserPromise;
  captureBrowserPromise = null;
  if (current) {
    Promise.resolve(current)
      .then(browser => browser?.close?.())
      .catch(() => {});
  }
}

function isBrowserClosedError(error) {
  const msg = String(error?.message || error || '');
  return msg.includes('Target page, context or browser has been closed') ||
    msg.includes('browser.newContext') ||
    msg.includes('Browser has been closed') ||
    msg.includes('Connection closed');
}

async function getCaptureBrowser() {
  if (!playwrightChromium) {
    try {
      const pw = require('playwright');
      playwrightChromium = pw.chromium;
    } catch {
      return null;
    }
  }

  if (!captureBrowserPromise) {
    captureBrowserPromise = playwrightChromium.launch({
      headless: true,
      args: ['--disable-dev-shm-usage', '--no-sandbox']
    }).then((browser) => {
      browser.on('disconnected', () => {
        captureBrowserPromise = null;
      });
      return browser;
    }).catch((err) => {
      captureBrowserPromise = null;
      throw err;
    });
  }

  return captureBrowserPromise;
}

async function captureFrameOnce(cctvStreamUrl) {
  const browser = await getCaptureBrowser();
  if (!browser) return null;

  const context = await browser.newContext({
    viewport: { width: 640, height: 360 },
    ignoreHTTPSErrors: true
  });
  const page = await context.newPage();

  try {
    const proxyUrl = `http://localhost:${PORT}/proxy?url=${encodeURIComponent(cctvStreamUrl)}`;
    await page.goto(proxyUrl, { waitUntil: 'commit', timeout: 12000 });
    await page.waitForLoadState('domcontentloaded', { timeout: 3000 }).catch(() => {});
    await page.waitForTimeout(2500);
    const buf = await page.screenshot({ type: 'jpeg', quality: 80 });
    return buf.toString('base64');
  } finally {
    await context.close().catch(() => {});
  }
}

async function captureFrame(cctvStreamUrl) {
  const run = async () => {
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await captureFrameOnce(cctvStreamUrl);
      } catch (e) {
        lastError = e;
        console.warn(`[Capture] Attempt ${attempt} failed:`, e.message);
        if (isBrowserClosedError(e)) {
          resetCaptureBrowser();
        }
        if (attempt < 3) await new Promise(r => setTimeout(r, 800 * attempt));
      }
    }
    console.warn('[Capture] Failed:', lastError?.message || 'unknown error');
    return null;
  };

  const next = captureQueue.then(run, run);
  captureQueue = next.catch(() => null);
  return next;
}

// ─────────────────────────────────────────────────────
// JSONL log helpers
// ─────────────────────────────────────────────────────
function appendLog(entry) {
  const date = new Date().toISOString().slice(0, 10);
  const logFile = path.join(LOGS_DIR, `${date}.jsonl`);
  fs.appendFileSync(logFile, JSON.stringify(entry, null, 0) + '\n');
}

function readLogs({ cctv_id, limit = 50 }) {
  const files = fs.readdirSync(LOGS_DIR).filter(f => f.endsWith('.jsonl')).sort().reverse();
  const results = [];
  for (const f of files) {
    if (results.length >= limit) break;
    const lines = fs.readFileSync(path.join(LOGS_DIR, f), 'utf-8').trim().split('\n').reverse();
    for (const line of lines) {
      if (results.length >= limit) break;
      try {
        const entry = JSON.parse(line);
        if (cctv_id && entry.cctv_id !== cctv_id) continue;
        results.push(entry);
      } catch { /* skip */ }
    }
  }
  return results;
}

// ─────────────────────────────────────────────────────
// Detection loop per camera
// ─────────────────────────────────────────────────────
async function runDetectionLoop(cctvId, cctvName, streamUrl) {
  const intervalSec = 3;
  const iid = setInterval(async () => {
    if (!detectionState.cameras[cctvId] || detectionState.cameras[cctvId].status !== 'detecting') {
      clearInterval(iid);
      detectionState.captureIntervals.delete(cctvId);
      return;
    }

    try {
      const b64 = await captureFrame(streamUrl);
      if (!b64) {
        detectionState.cameras[cctvId].lastResult = { error: 'Capture failed (Playwright unavailable or stream unreachable)' };
        return;
      }

      const result = await sendDetect(b64, cctvId, cctvName);
      if (result.error) {
        detectionState.cameras[cctvId].lastResult = result;
        return;
      }

      const prevCount = (detectionState.cameras[cctvId].lastResult?._totalCount) || 0;
      const detections = result.detections || [];
      const currCount = detections.length;
      let batchEventType = 'update';
      if (currCount > 0 && prevCount === 0) batchEventType = 'appear';
      else if (currCount === 0 && prevCount > 0) batchEventType = 'disappear';

      const ts = new Date().toISOString();
      const trackedEvents = trackEntities(detectionState.cameras[cctvId], detections, ts);

      for (const det of trackedEvents) {
        appendLog({
          timestamp: ts,
          cctv_id: cctvId,
          cctv_name: cctvName,
          entity_id: det.entity_id || null,
          entity_group: det.entity_group || 'unknown',
          entity_class: det.class || null,
          confidence: det.confidence || 0,
          bbox: det.bbox || null,
          source_frame: null,
          event_type: det.event_type || batchEventType,
          first_seen_at: det.first_seen_at || ts,
          last_seen_at: det.last_seen_at || ts,
          duration_ms: det.duration_ms || 0
        });
      }
      if (trackedEvents.length === 0) {
        appendLog({
          timestamp: ts,
          cctv_id: cctvId,
          cctv_name: cctvName,
          entity_id: null,
          entity_group: null,
          entity_class: null,
          confidence: 0,
          bbox: null,
          source_frame: null,
          event_type: batchEventType,
          first_seen_at: ts,
          last_seen_at: ts,
          duration_ms: 0
        });
      }

      const visibleDetections = trackedEvents.filter(det => det.event_type !== 'disappear');
      const logEntry = {
        ts,
        cctv_id: cctvId,
        cctv_name: cctvName,
        event_type: batchEventType,
        detections: visibleDetections,
        count: visibleDetections.length,
        tracks: trackedEvents
      };
      logEntry._totalCount = visibleDetections.length;

      detectionState.cameras[cctvId].lastResult = logEntry;

    } catch (e) {
      console.error(`[Detect] Loop error for ${cctvId}:`, e.message);
      detectionState.cameras[cctvId].lastResult = { error: e.message };
    }
  }, intervalSec * 1000);

  detectionState.captureIntervals.set(cctvId, iid);

  // Immediately run first capture
  try {
    const b64 = await captureFrame(streamUrl);
    if (b64) {
      const result = await sendDetect(b64, cctvId, cctvName);
      const detections = result.detections || [];
      const ts = new Date().toISOString();
      const trackedEvents = trackEntities(detectionState.cameras[cctvId], detections, ts);

      for (const det of trackedEvents) {
        appendLog({
          timestamp: ts,
          cctv_id: cctvId,
          cctv_name: cctvName,
          entity_id: det.entity_id || null,
          entity_group: det.entity_group || 'unknown',
          entity_class: det.class || null,
          confidence: det.confidence || 0,
          bbox: det.bbox || null,
          source_frame: null,
          event_type: det.event_type || 'appear',
          first_seen_at: det.first_seen_at || ts,
          last_seen_at: det.last_seen_at || ts,
          duration_ms: det.duration_ms || 0
        });
      }
      if (trackedEvents.length === 0) {
        appendLog({
          timestamp: ts,
          cctv_id: cctvId,
          cctv_name: cctvName,
          entity_id: null,
          entity_group: null,
          entity_class: null,
          confidence: 0,
          bbox: null,
          source_frame: null,
          event_type: 'update',
          first_seen_at: ts,
          last_seen_at: ts,
          duration_ms: 0
        });
      }

      const visibleDetections = trackedEvents.filter(det => det.event_type !== 'disappear');
      const logEntry = {
        ts,
        cctv_id: cctvId,
        cctv_name: cctvName,
        event_type: visibleDetections.length ? 'appear' : 'update',
        detections: visibleDetections,
        count: visibleDetections.length,
        tracks: trackedEvents
      };
      logEntry._totalCount = visibleDetections.length;

      if (!result.error) {
        detectionState.cameras[cctvId].lastResult = logEntry;
      } else {
        detectionState.cameras[cctvId].lastResult = result;
      }
    } else {
      detectionState.cameras[cctvId].lastResult = { error: 'First capture failed — Playwright not installed or stream unreachable' };
    }
  } catch (e) {
    detectionState.cameras[cctvId].lastResult = { error: e.message };
  }
}

// ─────────────────────────────────────────────────────
// Detection API routes
// ─────────────────────────────────────────────────────
app.post('/detect/start', async (req, res) => {
  const { cctv_id, cctv_name, stream_url } = req.body;
  if (!cctv_id || !stream_url) {
    return res.status(400).json({ error: 'cctv_id and stream_url required' });
  }

  // SSRF defense: validate stream_url is an allowed UTIC target
  if (!isAllowedTarget(stream_url)) {
    return res.status(400).json({ error: 'stream_url must be a valid utic.go.kr URL' });
  }

  // Already detecting?
  if (detectionState.cameras[cctv_id]?.status === 'detecting') {
    return res.json({ status: 'already_detecting', cctv_id });
  }

  // Ensure worker running, wait a bit longer for initial model load/download
  if (!detectionState.workerReady) {
    startWorker();
    for (let i = 0; i < 20; i++) {
      if (detectionState.workerReady) break;
      await new Promise(r => setTimeout(r, 500));
    }
    if (!detectionState.workerReady) {
      return res.json({ status: 'worker_starting', message: 'YOLO 워커 시작 중입니다. 첫 실행은 모델 로드 때문에 10초 정도 걸릴 수 있어요. 잠시 후 다시 시도해 주세요.' });
    }
  }

  detectionState.cameras[cctv_id] = {
    cctv_id,
    cctv_name: cctv_name || cctv_id,
    status: 'detecting',
    startedAt: new Date().toISOString(),
    lastResult: null,
    tracker: { nextId: 1, tracks: [] }
  };

  // Fire-and-forget detection loop
  runDetectionLoop(cctv_id, cctv_name || cctv_id, stream_url);

  res.json({ status: 'detecting', cctv_id, message: `${cctv_name || cctv_id} 감지 시작 (3초 간격)` });
});

app.post('/detect/stop', (req, res) => {
  const { cctv_id } = req.body;
  if (!cctv_id) return res.status(400).json({ error: 'cctv_id required' });

  const cam = detectionState.cameras[cctv_id];
  if (!cam || cam.status !== 'detecting') {
    return res.json({ status: 'not_detecting', cctv_id });
  }

  cam.status = 'stopped';
  const iid = detectionState.captureIntervals.get(cctv_id);
  if (iid) { clearInterval(iid); detectionState.captureIntervals.delete(cctv_id); }

  res.json({ status: 'stopped', cctv_id });
});

app.get('/detect/status', (req, res) => {
  const cameras = Object.values(detectionState.cameras).map(c => ({
    cctv_id: c.cctv_id,
    cctv_name: c.cctv_name,
    status: c.status,
    startedAt: c.startedAt,
    lastResult: c.lastResult
  }));
  res.json({
    workerReady: detectionState.workerReady,
    activeCount: cameras.filter(c => c.status === 'detecting').length,
    cameras
  });
});

app.get('/detect/logs', (req, res) => {
  const { cctv_id, limit } = req.query;
  const logs = readLogs({ cctv_id: cctv_id || '', limit: parseInt(limit) || 50 });
  res.json({ count: logs.length, logs });
});

// ─────────────────────────────────────────────────────
// Original proxy logic (unchanged)
// ─────────────────────────────────────────────────────
function isAllowedTarget(input) {
  try {
    const u = new URL(input);
    return (u.protocol === 'http:' || u.protocol === 'https:') && UTIC_HOST_RE.test(u.hostname);
  } catch {
    return false;
  }
}

function absolutize(url, base) {
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

function proxyWrapped(url) {
  return `/proxy?url=${encodeURIComponent(url)}`;
}

function rewriteHtml(html, baseUrl) {
  let out = html;
  out = out.replace(/<head([^>]*)>/i, `<head$1><base href="${baseUrl}">`);
  out = out.replace(/(src|href|action)=(["'])(.*?)\2/gi, (m, attr, q, val) => {
    if (!val || val.startsWith('javascript:') || val.startsWith('#') || val.startsWith('data:') || val.startsWith('mailto:') || val.startsWith('tel:')) return m;
    const abs = absolutize(val, baseUrl);
    if (!isAllowedTarget(abs)) return `${attr}=${q}${abs}${q}`;
    return `${attr}=${q}${proxyWrapped(abs)}${q}`;
  });
  out = out.replace(/url\((['"]?)(.*?)\1\)/gi, (m, q, val) => {
    if (!val || val.startsWith('data:')) return m;
    const abs = absolutize(val, baseUrl);
    if (!isAllowedTarget(abs)) return `url(${abs})`;
    return `url(${proxyWrapped(abs)})`;
  });
  out = out.replace(/window\.open\((['"])(.*?)\1/gi, (m, q, val) => {
    const abs = absolutize(val, baseUrl);
    if (!isAllowedTarget(abs)) return m;
    return `window.open(${q}${proxyWrapped(abs)}${q}`;
  });
  out = out.replace(/document\.referrer/g, `"${baseUrl}"`);
  out = out.replace(/window\.opener\s*!=\s*null/g, 'false');
  out = out.replace(/window\.location\.protocol\s*===\s*["\']https:["\']/g, 'false');
  out = out.replace(/<meta[^>]+http-equiv=["\']X-Frame-Options["\'][^>]*>/gi, '');
  return out;
}

app.get('/proxy', async (req, res) => {
  const target = req.query.url;
  if (!target || !isAllowedTarget(target)) {
    return res.status(400).send('Invalid proxy target');
  }

  try {
    const upstream = await fetch(target, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (local-cctv-proxy)',
        'Referer': 'https://www.utic.go.kr/map/map.do?menu=cctv'
      },
      redirect: 'follow'
    });

    const finalUrl = upstream.url || target;
    const contentType = upstream.headers.get('content-type') || 'application/octet-stream';
    res.removeHeader('X-Frame-Options');
    res.removeHeader('Content-Security-Policy');
    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');

    if (contentType.includes('text/html')) {
      const html = await upstream.text();
      const rewritten = rewriteHtml(html, finalUrl);
      return res.send(rewritten);
    }

    const arr = await upstream.arrayBuffer();
    return res.send(Buffer.from(arr));
  } catch (error) {
    return res.status(502).send(`<html><body style="font-family:sans-serif;padding:16px"><h3>프록시 실패</h3><p>${String(error.message || error)}</p><p>대상: ${target}</p></body></html>`);
  }
});

app.use(express.static(ROOT));
app.get('/', (_req, res) => res.sendFile(path.join(ROOT, 'index.html')));

app.listen(PORT, () => {
  console.log(`Daejeon CCTV viewer running on http://localhost:${PORT}`);
  try {
    startWorker();
  } catch (e) {
    console.warn('[YOLO] preload failed:', e.message);
  }
});
