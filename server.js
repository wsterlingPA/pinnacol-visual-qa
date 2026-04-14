const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

// Load .env manually (no extra dependency needed)
const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  fs.readFileSync(envPath, 'utf8').split('\n').forEach(line => {
    const [key, ...rest] = line.split('=');
    if (key && rest.length) process.env[key.trim()] = rest.join('=').trim();
  });
}

const app = express();
const PORT = 3001;
const BASE_DIR = __dirname;
const REPORT_CONFIG = path.join(BASE_DIR, 'backstop_data', 'html_report', 'config.js');
const REFERENCE_DIR = path.join(BASE_DIR, 'backstop_data', 'bitmaps_reference');
const TEST_BASE_DIR = path.join(BASE_DIR, 'backstop_data', 'bitmaps_test');

app.use(express.json());
app.use(express.static(path.join(BASE_DIR, 'public')));

// Serve screenshot images
app.use('/images/reference', express.static(REFERENCE_DIR));
app.use('/images/test', express.static(TEST_BASE_DIR));

// ── Helpers ──────────────────────────────────────────────────────────────────

function getLatestTestDir() {
  if (!fs.existsSync(TEST_BASE_DIR)) return null;
  const dirs = fs.readdirSync(TEST_BASE_DIR)
    .filter(d => {
      try { return fs.statSync(path.join(TEST_BASE_DIR, d)).isDirectory(); }
      catch { return false; }
    })
    .sort()
    .reverse();
  return dirs[0] || null;
}

function parseReportConfig() {
  if (!fs.existsSync(REPORT_CONFIG)) return null;
  const content = fs.readFileSync(REPORT_CONFIG, 'utf8');
  const jsonStr = content
    .replace(/^\s*report\s*\(/, '')
    .replace(/\)\s*;?\s*$/, '');
  return JSON.parse(jsonStr);
}

function makeImageUrl(winPath) {
  if (!winPath) return null;
  const p = winPath.replace(/\\/g, '/');
  const refMatch = p.match(/bitmaps_reference\/(.+)/);
  if (refMatch) return `/images/reference/${refMatch[1]}`;
  const testMatch = p.match(/bitmaps_test\/(.+)/);
  if (testMatch) return `/images/test/${testMatch[1]}`;
  return null;
}

// ── Slack helpers ─────────────────────────────────────────────────────────────

function slackApiPost(method, payload, token, useFormEncoding = false) {
  return new Promise((resolve, reject) => {
    const body = useFormEncoding
      ? new URLSearchParams(payload).toString()
      : JSON.stringify(payload);
    const contentType = useFormEncoding
      ? 'application/x-www-form-urlencoded; charset=utf-8'
      : 'application/json; charset=utf-8';
    const req = https.request({
      hostname: 'slack.com',
      path: `/api/${method}`,
      method: 'POST',
      headers: {
        'Content-Type': contentType,
        'Authorization': `Bearer ${token}`,
        'Content-Length': Buffer.byteLength(body),
      },
    }, res => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); }
        catch (e) { reject(new Error(`Invalid JSON: ${data}`)); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

function slackUploadFile(uploadUrl, fileBuffer) {
  return new Promise((resolve, reject) => {
    const url = new URL(uploadUrl);
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: url.hostname,
      path: url.pathname + url.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': fileBuffer.length,
      },
    }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(fileBuffer);
    req.end();
  });
}

async function uploadDiffImages(tests, threadTs) {
  const token = process.env.SLACK_BOT_TOKEN;
  const channelId = process.env.SLACK_CHANNEL_ID;
  if (!token || !channelId) return;

  const failures = tests.filter(t => t.status === 'fail' && t.pair && t.pair.diffImage);
  if (failures.length === 0) return;

  console.log(`[slack] Uploading ${failures.length} diff image(s)...`);

  const reportDir = path.dirname(REPORT_CONFIG);

  for (const test of failures) {
    try {
      const diffPath = path.resolve(reportDir, test.pair.diffImage);
      if (!fs.existsSync(diffPath)) {
        console.warn(`[slack] Diff image not found: ${diffPath}`);
        continue;
      }

      const fileBuffer = fs.readFileSync(diffPath);
      const filename   = path.basename(diffPath);
      const title      = `${test.pair.label} — ${test.pair.viewportLabel}`;
      const pct        = test.pair.diff ? test.pair.diff.misMatchPercentage : '?';

      // 1. Get upload URL (form-encoded)
      const urlRes = await slackApiPost('files.getUploadURLExternal', {
        filename,
        length: fileBuffer.length,
      }, token, true);

      if (!urlRes.ok) {
        console.error(`[slack] getUploadURLExternal failed: ${urlRes.error}`);
        continue;
      }

      // 2. Upload binary content
      await slackUploadFile(urlRes.upload_url, fileBuffer);

      // 3. Complete upload → post as thread reply if we have a ts
      const completePayload = {
        files: JSON.stringify([{ id: urlRes.file_id, title }]),
        channel_id: channelId,
        initial_comment: `:frame_with_picture: *${title}* — ${pct}% mismatch`,
      };
      if (threadTs) completePayload.thread_ts = threadTs;

      const completeRes = await slackApiPost('files.completeUploadExternal', completePayload, token, true);

      if (!completeRes.ok) {
        console.error(`[slack] completeUploadExternal failed: ${completeRes.error}`);
      } else {
        console.log(`[slack] Uploaded diff: ${title}`);
      }
    } catch (e) {
      console.error(`[slack] Error uploading diff for ${test.pair?.label}: ${e.message}`);
    }
  }
}

// ── Slack notification ────────────────────────────────────────────────────────

function postToSlack(payload) {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl) {
    console.log('[slack] No SLACK_WEBHOOK_URL set — skipping notification');
    return;
  }

  const body = JSON.stringify(payload);
  const url = new URL(webhookUrl);
  const lib = url.protocol === 'https:' ? https : http;

  const req = lib.request({
    hostname: url.hostname,
    path: url.pathname,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, res => {
    console.log(`[slack] Response: ${res.statusCode}`);
  });

  req.on('error', err => console.error('[slack] Error:', err.message));
  req.write(body);
  req.end();
}

function buildSlackPayload(tests, runTimestamp) {
  const total = tests.length;
  const passed = tests.filter(t => t.status === 'pass').length;
  const failed = tests.filter(t => t.status === 'fail').length;
  const allPassed = failed === 0;

  // Format timestamp: 20260413-153427 → Apr 13, 2026 at 3:34 PM
  let dateStr = runTimestamp || 'Unknown';
  if (runTimestamp && runTimestamp.length >= 13) {
    const y  = runTimestamp.slice(0, 4);
    const mo = runTimestamp.slice(4, 6);
    const d  = runTimestamp.slice(6, 8);
    const h  = runTimestamp.slice(9, 11);
    const mi = runTimestamp.slice(11, 13);
    const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
    const hour = parseInt(h, 10);
    const ampm = hour >= 12 ? 'PM' : 'AM';
    const h12  = hour % 12 || 12;
    dateStr = `${months[parseInt(mo,10)-1]} ${parseInt(d,10)}, ${y} at ${h12}:${mi} ${ampm}`;
  }

  const statusEmoji = allPassed ? ':white_check_mark:' : ':x:';
  const statusText  = allPassed ? 'All tests passed' : `${failed} test${failed > 1 ? 's' : ''} failed`;

  // Group failures by scenario label
  const failures = tests.filter(t => t.status === 'fail');
  const grouped = {};
  failures.forEach(t => {
    const lbl = t.pair.label;
    if (!grouped[lbl]) grouped[lbl] = [];
    grouped[lbl].push(t);
  });

  const blocks = [
    {
      type: 'header',
      text: { type: 'plain_text', text: `${statusEmoji}  Pinnacol Visual QA — ${dateStr}`, emoji: true },
    },
    {
      type: 'section',
      fields: [
        { type: 'mrkdwn', text: `*Total Tests*\n${total}` },
        { type: 'mrkdwn', text: `*Passed*\n:large_green_circle: ${passed}` },
        { type: 'mrkdwn', text: `*Failed*\n${failed > 0 ? `:red_circle: ${failed}` : `:large_green_circle: ${failed}`}` },
        { type: 'mrkdwn', text: `*Result*\n${statusText}` },
      ],
    },
    { type: 'divider' },
  ];

  if (failures.length > 0) {
    // One row per scenario that has failures
    const failLines = Object.entries(grouped).map(([label, tests]) => {
      const vpParts = tests.map(t => {
        const pct = t.pair.diff ? t.pair.diff.misMatchPercentage : '?';
        return `${t.pair.viewportLabel} *(${pct}%)*`;
      }).join('  ·  ');
      return `• *${label}* — ${vpParts}`;
    }).join('\n');

    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `*Failures*\n${failLines}` },
    });
  } else {
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: ':tada: No visual regressions detected.' },
    });
  }

  blocks.push({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: '<http://localhost:3001|:desktop_computer: Open Dashboard>  ·  Pinnacol Visual QA  ·  BackstopJS' }],
  });

  return { blocks };
}

async function notifySlackAfterTest() {
  try {
    const data = parseReportConfig();
    if (!data) return;
    const latestDir = getLatestTestDir();
    const payload = buildSlackPayload(data.tests, latestDir);

    const token     = process.env.SLACK_BOT_TOKEN;
    const channelId = process.env.SLACK_CHANNEL_ID;

    let threadTs = null;
    if (token && channelId) {
      // Use bot token so we get the message ts back for threading
      const res = await slackApiPost('chat.postMessage', { channel: channelId, ...payload }, token);
      if (res.ok) {
        threadTs = res.ts;
      } else {
        console.error('[slack] chat.postMessage failed:', res.error);
      }
    } else {
      postToSlack(payload); // fallback to webhook (no threading)
    }

    await uploadDiffImages(data.tests, threadTs);
  } catch (e) {
    console.error('[slack] Failed to build/send notification:', e.message);
  }
}

// ── Routes ────────────────────────────────────────────────────────────────────

// GET /api/results  → parsed test results with image URLs
app.get('/api/results', (req, res) => {
  try {
    const data = parseReportConfig();
    if (!data) return res.json({ tests: [], lastRun: null });

    const latestDir = getLatestTestDir();
    const tests = data.tests.map(t => ({
      ...t,
      pair: {
        ...t.pair,
        referenceUrl: makeImageUrl(t.pair.reference),
        testUrl: makeImageUrl(t.pair.test),
        diffUrl: makeImageUrl(t.pair.diffImage),
      },
    }));

    res.json({ tests, lastRun: latestDir });
  } catch (e) {
    console.error('Error reading results:', e.message);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/run/:command  → SSE stream of backstop output
app.get('/api/run/:command', (req, res) => {
  const { command } = req.params;
  if (!['test', 'reference', 'approve'].includes(command)) {
    return res.status(400).end();
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const send = (type, text) => {
    try { res.write(`data: ${JSON.stringify({ type, text })}\n\n`); } catch {}
  };

  console.log(`[run] backstop ${command}`);

  const proc = spawn('npx', ['backstop', command], {
    cwd: BASE_DIR,
    shell: true,
  });

  proc.stdout.on('data', d => send('stdout', d.toString()));
  proc.stderr.on('data', d => send('stderr', d.toString()));
  proc.on('close', code => {
    send('done', String(code ?? 1));
    res.end();
    // Post to Slack after every test run
    if (command === 'test') {
      setTimeout(notifySlackAfterTest, 1000);
    }
  });
  proc.on('error', err => {
    send('error', err.message);
    res.end();
  });

  // Kill child when client disconnects
  req.on('close', () => { try { proc.kill(); } catch {} });
});

// POST /api/approve-single  → copy one test PNG over its reference
app.post('/api/approve-single', (req, res) => {
  const { fileName } = req.body;

  if (
    !fileName ||
    typeof fileName !== 'string' ||
    fileName.includes('..') ||
    fileName.includes('/') ||
    fileName.includes('\\')
  ) {
    return res.status(400).json({ error: 'Invalid file name' });
  }

  const latestDir = getLatestTestDir();
  if (!latestDir) return res.status(404).json({ error: 'No test runs found' });

  const src = path.join(TEST_BASE_DIR, latestDir, fileName);
  const dst = path.join(REFERENCE_DIR, fileName);

  if (!fs.existsSync(src)) {
    return res.status(404).json({ error: `Test screenshot not found: ${fileName}` });
  }

  fs.copyFileSync(src, dst);
  console.log(`[approve] ${fileName}`);
  res.json({ success: true });
});

// POST /api/notify-slack  → manually trigger a Slack notification from the dashboard
app.post('/api/notify-slack', (req, res) => {
  notifySlackAfterTest();
  res.json({ success: true });
});

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n  Visual QA Dashboard  →  http://localhost:${PORT}\n`);
  if (process.env.SLACK_WEBHOOK_URL) {
    console.log('  Slack notifications  →  enabled\n');
  } else {
    console.log('  Slack notifications  →  disabled (no SLACK_WEBHOOK_URL)\n');
  }
});
