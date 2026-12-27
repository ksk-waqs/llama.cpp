import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { leanDrafter, refusalVector, resolveCustom, resolveOptionalCvec, resolveWeight, uncensored, visionProjector } from './weights.mjs';
import { customTargets, selectProjections } from './hybrid.mjs';

const body = Buffer.from('GGUFtest');
const cacheName = 'models--unsloth--Muse-Glimmer-1.5-30B-GGUF';
const revision = '2f2d818a542e31d00203291df69713c8fbbf11bf';
const spec = {
  variable: 'GLIMMER_DRAFT', filename: 'dflash/test.gguf',
  bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'),
};
const noNetwork = () => assert.fail('Unexpected network access');

test('Lean лежит локально в dflash, а в репозитории и снимке HF — в корне', async t => {
  const { env } = await setup(t);
  const lean = { ...leanDrafter, bytes: body.length, sha256: spec.sha256 };
  assert.equal(lean.filename, 'dflash/' + lean.remoteFilename);
  const local = await resolveWeight(lean, env, async (url, part) => {
    assert.equal(url, 'https://huggingface.co/' + lean.repo + '/resolve/' + lean.revision + '/' + lean.remoteFilename);
    await put(part);
  });
  assert.equal(local, join(env.GLIMMER_WEIGHTS, lean.filename));
  const cached = join(env.LLAMA_CACHE, 'models--' + lean.repo.replace('/', '--'), 'snapshots', lean.revision, lean.remoteFilename);
  await put(cached);
  assert.equal(await resolveWeight(lean, { ...env, GLIMMER_WEIGHTS: join(env.GLIMMER_WEIGHTS, 'new') }, noNetwork), cached);
});

test('сборка выбирает только низкобитные проекции и не заменяет K/V или IQ2_XS в FFN', () => {
  const tensors = [
    { name: 'blk.8.ffn_down.weight', type: 16 }, { name: 'blk.9.ffn_gate.weight', type: 29 },
    { name: 'blk.1.attn_q.weight', type: 19 }, { name: 'blk.0.attn_gate.weight', type: 17 },
    { name: 'blk.49.attn_output.weight', type: 16 }, { name: 'blk.1.ffn_gate.weight', type: 17 },
    { name: 'blk.9.attn_k.weight', type: 16 }, { name: 'blk.9.attn_v.weight', type: 16 },
    { name: 'blk.9.attn_q.scale', type: 16 }, { name: 'blk.10.ffn_gate.weight', type: 18 },
  ];
  assert.deepEqual(selectProjections(tensors, 11), tensors.slice(0, 2));
  assert.deepEqual(selectProjections(tensors, 58), tensors.slice(0, 5));
  assert.throws(() => selectProjections(tensors, 73));
});

test('собственная сборка работает офлайн, не портит файлы и не заменяет неверный GGUF', async t => {
  const { env } = await setup(t);
  env.GLIMMER_OFFLINE = '1';
  const custom = { ...customTargets.custom11, bytes: body.length, sha256: spec.sha256 };
  const path = join(env.GLIMMER_WEIGHTS, custom.filename);
  await assert.rejects(resolveCustom(custom, env), /GLIMMER_OFFLINE/);
  await assert.rejects(readFile(path + '.part'), { code: 'ENOENT' });
  await put(path + '.part', body);
  await assert.rejects(resolveCustom(custom, env), /Сборка/);
  assert.deepEqual(await readFile(path + '.part'), body);
  await put(path, Buffer.alloc(body.length));
  await assert.rejects(resolveCustom(custom, env), /SHA-256/);
  await put(path);
  assert.equal(await resolveCustom(custom, env), path);
});

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'glimmer weights-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { GLIMMER_WEIGHTS: join(root, 'weights'), LLAMA_CACHE: join(root, 'hub'), XDG_CACHE_HOME: join(root, 'xdg') };
  const path = join(env.GLIMMER_WEIGHTS, spec.filename);
  const hub = join(env.LLAMA_CACHE, cacheName);
  return { env, path, hub };
}

async function put(path, data = body) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

test('startup cancellation stops before acquiring a download lock', async t => {
  const { env, path } = await setup(t);
  const ctrl = new AbortController();
  ctrl.abort();
  await assert.rejects(resolveWeight(spec, env, noNetwork, ctrl.signal), { name: 'AbortError' });
  await assert.rejects(readFile(path + '.lock'), { code: 'ENOENT' });
});

test('manual paths are strict and checked before any download', async t => {
  const { env, path } = await setup(t);
  env.GLIMMER_DRAFT = path + ' custom.gguf';
  await assert.rejects(resolveWeight(spec, env, noNetwork), /Expected a file/);
  await put(env.GLIMMER_DRAFT, Buffer.alloc(body.length));
  await assert.rejects(resolveWeight(spec, env, noNetwork), /SHA-256 mismatch/);
  await put(env.GLIMMER_DRAFT);
  assert.equal(await resolveWeight(spec, env, noNetwork), env.GLIMMER_DRAFT);
});

test('reuse HF cache with or without snapshot symlinks', async t => {
  const { env, hub } = await setup(t);
  const blob = join(hub, 'blobs', spec.sha256);
  await put(blob);
  assert.equal(await resolveWeight(spec, env, noNetwork), blob);
  const snapshot = join(hub, 'snapshots', revision, spec.filename);
  await put(snapshot);
  assert.equal(await resolveWeight(spec, env, noNetwork), snapshot);
});

test('пустой кэш llama.cpp не скрывает кэш Hugging Face', async t => {
  const { env } = await setup(t);
  env.HF_HUB_CACHE = join(env.XDG_CACHE_HOME, 'hf');
  const blob = join(env.HF_HUB_CACHE, cacheName, 'blobs', spec.sha256);
  await put(blob);
  assert.equal(await resolveWeight(spec, env, noNetwork), blob);
});

test('файл с другим SHA в кэше не мешает найти исправные веса', async t => {
  const { env, hub } = await setup(t);
  const stale = join(hub, 'snapshots', revision, spec.filename);
  const another = join(hub, 'snapshots', 'aaaa', spec.filename);
  await put(stale, Buffer.alloc(body.length));
  await put(another);
  assert.equal(await resolveWeight(spec, env, noNetwork), another);
  const blob = join(hub, 'blobs', spec.sha256);
  await put(blob);
  assert.equal(await resolveWeight(spec, env, noNetwork), blob);
  assert.deepEqual(await readFile(stale), Buffer.alloc(body.length));
});

test('interrupted transfer can resume, then use verified local file', async t => {
  const { env, path } = await setup(t);
  await assert.rejects(resolveWeight(spec, env, async (_, part) => {
    await put(part, body.subarray(0, 3));
    throw Error('Interrupted');
  }), /Interrupted/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  const result = await resolveWeight(spec, env, async (url, part, bytes) => {
    assert.match(url, /^https:\/\/huggingface\.co\/unsloth\/Muse-Glimmer-1\.5-30B-GGUF\/resolve\/[a-f0-9]{40}\/dflash\/test\.gguf$/);
    assert.equal(bytes, body.length);
    assert.deepEqual(await readFile(part), body.subarray(0, 3));
    await writeFile(part, body.subarray(3), { flag: 'a' });
  });
  assert.equal(result, path);
  assert.equal(await resolveWeight(spec, env, noNetwork), path);
  await assert.rejects(readFile(path + '.part'), { code: 'ENOENT' });
});

test('reject corrupted complete part without publishing it', async t => {
  const { env, path } = await setup(t);
  await put(path + '.part', Buffer.alloc(body.length));
  await assert.rejects(resolveWeight(spec, env, noNetwork), /SHA-256 mismatch/);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('respect existing transfer lock', async t => {
  const { env, path } = await setup(t);
  await put(path + '.lock', '');
  await assert.rejects(resolveWeight(spec, env, noNetwork), /Download in progress/);
  assert.equal((await readFile(path + '.lock')).length, 0);
});

test('resume after a Schannel interruption and verify the completed file', async t => {
  const { env, path } = await setup(t);
  let attempts = 0;
  const result = await resolveWeight(spec, env, async (_, part) => {
    if (++attempts === 1) await put(part, body.subarray(0, 3));
    else await writeFile(part, body.subarray(3), { flag: 'a' });
    throw Object.assign(Error('Schannel'), { status: 56 });
  });
  assert.equal(attempts, 2);
  assert.equal(result, path);
  assert.deepEqual(await readFile(path), body);
});

test('do not loop or publish on a stalled transfer', async t => {
  const { env, path } = await setup(t);
  await put(path + '.part', body.subarray(0, 3));
  let attempts = 0;
  await assert.rejects(resolveWeight(spec, env, async () => {
    ++attempts;
    throw Object.assign(Error('Stalled'), { status: 28 });
  }), /Stalled/);
  assert.equal(attempts, 1);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
});

test('custom repo and revision resolve uncensored adapter independently of base repo', async t => {
  const { env } = await setup(t);
  const custom = {
    ...uncensored,
    filename: 'uncensored-test.gguf',
    bytes: body.length,
    sha256: spec.sha256,
  };
  let requestedUrl = '';
  const resolved = await resolveWeight(custom, env, async (url, part) => {
    requestedUrl = url;
    await put(part, body);
  });
  assert.equal(requestedUrl, 'https://huggingface.co/' + uncensored.repo + '/resolve/' + uncensored.revision + '/uncensored-test.gguf');
  assert.equal(resolved, join(env.GLIMMER_WEIGHTS, 'uncensored-test.gguf'));
  assert.equal(await resolveWeight(custom, env, noNetwork), resolved);

  const refusalCustom = {
    ...refusalVector,
    filename: 'refusal-test.gguf',
    bytes: body.length,
    sha256: spec.sha256,
  };
  let refusalUrl = '';
  const resolvedRefusal = await resolveWeight(refusalCustom, env, async (url, part) => {
    refusalUrl = url;
    await put(part, body);
  });
  assert.equal(refusalUrl, 'https://huggingface.co/' + refusalVector.repo + '/resolve/' + refusalVector.revision + '/refusal-test.gguf');
  assert.equal(resolvedRefusal, join(env.GLIMMER_WEIGHTS, 'refusal-test.gguf'));
  assert.equal(visionProjector.filename, 'mmproj-Muse-Glimmer-1.5-30B-Q8_0.gguf');
  assert.equal(visionProjector.bytes, 2_055_298_080);
});

test('GLIMMER_OFFLINE=1 blocks network downloads and still resolves local verified weights', async t => {
  const { env, path } = await setup(t);
  env.GLIMMER_OFFLINE = '1';
  await assert.rejects(resolveWeight(spec, env, noNetwork), /GLIMMER_OFFLINE=1/);
  await put(path);
  assert.equal(await resolveWeight(spec, env, noNetwork), path);
});

test('resolveOptionalCvec picks up local partner vector and respects GLIMMER_CVEC=off', async t => {
  const { env } = await setup(t);
  assert.equal(await resolveOptionalCvec(env), undefined);
  const cvecPath = join(env.GLIMMER_WEIGHTS, 'Muse-Glimmer-1.5-30B-Partner-CVec.gguf');
  await put(cvecPath);
  assert.equal(await resolveOptionalCvec(env), cvecPath);
  assert.equal(await resolveOptionalCvec({ ...env, GLIMMER_CVEC: 'off' }), undefined);
  await assert.rejects(resolveOptionalCvec({ ...env, GLIMMER_CVEC: cvecPath + '.missing' }), /Control vector not found/);
});
