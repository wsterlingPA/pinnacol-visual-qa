const express = require('express');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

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
  // Strip the report(...) wrapper BackstopJS writes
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

  // Block path traversal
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

// ── Start ─────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n  Visual QA Dashboard  →  http://localhost:${PORT}\n`);
});
