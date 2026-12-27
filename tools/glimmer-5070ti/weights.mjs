// Размеры и хеши из указателей Git LFS на выбранной ревизии Unsloth.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, readdir, rename, stat, statfs, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { buildHybrid, customTargets } from './hybrid.mjs';

const repo = 'unsloth/Muse-Glimmer-1.5-30B-GGUF';
const revision = '2f2d818a542e31d00203291df69713c8fbbf11bf';
export const target = {
  variable: 'GLIMMER_MODEL',
  filename: 'Muse-Glimmer-1.5-30B-NVFP4.gguf',
  bytes: 16_358_746_144,
  sha256: '5d663ba8062efe86452504283ce17ade96e9696582b7a2e82a712dfb21308a24',
};
export const espressoTarget = {
  repo: 'noMasGPUs/Muse-Glimmer-1.5-30B-CoffeyRoast-GGUF',
  revision: '6ee49c9536c362a170cc77468a7e63b2ee35757c',
  variable: 'GLIMMER_ESPRESSO_MODEL',
  filename: 'Muse-Glimmer-1.5-30B-CoffeyRoast-Blackwell-NVFP4-Espresso.gguf',
  bytes: 13_869_830_208,
  sha256: '535aa8fef7976471f0df733fa3faeb5933318daf646bc75f33d72e417799cfd6',
};
export const lungoTarget = {
  repo: 'noMasGPUs/Muse-Glimmer-1.5-30B-CoffeyRoast-GGUF',
  revision: '6ee49c9536c362a170cc77468a7e63b2ee35757c',
  variable: 'GLIMMER_LUNGO_MODEL',
  filename: 'Muse-Glimmer-1.5-30B-CoffeyRoast-Blackwell-NVFP4-Lungo.gguf',
  bytes: 14_169_912_288,
  sha256: '41eb1b9c36e5dccb2c4c7f69c6d422dc5845f21d5dc1b189bd1fa1062712724e',
};
export const gsqTarget = {
  repo: 'ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF',
  revision: 'd332e319c585a31e6fc90b5631b93f625c5537e7',
  variable: 'GLIMMER_GSQ_MODEL',
  filename: 'Muse-Glimmer-1.5-30B-GSQ-RCO-IQ3_XXS.gguf',
  bytes: 12_627_774_976,
  sha256: '744d7b43e7b256047920671588dc3e6ad6fb23b99f5cc68e512cfc856c620762',
};
const drafter = {
  variable: 'GLIMMER_DRAFT',
  filename: 'dflash/dflash-Muse-Glimmer-1.5-30B-NVFP4.gguf',
  bytes: 1_883_991_360,
  sha256: '65e1f9aae928b3555b774c087addcad58ec9190f06448288c18ca436d9314b31',
};
export const leanDrafter = {
  repo: 'noMasGPUs/Muse-Glimmer-1.5-30B-CoffeyRoast-GGUF',
  revision: '6ee49c9536c362a170cc77468a7e63b2ee35757c',
  variable: 'GLIMMER_LEAN_DRAFT',
  filename: 'dflash/dflash-Muse-Glimmer-1.5-30B-CoffeyRoast-NVFP4-Lean.gguf',
  remoteFilename: 'dflash-Muse-Glimmer-1.5-30B-CoffeyRoast-NVFP4-Lean.gguf',
  bytes: 1_626_199_360,
  sha256: '6e919e184030ee1ab021c9abbba3ab34d76a26f0ae8470048b9a5bdfca560cd5',
};
export const visionProjector = {
  repo: 'ISTA-DASLab/Muse-Glimmer-1.5-30B-GSQ-RCO-GGUF',
  revision: '910b6e20c9764098ef08b708df2e2be98a3c8394',
  variable: 'GLIMMER_MMPROJ',
  filename: 'mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf',
  bytes: 2_055_298_080,
  sha256: '8934867026bc5c3a34ae42a2fc56b122c30c4e3e8c6724c3ec5ab598371dc107',
};
export const refusalVector = {
  repo: 'alesha-pro/Muse-Glimmer-1.5-30B-Uncensored-Strata',
  revision: 'fe0d61b38cb6c60a25748bc9a23fffea1be4f9a0',
  variable: 'GLIMMER_REFUSAL_VECTOR',
  filename: 'Muse-Glimmer-1.5-30B-refusal-direction.gguf',
  bytes: 1_360_256,
  sha256: '9665431790c4797100c66a4c48a0e548ee8cb06e43db078e3841bfbdd9d165fe',
  scale: 1.0,
};
export const uncensored = {
  repo: 'AtomicChat/Muse-Glimmer-1.5-30B-Uncensored-GGUF',
  revision: '8ef2a4b676103e8541a885c86f28203a9b0e49d4',
  variable: 'GLIMMER_LORA',
  filename: 'Muse-Glimmer-1.5-30B-Uncensored-LoRA.gguf',
  bytes: 8_624_800,
  sha256: '1afe795017403bdf4c4477d555c5334e3a68da3682043f3b2a2dce2d677ef6b1',
  scale: 1.1,
};
export const qwen4Basalt = {
  repo: 'nokeepai/Qwen4-35B-A3B-Unbound-Basalt',
  revision: '445376de1619eb0b7ee10474065b713c4a0f16e0',
  variable: 'GLIMMER_QWEN4_BASALT',
  filename: 'Qwen4-35B-A3B-Unbound-NVFP4.basalt',
  bytes: 34_384_265_959,
  sha256: '68ac06616b077ab8672b28d4c258fc2a2562acf55e62c54cfa10f2e6d1c8c2b8',
};

async function info(path) {
  try { return await stat(path); }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

export async function fileSha256(path, signal) {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024, signal })) h.update(chunk);
  return h.digest('hex');
}

async function verify(path, spec, { optional = false, signal } = {}) {
  const file = await info(path);
  if (!file?.isFile() || file.size !== spec.bytes) {
    if (optional) return;
    throw Error('Expected a file of ' + spec.bytes + ' bytes at ' + path);
  }
  console.log('Checking SHA-256:', path);
  if (await fileSha256(path, signal) === spec.sha256) return path;
  if (!optional) throw Error('SHA-256 mismatch. Check or replace ' + path);
  console.warn('Skipping cached file with a different SHA-256:', path);
}

// Кэш Hugging Face только читаем. В Windows снимок может содержать файл вместо ссылки.
async function* cached(spec, env) {
  const specRepo = spec.repo || repo;
  const specRevision = spec.revision || revision;
  const hubs = [
    env.LLAMA_CACHE, env.HF_HUB_CACHE, env.HUGGINGFACE_HUB_CACHE,
    env.HF_HOME && join(env.HF_HOME, 'hub'),
    join(env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'huggingface', 'hub'),
  ];
  const roots = new Set(hubs.filter(Boolean).map(hub => resolve(hub, 'models--' + specRepo.replace('/', '--'))));
  const names = new Set([spec.remoteFilename ?? spec.filename, spec.filename]);
  for (const root of roots) {
    for (const name of names) yield join(root, 'snapshots', specRevision, name);
    yield join(root, 'blobs', spec.sha256);
  }
  for (const root of roots) {
    const snapshots = join(root, 'snapshots');
    if (!(await info(snapshots))?.isDirectory()) continue;
    for (const entry of await readdir(snapshots, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== specRevision) {
        for (const name of names) yield join(snapshots, entry.name, name);
      }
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
  if (env.GLIMMER_OFFLINE === '1') {
    throw Error('Offline mode (GLIMMER_OFFLINE=1): missing local weight ' + spec.filename);
  }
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
    const specRepo = spec.repo || repo;
    const specRevision = spec.revision || revision;
    await resume('https://huggingface.co/' + specRepo + '/resolve/' + specRevision + '/' + (spec.remoteFilename ?? spec.filename), partial, spec.bytes, fetchFile);
    await verify(partial, spec, { signal });
    await rename(partial, path);
    return path;
  } finally {
    await handle.close();
    await unlink(lock);
  }
}

export const partnerCvec = {
  variable: 'GLIMMER_CVEC',
  filename: 'Muse-Glimmer-1.5-30B-Partner-CVec.gguf',
};

export async function resolveOptionalCvec(env = process.env) {
  const custom = env[partnerCvec.variable];
  if (typeof custom === 'string' && /^(?:off|none|0|false)$/i.test(custom.trim())) return undefined;
  const folder = env.GLIMMER_WEIGHTS || join(env.LOCALAPPDATA || join(homedir(), '.cache'), 'glimmer-5070ti', 'weights');
  const candidate = custom ? resolve(custom) : resolve(folder, partnerCvec.filename);
  const file = await info(candidate);
  if (file?.isFile() && file.size > 0) return candidate;
  if (custom) throw Error('Control vector not found at ' + candidate);
  return undefined;
}

// Веса собственной сборки не публикуются. Локальное имя не участвует в запросах к HF.
export async function resolveCustom(spec, env = process.env, signal) {
  signal?.throwIfAborted();
  const folder = env.GLIMMER_WEIGHTS || join(env.LOCALAPPDATA || join(homedir(), '.cache'), 'glimmer-5070ti', 'weights');
  const path = env[spec.variable] ? resolve(env[spec.variable]) : resolve(folder, spec.filename);
  if (env[spec.variable] || await info(path)) return verify(path, spec, { signal });
  await mkdir(dirname(path), { recursive: true });
  const partial = path + '.part';
  let output;
  try { output = await open(partial, 'wx'); }
  catch (e) {
    if (e.code === 'EEXIST') throw Error('Сборка уже идёт или была прервана. Проверьте ' + partial);
    throw e;
  }
  try {
    const gsq = await resolveWeight(gsqTarget, env, download, signal);
    const donor = await resolveWeight(target, env, download, signal);
    const space = await statfs(dirname(path));
    if (space.bavail * space.bsize < spec.bytes) throw Error('Мало места для ' + spec.filename);
    console.log('Собираю', spec.filename, 'из GSQ и NVFP4');
    await buildHybrid(spec, gsq, donor, output, signal);
    await output.close();
    await verify(partial, spec, { signal });
    signal?.throwIfAborted();
    // Появление конечного файла атомарно. Уже существующую модель не заменяем.
    await link(partial, path);
    return path;
  } finally {
    await output.close();
    await unlink(partial);
  }
}

// Результаты проверок используются только в текущем запуске для идентификации KV-слота.
export async function ensureWeights(signal, mode = 'all', verified = new Map()) {
  async function weight(spec) {
    const path = spec.count ? await resolveCustom(spec, process.env, signal)
      : await resolveWeight(spec, process.env, download, signal);
    verified.set(path, spec.sha256);
    return path;
  }
  if (mode === 'qwen4') return { qwen4: await weight(qwen4Basalt) };
  const targets = { gsq: gsqTarget, lungo: lungoTarget, espresso: espressoTarget, ...customTargets };
  const weights = {};
  if (Object.hasOwn(targets, mode)) {
    weights.model = weights[mode] = await weight(targets[mode]);
    weights.draft = weights.leanDraft = await weight(leanDrafter);
    weights.mmproj = await weight(visionProjector);
  } else {
    if (mode !== 'full' && mode !== 'all') throw Error('Неизвестный набор весов ' + mode);
    weights.model = await weight(target);
    weights.draft = await weight(drafter);
    if (mode === 'all') {
      weights.gsq = await weight(gsqTarget);
      weights.leanDraft = await weight(leanDrafter);
      weights.mmproj = await weight(visionProjector);
    }
  }
  weights.refusal = await weight(refusalVector);
  const cvec = await resolveOptionalCvec(process.env);
  if (cvec) weights.cvec = cvec;
  return weights;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureWeights().then(paths => console.log(JSON.stringify(paths, null, 2))).catch(e => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
