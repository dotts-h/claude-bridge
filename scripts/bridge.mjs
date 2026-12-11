#!/usr/bin/env node
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';

const USAGE = `usage: node scripts/bridge.mjs <init|start|stop|status> --dir <env dir> [--port <port>]

  init    write <dir>/.env with fresh tokens and <dir>/worker.config.json, unless they exist
  start   start the hub and the worker in the background; logs in <dir>/logs, PID files in <dir>/run
  stop    stop both and kill any Claude process the worker left behind
  status  show whether each is running, and the hub's connected workers`;

const repo = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const { values, positionals } = parseArgs({
  options: { dir: { type: 'string' }, port: { type: 'string', default: '8790' } },
  allowPositionals: true,
});
const command = positionals[0];
if (!values.dir || !['init', 'start', 'stop', 'status'].includes(command ?? '')) fail(USAGE, 2);

const dir = path.resolve(values.dir);
const envFile = path.join(dir, '.env');
const configFile = path.join(dir, 'worker.config.json');
const runDir = path.join(dir, 'run');
const logDir = path.join(dir, 'logs');
const PARTS = {
  hub: [path.join(repo, 'dist', 'hub', 'main.js'), '--env-file', envFile, '--data-dir', path.join(dir, 'data')],
  worker: [path.join(repo, 'dist', 'worker', 'main.js'), '--env-file', envFile, '--config', configFile],
};

function fail(message, code = 1) {
  console.error(message);
  process.exit(code);
}

async function procs() {
  const file = path.join(repo, 'dist', 'worker', 'procs.js');
  if (!fs.existsSync(file)) fail('dist/ is missing. Run npm ci and npm run build in the repo first.');
  return import(pathToFileURL(file).href);
}

function readEnv() {
  if (!fs.existsSync(envFile)) fail(`${envFile} does not exist. Run init first.`);
  return parseEnv(fs.readFileSync(envFile, 'utf8'));
}

function hubUrl(env) {
  return `http://${env.HUB_HOST || '127.0.0.1'}:${env.HUB_PORT || 8787}`;
}

const pidFile = (name) => path.join(runDir, `${name}.pid.json`);

function readPid(name) {
  try {
    return JSON.parse(fs.readFileSync(pidFile(name), 'utf8'));
  } catch {
    return undefined;
  }
}

function running(name, live) {
  const rec = readPid(name);
  const proc = rec && live.find((p) => p.pid === rec.pid);
  return proc && proc.start === rec.start ? rec : undefined;
}

function init() {
  fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
  const token = () => randomBytes(32).toString('hex');
  if (!fs.existsSync(envFile)) {
    const worker = token();
    const lines = [
      `HUB_HUMAN_TOKEN=${token()}`,
      `HUB_BOT_TOKEN=${token()}`,
      `HUB_WORKER_TOKEN=${worker}`,
      `WORKER_TOKEN=${worker}`,
      'HUB_HOST=127.0.0.1',
      `HUB_PORT=${values.port}`,
    ];
    fs.writeFileSync(envFile, `${lines.join('\n')}\n`, { mode: 0o600 });
    console.log(`wrote ${envFile}`);
  }
  if (!fs.existsSync(configFile)) {
    const port = readEnv().HUB_PORT || 8787;
    const config = {
      hubUrl: `ws://127.0.0.1:${port}`,
      workerId: 'local',
      allowedRoots: [path.join(dir, 'work')],
      deniedRoots: [],
      maxMode: 'acceptEdits',
    };
    fs.writeFileSync(configFile, `${JSON.stringify(config, null, 2)}\n`);
    console.log(`wrote ${configFile}`);
  }
  console.log(`ready: ${hubUrl(readEnv())}. Edit worker.config.json, then run start.`);
}

async function waitFor(check, what, logName) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  const log = path.join(logDir, `${logName}.log`);
  const tail = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').slice(-15).join('\n') : '(no log)';
  fail(`${what} did not come up within 20 s. Last lines of ${log}:\n${tail}`);
}

async function start() {
  if (!fs.existsSync(configFile)) fail(`${configFile} does not exist. Run init first.`);
  const env = readEnv();
  const { listProcesses } = await procs();
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  for (const name of ['hub', 'worker']) {
    const live = listProcesses();
    const rec = running(name, live);
    if (rec) {
      console.log(`${name} already running (pid ${rec.pid})`);
      continue;
    }
    const out = fs.openSync(path.join(logDir, `${name}.log`), 'a');
    const childEnv = { ...process.env };
    for (const k of Object.keys(childEnv)) if (/^(HUB_|WORKER_)/i.test(k)) delete childEnv[k];
    const child = spawn(process.execPath, PARTS[name], { cwd: dir, env: childEnv, detached: true, stdio: ['ignore', out, out], windowsHide: true });
    child.unref();
    fs.closeSync(out);
    const me = listProcesses().find((p) => p.pid === child.pid);
    fs.writeFileSync(pidFile(name), JSON.stringify({ pid: child.pid, start: me?.start ?? '' }));
    console.log(`${name} started (pid ${child.pid}), log ${path.join(logDir, `${name}.log`)}`);
    if (name === 'hub') await waitFor(async () => (await fetch(`${hubUrl(env)}/healthz`)).ok, 'the hub', 'hub');
  }
  const workerId = JSON.parse(fs.readFileSync(configFile, 'utf8')).workerId;
  await waitFor(async () => (await workers(env)).some((w) => w.workerId === workerId), `worker ${workerId}`, 'worker');
  console.log(`up: ${hubUrl(env)} with worker ${workerId}`);
}

async function workers(env) {
  const res = await fetch(`${hubUrl(env)}/api/workers`, { headers: { authorization: `Bearer ${env.HUB_HUMAN_TOKEN}` } });
  return res.ok ? res.json() : [];
}

function kill(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return;
  }
}

async function stop() {
  const { listProcesses } = await procs();
  for (const name of ['worker', 'hub']) {
    const rec = running(name, listProcesses());
    if (rec) {
      kill(rec.pid);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && running(name, listProcesses())) await new Promise((r) => setTimeout(r, 200));
      if (running(name, listProcesses())) {
        try {
          process.kill(rec.pid, 'SIGKILL');
        } catch {
          console.log(`${name} exited before SIGKILL`);
        }
      }
      console.log(`${name} stopped (pid ${rec.pid})`);
    } else {
      console.log(`${name} not running`);
    }
    fs.rmSync(pidFile(name), { force: true });
  }
  const cleanup = spawnSync(process.execPath, [PARTS.worker[0], '--config', configFile, '--cleanup'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  process.stdout.write(cleanup.stdout ?? '');
}

async function status() {
  const env = readEnv();
  const { listProcesses } = await procs();
  const live = listProcesses();
  for (const name of ['hub', 'worker']) {
    const rec = running(name, live);
    console.log(`${name}: ${rec ? `running (pid ${rec.pid})` : 'stopped'}`);
  }
  const list = await workers(env).catch(() => undefined);
  console.log(list ? `hub ${hubUrl(env)} workers: ${list.map((w) => w.workerId).join(', ') || 'none'}` : `hub ${hubUrl(env)} unreachable`);
}

await { init, start, stop, status }[command]();
