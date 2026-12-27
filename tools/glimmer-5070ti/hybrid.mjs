// Сборка только из двух проверенных ревизий Glimmer. Меняем каталог GGUF,
// сами квантованные блоки копируем без декодирования и повторного округления.
import { open } from 'node:fs/promises';

export const customTargets = {
    custom11: {
        variable: 'GLIMMER_CUSTOM11_MODEL', filename: 'Muse-Glimmer-1.5-30B-Custom11.gguf',
        bytes: 13_122_024_832, sha256: 'bf8e46450a6048e1e66f134928364fc3aaa07606139e864df3af3ff80df2bd9d',
        count: 11, label: 'lf',
    },
    custom58: {
        variable: 'GLIMMER_CUSTOM58_MODEL', filename: 'Muse-Glimmer-1.5-30B-Custom58.gguf',
        bytes: 13_522_242_336, sha256: '45f87f0f5367ea28ff24b578ee8b61044904d255fcbe51af79d7fbf6bc019cbf',
        count: 58, label: 'hyb',
    },
};

const IQ2_XXS = 16, IQ2_XS = 17, IQ1_S = 19, IQ1_M = 29, NVFP4 = 40;
const low = new Set([IQ1_S, IQ1_M, IQ2_XXS]);
const align = n => Math.ceil(n / 32) * 32;

export function selectProjections(tensors, count) {
    if (![11, 58].includes(count)) throw Error('Ожидалось 11 или 58 матриц Glimmer');
    return tensors.filter(({ name, type }) => {
        if (/^blk\.\d+\.ffn_(down|gate|up)\.weight$/.test(name)) return low.has(type);
        return count === 58 && /^blk\.\d+\.attn_(q|gate|output)\.weight$/.test(name) &&
            (low.has(type) || type === IQ2_XS);
    });
}

function uint32(n) {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
}
function uint64(n) {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
}
function str(s) {
    const b = Buffer.from(s);
    return Buffer.concat([uint64(b.length), b]);
}

async function readFully(fd, buf, pos) {
    for (let i = 0; i < buf.length;) {
        const { bytesRead } = await fd.read(buf, i, buf.length - i, pos + i);
        if (!bytesRead) throw Error('Неполный GGUF');
        i += bytesRead;
    }
}

async function directory(fd) {
    // У обоих зафиксированных файлов метаданные с токенизатором занимают менее 13 МиБ.
    const bytes = (await fd.stat()).size;
    const buf = Buffer.allocUnsafe(Math.min(bytes, 16 << 20));
    await readFully(fd, buf, 0);
    let cursor = 0;
    function take(n) {
        if (!Number.isSafeInteger(n) || n < 0 || (cursor += n) > buf.length) throw Error('Повреждён заголовок GGUF');
        return buf.subarray(cursor - n, cursor);
    }
    const u32 = () => take(4).readUInt32LE();
    const u64 = () => Number(take(8).readBigUInt64LE());
    const string = () => take(u64()).toString();
    if (take(4).toString() !== 'GGUF' || u32() !== 3) throw Error('Требуется GGUF v3');
    const nt = u64(), nk = u64();
    const meta = new Map(), tensors = new Map();
    const sizes = [1, 1, 2, 2, 4, 4, 4, 1, null, null, 8, 8, 8];
    let extraNames, precA4;
    for (let i = 0; i < nk; ++i) {
        const start = cursor;
        const key = string(), kind = u32();
        if (kind === 8) take(u64());
        else if (kind === 9) {
            const type = u32(), n = u64();
            if (key === 'general.tensor_extra.name' && type === 8) extraNames = Array.from({ length: n }, string);
            else if (key === 'general.tensor_extra.prec_a4' && type === 7) precA4 = take(n);
            else if (type === 8) for (let j = 0; j < n; ++j) take(u64());
            else if (sizes[type]) take(sizes[type] * n);
            else throw Error('Неизвестный массив GGUF: ' + key);
        } else if (sizes[kind]) take(sizes[kind]);
        else throw Error('Неизвестное поле GGUF: ' + key);
        meta.set(key, buf.subarray(start, cursor));
    }
    for (let i = 0; i < nt; ++i) {
        const start = cursor;
        const name = string(), shape = take(u32() * 8), type = u32();
        const entry = buf.subarray(start, cursor);
        tensors.set(name, { name, shape, type, entry, fd, pos: u64() });
    }
    // Файлы выровнены по 32 байтам. Сохраняем выравнивание вместе с полезными данными.
    const base = align(cursor);
    let end = bytes;
    for (const t of [...tensors.values()].sort((a, b) => b.pos - a.pos)) {
        t.pos += base;
        t.bytes = end - t.pos;
        if (t.bytes <= 0 || t.pos % 32 || t.bytes % 32) throw Error('Неверный размер тензора ' + t.name);
        end = t.pos;
    }
    if (end !== base || tensors.size !== nt || meta.size !== nk) throw Error('Неверный каталог GGUF');
    return { meta, tensors, extraNames, precA4 };
}

function recipe(base, donor, spec) {
    const selected = new Set(selectProjections([...base.tensors.values()], spec.count).map(t => t.name));
    if (selected.size !== spec.count || donor.extraNames?.length !== donor.precA4?.length) {
        throw Error('Состав весов отличается от проверенной ревизии Glimmer');
    }
    const meta = base.meta;
    const name = 'general.name';
    meta.set(name, Buffer.concat([str(name), uint32(8), str('Local evaluation ' + spec.label)]));
    const extra = donor.extraNames.filter(n => selected.has(n));
    if (extra.length !== spec.count - 11) throw Error('Неверное число настроек точности активаций');
    if (extra.length) {
        const flags = donor.precA4.filter((_, i) => selected.has(donor.extraNames[i]));
        const setArray = (key, kind, data) => meta.set(key,
            Buffer.concat([str(key), uint32(9), uint32(kind), uint64(extra.length), data]));
        setArray('general.tensor_extra.name', 8, Buffer.concat(extra.map(str)));
        setArray('general.tensor_extra.prec_a4', 7, flags);
    }
    const tensors = [];
    for (const t of base.tensors.values()) {
        if (!selected.has(t.name)) { tensors.push(t); continue; }
        const mat = donor.tensors.get(t.name);
        const prefix = t.name.slice(0, -'weight'.length);
        const scale = donor.tensors.get(prefix + 'scale');
        const input = donor.tensors.get(prefix + 'input_scale');
        if (mat?.type !== NVFP4 || !mat.shape.equals(t.shape) || !scale || Boolean(input) !== t.name.includes('.ffn_')) {
            throw Error('Неверная форма или масштаб ' + t.name);
        }
        tensors.push(mat, scale);
        if (input) tensors.push(input);
    }
    const parts = [Buffer.from('GGUF'), uint32(3), uint64(tensors.length), uint64(meta.size), ...meta.values()];
    let offset = 0;
    for (const t of tensors) {
        parts.push(t.entry, uint64(offset));
        offset += t.bytes;
    }
    const header = Buffer.concat(parts);
    if (align(header.length) + offset !== spec.bytes) throw Error('Неверный итоговый размер GGUF');
    return { header, tensors };
}

// output открыт с эксклюзивным созданием. До полной проверки SHA-256 файл остаётся временным.
export async function buildHybrid(spec, gsq, nvfp4, output, signal) {
    const original = await open(gsq, 'r');
    let donor;
    try {
        donor = await open(nvfp4, 'r');
        const { header, tensors } = recipe(await directory(original), await directory(donor), spec);
        await output.writeFile(header);
        await output.writeFile(Buffer.alloc(align(header.length) - header.length));
        const scratch = Buffer.allocUnsafe(4 << 20);
        for (const t of tensors) {
            for (let i = 0; i < t.bytes; i += scratch.length) {
                signal?.throwIfAborted();
                const part = scratch.subarray(0, Math.min(scratch.length, t.bytes - i));
                await readFully(t.fd, part, t.pos + i);
                await output.writeFile(part);
            }
        }
    } finally {
        await Promise.all([original.close(), donor?.close()]);
    }
}
