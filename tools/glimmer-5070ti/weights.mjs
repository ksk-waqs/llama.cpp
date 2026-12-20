// Размеры и хеши из указателей Git LFS на выбранной ревизии Unsloth.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, rename, stat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const repo = 'unsloth/Muse-Glimmer-1.5-30B-GGUF';
const revision = '2f2d818a542e31d00203291df69713c8fbbf11bf';
const target = {
  variable: 'GLIMMER_MODEL',
  filename: 'Muse-Glimmer-1.5-30B-NVFP4.gguf',
  bytes: 16_358_746_144,
  sha256: '5d663ba8062efe86452504283ce17ade96e9696582b7a2e82a712dfb21308a24',
};
const drafter = {
  variable: 'GLIMMER_DRAFT',
  filename: 'dflash/dflash-Muse-Glimmer-1.5-30B-NVFP4.gguf',
  bytes: 1_883_991_360,
  sha256: '65e1f9aae928b3555b774c087addcad58ec9190f06448288c18ca436d9314b31',
};

async function info(path) {
  try { return await stat(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

async function verify(path, spec, { optional = false, signal } = {}) {
  const file = await info(path);
  if (!file?.isFile() || file.size !== spec.bytes) {
    if (optional) return;
    throw Error('Expected a file of ' + spec.bytes + ' bytes at ' + path);
  }
  console.log('Checking SHA-256:', path);
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024, signal })) h.update(chunk);
  if (h.digest('hex') === spec.sha256) return path;
  if (!optional) throw Error('SHA-256 mismatch. Check or replace ' + path);
  console.warn('Skipping cached file with a different SHA-256:', path);
}

// Кэш Hugging Face только читаем. В Windows снимок может содержать файл вместо ссылки.
async function* cached(spec, env) {
  const hubs = [
    env.LLAMA_CACHE, env.HF_HUB_CACHE, env.HUGGINGFACE_HUB_CACHE,
    env.HF_HOME && join(env.HF_HOME, 'hub'),
    join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'huggingface', 'hub'),
  ];
  const roots = new Set(hubs.filter(Boolean).map(hub => resolve(hub, 'models--' + repo.replace('/', '--'))));
  for (const root of roots) {
    yield join(root, 'snapshots', revision, spec.filename);
    yield join(root, 'blobs', spec.sha256);
  }
  for (const root of roots) {
    const snapshots = join(root, 'snapshots');
    if (!(await info(snapshots))?.isDirectory()) continue;
    for (const entry of await readdir(snapshots, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== revision) yield join(snapshots, entry.name, spec.filename);
    }
  }
}

function download(url, partial, size) {
  const exe = process.platform === 'win32'
    ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : 'curl';
  execFileSync(exe, [
    '-q', '--proto', '=https', '--proto-redir', '=https', '--fail', '--location',
    '--retry', '3', '--connect-timeout', '30', '--speed-time', '60', '--speed-limit', '65536',
    '--max-filesize', String(size), '--continue-at', '-', '--output', partial, url,
  ], { stdio: 'inherit' });
}

// Schannel может оборвать большую передачу с кодом 56 даже при --retry.
// Новый запуск curl заново получает подписанный URL и продолжает с последнего байта.
async function resume(url, partial, size, fetchFile) {
  for (let attempt = 0; ; ++attempt) {
    const offset = (await info(partial))?.size ?? 0;
    if (offset >= size) return;
    try {
      await fetchFile(url, partial, size);
      return;
    } catch (e) {
      if (![18, 28, 52, 55, 56, 92].includes(e.status)) throw e;
      const received = (await info(partial))?.size ?? 0;
      if (received === size) return;
      if (attempt >= 15 || received <= offset || received > size) throw e;
      console.warn('Retrying interrupted download at byte', received);
    }
  }
}

export async function resolveWeight(spec, env = process.env, fetchFile = download, signal) {
  signal?.throwIfAborted();
  if (env[spec.variable]) return verify(resolve(env[spec.variable]), spec, { signal });
  const folder = env.GLIMMER_WEIGHTS || join(env.LOCALAPPDATA || join(homedir(), '.cache'), 'glimmer-5070ti', 'weights');
  const path = resolve(folder, spec.filename);
  for (const local of new Set([path, resolve(folder, basename(spec.filename))])) {
    if (await info(local)) return verify(local, spec, { signal });
  }
  for await (const local of cached(spec, env)) {
    const checked = await verify(local, spec, { optional: true, signal });
    if (checked) return checked;
  }

  signal?.throwIfAborted();
  await mkdir(dirname(path), { recursive: true });
  const partial = path + '.part';
  const lock = path + '.lock';
  let handle;
  try { handle = await open(lock, 'wx'); }
  catch (e) {
    if (e.code === 'EEXIST') throw Error('Download in progress. If interrupted, remove only ' + lock + ' and retry.');
    throw e;
  }
  try {
    if (await info(path)) return await verify(path, spec, { signal });
    signal?.throwIfAborted();
    console.log('Downloading', spec.filename, 'to', partial);
    await resume('https://huggingface.co/' + repo + '/resolve/' + revision + '/' + spec.filename, partial, spec.bytes, fetchFile);
    await verify(partial, spec, { signal });
    await rename(partial, path);
    return path;
  } finally {
    await handle.close();
    await unlink(lock);
  }
}

export async function ensureWeights(signal) {
  const model = await resolveWeight(target, process.env, download, signal);
  const draft = await resolveWeight(drafter, process.env, download, signal);
  return { model, draft };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureWeights().then(paths => console.log(JSON.stringify(paths, null, 2))).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
