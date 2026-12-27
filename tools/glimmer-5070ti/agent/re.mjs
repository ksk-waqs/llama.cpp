import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, extname, join, resolve } from 'node:path';

export const BINARY_ARTIFACT_EXTS = new Set([
    '.exe', '.dll', '.sys', '.ocx', '.cpl', '.efi', '.scr', '.drv',
    '.so', '.ko', '.elf', '.dylib', '.bundle',
    '.asar', '.wasm', '.apk', '.aab', '.ipa', '.msix', '.appx',
    '.jar', '.class', '.dex', '.pyc', '.pyo', '.beam',
    '.dmp', '.mdmp', '.core', '.pdb', '.gguf', '.safetensors',
    '.node', '.pyd',
]);

const VERSIONED_SO_RE = /\.so(?:\.\d+)+$/i;
const DEFAULT_MAX_CHARS = 14336;
const FAST_REA_TIMEOUT_MS = 15000;
const DEEP_REA_TIMEOUT_MS = 90000;

export function isBinaryArtifactPath(targetPath) {
    if (typeof targetPath !== 'string' || !targetPath) return false;
    const base = basename(targetPath).toLowerCase();
    const ext = extname(base);
    return BINARY_ARTIFACT_EXTS.has(ext) || VERSIONED_SO_RE.test(base);
}

// ─── Безопасное чтение буферов без загрузки гигантских файлов целиком ─────────

function u16le(buf, off) {
    return off >= 0 && off + 2 <= buf.length ? buf.readUInt16LE(off) : null;
}
function u32le(buf, off) {
    return off >= 0 && off + 4 <= buf.length ? buf.readUInt32LE(off) : null;
}
function u64le(buf, off) {
    return off >= 0 && off + 8 <= buf.length ? buf.readBigUInt64LE(off) : null;
}
function u16be(buf, off) {
    return off >= 0 && off + 2 <= buf.length ? buf.readUInt16BE(off) : null;
}
function u32be(buf, off) {
    return off >= 0 && off + 4 <= buf.length ? buf.readUInt32BE(off) : null;
}
function u64be(buf, off) {
    return off >= 0 && off + 8 <= buf.length ? buf.readBigUInt64BE(off) : null;
}

function readSlice(fd, fileSize, offset, length) {
    if (offset < 0 || length <= 0 || offset >= fileSize) return Buffer.alloc(0);
    const actual = Math.min(length, fileSize - offset);
    const buf = Buffer.allocUnsafe(actual);
    const bytesRead = readSync(fd, buf, 0, actual, offset);
    return bytesRead === actual ? buf : buf.subarray(0, bytesRead);
}

function readCString(buf, off, maxLen = 256) {
    if (off < 0 || off >= buf.length) return '';
    const limit = Math.min(buf.length, off + maxLen);
    let end = off;
    while (end < limit && buf[end] !== 0) end++;
    return buf.toString('utf8', off, end).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

function formatHex(value, minDigits = 0) {
    if (value === null || value === undefined) return 'n/a';
    const hex = typeof value === 'bigint' ? value.toString(16) : (value >>> 0).toString(16);
    return '0x' + (minDigits > 0 ? hex.padStart(minDigits, '0') : hex);
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return '0 Б';
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace('.', ',')} КБ`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2).replace('.', ',')} МБ`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2).replace('.', ',')} ГБ`;
}

function computeBoundedSha256(fd, fileSize, maxBytes = 64 * 1024 * 1024) {
    if (fileSize > maxBytes) return { sha256: null, partial: true };
    const hash = createHash('sha256');
    const chunk = Buffer.allocUnsafe(Math.min(65536, Math.max(1, fileSize)));
    let pos = 0;
    while (pos < fileSize) {
        const toRead = Math.min(chunk.length, fileSize - pos);
        const got = readSync(fd, chunk, 0, toRead, pos);
        if (got <= 0) break;
        hash.update(got === chunk.length ? chunk : chunk.subarray(0, got));
        pos += got;
    }
    return { sha256: hash.digest('hex'), partial: false };
}

function enforceBudget(lines, maxChars = DEFAULT_MAX_CHARS, narrowHint = '') {
    const budget = Math.max(1024, Math.min(16384, Number.isFinite(maxChars) ? Math.floor(maxChars) : DEFAULT_MAX_CHARS));
    const full = lines.join('\n');
    if (full.length <= budget) return full;
    const suffix = `\n[… вывод сокращён до бюджета ${budget} символов${narrowHint ? '; ' + narrowHint : ''} …]`;
    const allow = Math.max(128, budget - suffix.length);
    const out = [];
    let used = 0;
    for (const line of lines) {
        const nextLen = used + (out.length ? 1 : 0) + line.length;
        if (nextLen > allow) {
            if (!out.length) out.push(line.slice(0, Math.max(0, allow - 1)) + '…');
            break;
        }
        out.push(line);
        used = nextLen;
    }
    return out.join('\n') + suffix;
}

// ─── Встроенный разбор заголовков PE / .NET ───────────────────────────────────

const PE_MACHINES = new Map([
    [0x014c, 'x86'],
    [0x8664, 'x86_64'],
    [0xaa64, 'arm64'],
    [0x01c0, 'arm'],
    [0x01c4, 'armnt'],
    [0x0200, 'ia64'],
    [0x5032, 'riscv32'],
    [0x5064, 'riscv64'],
]);

const PE_SUBSYSTEMS = new Map([
    [1, 'Native/Driver'],
    [2, 'Windows GUI'],
    [3, 'Windows CUI'],
    [9, 'Windows CE'],
    [10, 'EFI Application'],
    [11, 'EFI Boot Driver'],
    [12, 'EFI Runtime Driver'],
]);

function rvaToFileOffset(rva, sections, headerFloor = 1024) {
    if (!Number.isInteger(rva) || rva < 0) return null;
    for (const sec of sections) {
        const span = Math.max(sec.virtualSize, sec.rawSize);
        if (rva >= sec.virtualAddress && rva < sec.virtualAddress + span) {
            const delta = rva - sec.virtualAddress;
            return delta < sec.rawSize ? sec.rawPtr + delta : null;
        }
    }
    return rva > 0 && rva < headerFloor ? rva : null;
}

function parsePe(fd, fileSize, head) {
    const lfanew = u32le(head, 0x3c);
    if (lfanew === null || lfanew < 0x40 || lfanew + 24 > fileSize) return null;
    const peBuf = readSlice(fd, fileSize, lfanew, 8192);
    if (u32le(peBuf, 0) !== 0x00004550) return null;

    const machineCode = u16le(peBuf, 4) ?? 0;
    const numSections = Math.min(96, u16le(peBuf, 6) ?? 0);
    const timestamp = u32le(peBuf, 8) ?? 0;
    const optSize = u16le(peBuf, 20) ?? 0;
    const characteristics = u16le(peBuf, 22) ?? 0;

    const optOff = 24;
    const optMagic = u16le(peBuf, optOff) ?? 0;
    const is64 = optMagic === 0x20b;
    const is32 = optMagic === 0x10b;
    if (!is64 && !is32) return null;

    const entryRva = u32le(peBuf, optOff + 16) ?? 0;
    const imageBase = is64
        ? (u64le(peBuf, optOff + 24) ?? 0n)
        : BigInt(u32le(peBuf, optOff + 28) ?? 0);
    const subsystemCode = u16le(peBuf, optOff + 68) ?? 0;
    const dllChars = u16le(peBuf, optOff + 70) ?? 0;
    const numDirs = Math.min(16, u32le(peBuf, optOff + (is64 ? 108 : 92)) ?? 0);
    const ddStart = optOff + (is64 ? 112 : 96);
    const dirs = [];
    for (let i = 0; i < numDirs; i++) {
        dirs.push({
            rva: u32le(peBuf, ddStart + i * 8) ?? 0,
            size: u32le(peBuf, ddStart + i * 8 + 4) ?? 0,
        });
    }

    const secTableStart = optOff + optSize;
    const sections = [];
    let firstRawPtr = 4096;
    for (let i = 0; i < numSections; i++) {
        const sOff = secTableStart + i * 40;
        if (sOff + 40 > peBuf.length) break;
        const name = peBuf.toString('utf8', sOff, sOff + 8).replace(/\0+$/, '') || `sec_${i}`;
        const virtualSize = u32le(peBuf, sOff + 8) ?? 0;
        const virtualAddress = u32le(peBuf, sOff + 12) ?? 0;
        const rawSize = u32le(peBuf, sOff + 16) ?? 0;
        const rawPtr = u32le(peBuf, sOff + 20) ?? 0;
        const secFlags = u32le(peBuf, sOff + 36) ?? 0;
        if (rawPtr > 0 && rawPtr < firstRawPtr) firstRawPtr = rawPtr;
        const perms = [
            (secFlags & 0x40000000) ? 'R' : '-',
            (secFlags & 0x80000000) ? 'W' : '-',
            (secFlags & 0x20000000) ? 'X' : '-',
        ].join('');
        sections.push({ name, virtualAddress, virtualSize, rawPtr, rawSize, perms });
    }

    const mitigations = [];
    if (dllChars & 0x0040) mitigations.push('ASLR');
    if (dllChars & 0x0020) mitigations.push('HighEntropyVA');
    if (dllChars & 0x0100) mitigations.push('NX/DEP');
    if (dllChars & 0x4000) mitigations.push('CFG');
    if (dirs[4]?.rva > 0 && dirs[4]?.size > 0) mitigations.push('Authenticode');

    // Проверка заголовка CLR (.NET)
    let dotnet = null;
    if (dirs[14]?.rva > 0 && dirs[14]?.size >= 72) {
        const clrOff = rvaToFileOffset(dirs[14].rva, sections, firstRawPtr);
        if (clrOff !== null) {
            const clrBuf = readSlice(fd, fileSize, clrOff, 72);
            if (clrBuf.length >= 72) {
                const major = u16le(clrBuf, 4) ?? 0;
                const minor = u16le(clrBuf, 6) ?? 0;
                const metaRva = u32le(clrBuf, 8) ?? 0;
                const metaSize = u32le(clrBuf, 12) ?? 0;
                const clrFlags = u32le(clrBuf, 16) ?? 0;
                let clrVersion = '';
                const metaOff = rvaToFileOffset(metaRva, sections, firstRawPtr);
                if (metaOff !== null) {
                    const metaBuf = readSlice(fd, fileSize, metaOff, 64);
                    if (u32le(metaBuf, 0) === 0x424a5342) {
                        const verLen = Math.min(40, u32le(metaBuf, 12) ?? 0);
                        clrVersion = metaBuf.toString('utf8', 16, 16 + verLen).replace(/\0+$/, '');
                    }
                }
                dotnet = {
                    runtimeHeader: `${major}.${minor}`,
                    metadataVersion: clrVersion || 'CLR',
                    metadataSize: metaSize,
                    ilOnly: Boolean(clrFlags & 0x01),
                    nativeEntryPoint: Boolean(clrFlags & 0x10),
                };
            }
        }
    }

    // Таблица экспортов PE
    const exports = [];
    let exportDllName = '';
    if (dirs[0]?.rva > 0 && dirs[0]?.size >= 40) {
        const expOff = rvaToFileOffset(dirs[0].rva, sections, firstRawPtr);
        if (expOff !== null) {
            const expDir = readSlice(fd, fileSize, expOff, 40);
            if (expDir.length >= 40) {
                const nameRva = u32le(expDir, 12) ?? 0;
                const ordBase = u32le(expDir, 16) ?? 1;
                const numFuncs = Math.min(2048, u32le(expDir, 20) ?? 0);
                const numNames = Math.min(2048, u32le(expDir, 24) ?? 0);
                const funcsRva = u32le(expDir, 28) ?? 0;
                const namesRva = u32le(expDir, 32) ?? 0;
                const ordsRva = u32le(expDir, 36) ?? 0;

                const dllNameOff = rvaToFileOffset(nameRva, sections, firstRawPtr);
                if (dllNameOff !== null) exportDllName = readCString(readSlice(fd, fileSize, dllNameOff, 128), 0, 120);

                const nameByIndex = new Map();
                const namesOff = rvaToFileOffset(namesRva, sections, firstRawPtr);
                const ordsOff = rvaToFileOffset(ordsRva, sections, firstRawPtr);
                if (namesOff !== null && ordsOff !== null && numNames > 0) {
                    const namesBuf = readSlice(fd, fileSize, namesOff, numNames * 4);
                    const ordsBuf = readSlice(fd, fileSize, ordsOff, numNames * 2);
                    for (let i = 0; i < numNames; i++) {
                        const fnNameRva = u32le(namesBuf, i * 4);
                        const fnIdx = u16le(ordsBuf, i * 2);
                        if (fnNameRva === null || fnIdx === null) break;
                        const strOff = rvaToFileOffset(fnNameRva, sections, firstRawPtr);
                        if (strOff !== null) {
                            const fnName = readCString(readSlice(fd, fileSize, strOff, 192), 0, 180);
                            if (fnName) nameByIndex.set(fnIdx, fnName);
                        }
                    }
                }

                const funcsOff = rvaToFileOffset(funcsRva, sections, firstRawPtr);
                if (funcsOff !== null && numFuncs > 0) {
                    const funcsBuf = readSlice(fd, fileSize, funcsOff, numFuncs * 4);
                    for (let i = 0; i < numFuncs; i++) {
                        const fnRva = u32le(funcsBuf, i * 4);
                        if (!fnRva) continue;
                        const name = nameByIndex.get(i) || '';
                        const ordinal = ordBase + i;
                        const isForwarder = fnRva >= dirs[0].rva && fnRva < dirs[0].rva + dirs[0].size;
                        let forwarder = '';
                        if (isForwarder) {
                            const fwdOff = rvaToFileOffset(fnRva, sections, firstRawPtr);
                            if (fwdOff !== null) forwarder = readCString(readSlice(fd, fileSize, fwdOff, 160), 0, 150);
                        }
                        exports.push({
                            name: name || `#${ordinal}`,
                            ordinal,
                            rva: fnRva,
                            address: formatHex(imageBase + BigInt(fnRva)),
                            forwarder: forwarder || null,
                        });
                    }
                }
            }
        }
    }

    // Таблица импортов PE
    const imports = [];
    if (dirs[1]?.rva > 0 && dirs[1]?.size >= 20) {
        const impOff = rvaToFileOffset(dirs[1].rva, sections, firstRawPtr);
        if (impOff !== null) {
            const descBuf = readSlice(fd, fileSize, impOff, Math.min(128 * 20, dirs[1].size + 20));
            for (let i = 0; i + 20 <= descBuf.length && imports.length < 96; i += 20) {
                const iltRva = u32le(descBuf, i) ?? 0;
                const nameRva = u32le(descBuf, i + 12) ?? 0;
                const iatRva = u32le(descBuf, i + 16) ?? 0;
                if (!iltRva && !nameRva && !iatRva) break;
                const nameOff = rvaToFileOffset(nameRva, sections, firstRawPtr);
                const dllName = nameOff !== null ? readCString(readSlice(fd, fileSize, nameOff, 128), 0, 120) : '';
                if (!dllName) continue;

                const funcs = [];
                const thunkRva = iltRva || iatRva;
                const thunkOff = rvaToFileOffset(thunkRva, sections, firstRawPtr);
                if (thunkOff !== null) {
                    const step = is64 ? 8 : 4;
                    const thunkBuf = readSlice(fd, fileSize, thunkOff, step * 160);
                    for (let t = 0; t + step <= thunkBuf.length && funcs.length < 160; t += step) {
                        if (is64) {
                            const val = u64le(thunkBuf, t);
                            if (!val) break;
                            if (val & 0x8000000000000000n) {
                                funcs.push(`#${Number(val & 0xffffn)}`);
                            } else {
                                const hnOff = rvaToFileOffset(Number(val & 0x7fffffffn), sections, firstRawPtr);
                                if (hnOff !== null) {
                                    const fn = readCString(readSlice(fd, fileSize, hnOff + 2, 160), 0, 150);
                                    if (fn) funcs.push(fn);
                                }
                            }
                        } else {
                            const val = u32le(thunkBuf, t);
                            if (!val) break;
                            if (val & 0x80000000) {
                                funcs.push(`#${val & 0xffff}`);
                            } else {
                                const hnOff = rvaToFileOffset(val & 0x7fffffff, sections, firstRawPtr);
                                if (hnOff !== null) {
                                    const fn = readCString(readSlice(fd, fileSize, hnOff + 2, 160), 0, 150);
                                    if (fn) funcs.push(fn);
                                }
                            }
                        }
                    }
                }
                imports.push({ library: dllName, functions: funcs });
            }
        }
    }

    // Путь к PDB из CodeView RSDS
    let pdbPath = '';
    if (dirs[6]?.rva > 0 && dirs[6]?.size >= 28) {
        const dbgOff = rvaToFileOffset(dirs[6].rva, sections, firstRawPtr);
        if (dbgOff !== null) {
            const count = Math.min(8, Math.floor(dirs[6].size / 28));
            const dbgBuf = readSlice(fd, fileSize, dbgOff, count * 28);
            for (let i = 0; i + 28 <= dbgBuf.length; i += 28) {
                const dbgType = u32le(dbgBuf, i + 12);
                const rawDataSize = u32le(dbgBuf, i + 16) ?? 0;
                const rawDataPtr = u32le(dbgBuf, i + 24) ?? 0;
                if (dbgType === 2 && rawDataPtr > 0 && rawDataSize >= 24) {
                    const cv = readSlice(fd, fileSize, rawDataPtr, Math.min(512, rawDataSize));
                    if (u32le(cv, 0) === 0x53445352) {
                        pdbPath = readCString(cv, 24, 460);
                        break;
                    }
                }
            }
        }
    }

    const arch = PE_MACHINES.get(machineCode) || `machine_${formatHex(machineCode, 4)}`;
    const role = (characteristics & 0x2000) ? 'DLL' : (characteristics & 0x1000) ? 'Driver/System' : 'EXE';
    return {
        format: dotnet ? 'pe-dotnet' : 'pe',
        formatLabel: dotnet
            ? `PE${is64 ? '32+' : '32'} / .NET (${dotnet.metadataVersion}, ${dotnet.ilOnly ? 'IL-only' : 'Mixed-mode'})`
            : `PE${is64 ? '32+' : '32'} (${role})`,
        architecture: arch,
        bits: is64 ? 64 : 32,
        subsystem: PE_SUBSYSTEMS.get(subsystemCode) || (subsystemCode ? `code_${subsystemCode}` : ''),
        imageBase: formatHex(imageBase),
        imageBaseBig: imageBase,
        entryPoint: entryRva ? `${formatHex(imageBase + BigInt(entryRva))} (RVA ${formatHex(entryRva)})` : 'нет (0x0)',
        timestamp: timestamp && timestamp < 0xffffffff ? new Date(timestamp * 1000).toISOString().slice(0, 19) + 'Z' : '',
        mitigations,
        dotnet,
        pdbPath,
        exportDllName,
        sections,
        exports,
        imports,
    };
}

// ─── Встроенный разбор заголовков ELF32 / ELF64 ───────────────────────────────

const ELF_TYPES = new Map([
    [1, 'REL (объектный модуль / .ko)'],
    [2, 'EXEC (исполняемый)'],
    [3, 'DYN (разделяемая библиотека / PIE)'],
    [4, 'CORE (дамп памяти)'],
]);

const ELF_MACHINES = new Map([
    [3, 'x86'],
    [8, 'mips'],
    [20, 'ppc'],
    [21, 'ppc64'],
    [40, 'arm'],
    [62, 'x86_64'],
    [183, 'arm64'],
    [243, 'riscv'],
    [258, 'loongarch'],
]);

function parseElf(fd, fileSize, head) {
    if (head.length < 52) return null;
    const eiClass = head[4];
    const eiData = head[5];
    if ((eiClass !== 1 && eiClass !== 2) || (eiData !== 1 && eiData !== 2)) return null;
    const is64 = eiClass === 2;
    const le = eiData === 1;
    const r16 = (b, o) => (le ? u16le(b, o) : u16be(b, o));
    const r32 = (b, o) => (le ? u32le(b, o) : u32be(b, o));
    const r64 = (b, o) => (le ? u64le(b, o) : u64be(b, o));

    const eType = r16(head, 16) ?? 0;
    const eMachine = r16(head, 18) ?? 0;
    const entry = is64 ? (r64(head, 24) ?? 0n) : BigInt(r32(head, 24) ?? 0);
    const phOff = Number(is64 ? (r64(head, 32) ?? 0n) : BigInt(r32(head, 28) ?? 0));
    const shOff = Number(is64 ? (r64(head, 40) ?? 0n) : BigInt(r32(head, 32) ?? 0));
    const phEntSize = r16(head, is64 ? 54 : 42) ?? 0;
    const phNum = Math.min(64, r16(head, is64 ? 56 : 44) ?? 0);
    const shEntSize = r16(head, is64 ? 58 : 46) ?? 0;
    const shNum = Math.min(128, r16(head, is64 ? 60 : 48) ?? 0);
    const shStrNdx = r16(head, is64 ? 62 : 50) ?? 0;

    let interpreter = '';
    const mitigations = [];
    if (phOff > 0 && phEntSize >= (is64 ? 56 : 32) && phNum > 0) {
        const phBuf = readSlice(fd, fileSize, phOff, phEntSize * phNum);
        for (let i = 0; i < phNum; i++) {
            const p = i * phEntSize;
            const pType = r32(phBuf, p);
            if (pType === null) break;
            if (pType === 3) { // PT_INTERP
                const off = Number(is64 ? (r64(phBuf, p + 8) ?? 0n) : BigInt(r32(phBuf, p + 4) ?? 0));
                const filesz = Number(is64 ? (r64(phBuf, p + 32) ?? 0n) : BigInt(r32(phBuf, p + 16) ?? 0));
                if (off > 0 && filesz > 0) {
                    interpreter = readCString(readSlice(fd, fileSize, off, Math.min(256, filesz)), 0, 240);
                }
            } else if (pType === 0x6474e551) { // PT_GNU_STACK
                const flags = r32(phBuf, is64 ? p + 4 : p + 24) ?? 0;
                if (!(flags & 0x1)) mitigations.push('NX-Stack');
            } else if (pType === 0x6474e552) { // PT_GNU_RELRO
                mitigations.push('RELRO');
            }
        }
    }
    if (eType === 3) mitigations.push('PIE/PIC');

    const rawSections = [];
    if (shOff > 0 && shEntSize >= (is64 ? 64 : 40) && shNum > 0) {
        const shBuf = readSlice(fd, fileSize, shOff, shEntSize * shNum);
        for (let i = 0; i < shNum; i++) {
            const s = i * shEntSize;
            const shNameOff = r32(shBuf, s);
            const shType = r32(shBuf, s + 4);
            if (shNameOff === null || shType === null) break;
            const shFlags = Number(is64 ? (r64(shBuf, s + 8) ?? 0n) : BigInt(r32(shBuf, s + 8) ?? 0));
            const shAddr = is64 ? (r64(shBuf, s + 16) ?? 0n) : BigInt(r32(shBuf, s + 12) ?? 0);
            const shFileOff = Number(is64 ? (r64(shBuf, s + 24) ?? 0n) : BigInt(r32(shBuf, s + 16) ?? 0));
            const shSize = Number(is64 ? (r64(shBuf, s + 32) ?? 0n) : BigInt(r32(shBuf, s + 20) ?? 0));
            const shLink = r32(shBuf, is64 ? s + 40 : s + 24) ?? 0;
            const shEnt = Number(is64 ? (r64(shBuf, s + 56) ?? 0n) : BigInt(r32(shBuf, s + 36) ?? 0));
            rawSections.push({ shNameOff, shType, shFlags, shAddr, shFileOff, shSize, shLink, shEnt });
        }
    }

    let shStrBuf = Buffer.alloc(0);
    if (shStrNdx < rawSections.length && rawSections[shStrNdx].shSize > 0) {
        shStrBuf = readSlice(fd, fileSize, rawSections[shStrNdx].shFileOff, Math.min(131072, rawSections[shStrNdx].shSize));
    }

    const sections = [];
    for (const sec of rawSections) {
        const name = shStrBuf.length ? readCString(shStrBuf, sec.shNameOff, 96) : '';
        sec.name = name;
        if (!sec.shType && !name) continue;
        const perms = [
            (sec.shFlags & 0x2) ? 'A' : '-',
            (sec.shFlags & 0x1) ? 'W' : '-',
            (sec.shFlags & 0x4) ? 'X' : '-',
        ].join('');
        sections.push({
            name: name || `type_${sec.shType}`,
            virtualAddress: Number(sec.shAddr),
            addressHex: formatHex(sec.shAddr),
            virtualSize: sec.shSize,
            rawPtr: sec.shType === 8 ? 0 : sec.shFileOff, // SHT_NOBITS = 8
            rawSize: sec.shType === 8 ? 0 : sec.shSize,
            perms,
        });
    }

    const neededLibs = [];
    for (const sec of rawSections) {
        if (sec.shType !== 6 || sec.shSize <= 0 || sec.shLink >= rawSections.length) continue; // SHT_DYNAMIC
        const strSec = rawSections[sec.shLink];
        const dynStr = readSlice(fd, fileSize, strSec.shFileOff, Math.min(262144, strSec.shSize));
        const step = is64 ? 16 : 8;
        const dynBuf = readSlice(fd, fileSize, sec.shFileOff, Math.min(step * 256, sec.shSize));
        for (let o = 0; o + step <= dynBuf.length; o += step) {
            const tag = Number(is64 ? (r64(dynBuf, o) ?? 0n) : BigInt(r32(dynBuf, o) ?? 0));
            const val = Number(is64 ? (r64(dynBuf, o + 8) ?? 0n) : BigInt(r32(dynBuf, o + 4) ?? 0));
            if (tag === 0) break;
            if (tag === 1 && val < dynStr.length) { // DT_NEEDED
                const lib = readCString(dynStr, val, 160);
                if (lib && !neededLibs.includes(lib)) neededLibs.push(lib);
            }
        }
    }

    const exports = [];
    const importedSyms = [];
    for (const sec of rawSections) {
        if ((sec.shType !== 11 && sec.shType !== 2) || sec.shSize <= 0 || sec.shLink >= rawSections.length) continue;
        const strSec = rawSections[sec.shLink];
        const symStr = readSlice(fd, fileSize, strSec.shFileOff, Math.min(524288, strSec.shSize));
        const step = sec.shEnt || (is64 ? 24 : 16);
        if (step < (is64 ? 24 : 16)) continue;
        const symBuf = readSlice(fd, fileSize, sec.shFileOff, Math.min(step * 1024, sec.shSize));
        for (let o = step; o + step <= symBuf.length; o += step) {
            const nameOff = r32(symBuf, o) ?? 0;
            if (!nameOff || nameOff >= symStr.length) continue;
            const info = is64 ? symBuf[o + 4] : symBuf[o + 12];
            const shndx = r16(symBuf, is64 ? o + 6 : o + 14) ?? 0;
            const value = is64 ? (r64(symBuf, o + 8) ?? 0n) : BigInt(r32(symBuf, o + 4) ?? 0);
            const bind = info >> 4;
            const symType = info & 0xf;
            if (symType === 3 || symType === 4) continue; // SECTION / FILE
            const name = readCString(symStr, nameOff, 180);
            if (!name) continue;
            if (shndx === 0) {
                if (importedSyms.length < 160 && !importedSyms.includes(name)) importedSyms.push(name);
            } else if ((bind === 1 || bind === 2 || exports.length < 40) && exports.length < 256) {
                if (!exports.some(e => e.name === name)) {
                    exports.push({
                        name,
                        address: formatHex(value),
                        kind: symType === 2 ? 'func' : symType === 1 ? 'object' : 'sym',
                    });
                }
            }
        }
    }

    const imports = neededLibs.length
        ? neededLibs.map((lib, idx) => ({ library: lib, functions: idx === 0 ? importedSyms.slice(0, 64) : [] }))
        : (importedSyms.length ? [{ library: 'dynamic', functions: importedSyms.slice(0, 64) }] : []);

    return {
        format: 'elf',
        formatLabel: `ELF${is64 ? '64' : '32'} ${le ? 'LE' : 'BE'} — ${ELF_TYPES.get(eType) || `type_${eType}`}`,
        architecture: ELF_MACHINES.get(eMachine) || `machine_${eMachine}`,
        bits: is64 ? 64 : 32,
        entryPoint: entry ? formatHex(entry) : 'нет (0x0)',
        interpreter,
        mitigations,
        sections,
        exports,
        imports,
    };
}

// ─── Встроенный разбор Mach-O / Universal Mach-O ──────────────────────────────

const MACHO_CPUS = new Map([
    [7, 'x86'],
    [0x01000007, 'x86_64'],
    [12, 'arm'],
    [0x0100000c, 'arm64'],
]);

const MACHO_TYPES = new Map([
    [1, 'MH_OBJECT'],
    [2, 'MH_EXECUTE'],
    [6, 'MH_DYLIB'],
    [8, 'MH_BUNDLE'],
    [10, 'MH_DSYM'],
]);

function parseMachO(fd, fileSize, head) {
    const m32be = u32be(head, 0);
    const m32le = u32le(head, 0);
    if (m32be === 0xcafebabe) {
        const nfat = u32be(head, 4) ?? 0;
        // Отличаем Universal Mach-O от Java .class (у Java major_version >= 45 по смещению 6).
        if (nfat >= 1 && nfat <= 16 && head.length >= 8 + nfat * 20) {
            const slices = [];
            for (let i = 0; i < nfat; i++) {
                const cpu = u32be(head, 8 + i * 20) ?? 0;
                const sliceSize = u32be(head, 8 + i * 20 + 12) ?? 0;
                slices.push(`${MACHO_CPUS.get(cpu) || formatHex(cpu)} (${formatBytes(sliceSize)})`);
            }
            return {
                format: 'macho-fat',
                formatLabel: `Mach-O Universal (${nfat} среза)`,
                architecture: slices.join(', '),
                bits: 64,
                sections: [],
                exports: [],
                imports: [],
            };
        }
        const major = u16be(head, 6) ?? 0;
        if (major >= 45) {
            return {
                format: 'java-class',
                formatLabel: `Java Bytecode .class (major ${major}, JDK ${major - 44})`,
                architecture: 'jvm',
                bits: 0,
                sections: [],
                exports: [],
                imports: [],
            };
        }
    }

    const is64Le = m32le === 0xfeedfacf;
    const is32Le = m32le === 0xfeedface;
    const is64Be = m32be === 0xfeedfacf;
    const is32Be = m32be === 0xfeedface;
    if (!is64Le && !is32Le && !is64Be && !is32Be) return null;

    const is64 = is64Le || is64Be;
    const le = is64Le || is32Le;
    const r32 = (b, o) => (le ? u32le(b, o) : u32be(b, o));
    const r64 = (b, o) => (le ? u64le(b, o) : u64be(b, o));

    const cpu = r32(head, 4) ?? 0;
    const fileType = r32(head, 12) ?? 0;
    const ncmds = Math.min(128, r32(head, 16) ?? 0);
    const sizeofcmds = Math.min(131072, r32(head, 20) ?? 0);
    const hdrSize = is64 ? 32 : 28;
    const cmdBuf = readSlice(fd, fileSize, hdrSize, sizeofcmds);

    const sections = [];
    const dylibs = [];
    let entryOffset = null;
    let pos = 0;
    for (let i = 0; i < ncmds && pos + 8 <= cmdBuf.length; i++) {
        const cmd = r32(cmdBuf, pos) ?? 0;
        const cmdSize = r32(cmdBuf, pos + 4) ?? 0;
        if (cmdSize < 8 || pos + cmdSize > cmdBuf.length) break;
        if (cmd === 0x19 || cmd === 0x01) { // LC_SEGMENT_64 / LC_SEGMENT
            const segName = cmdBuf.toString('utf8', pos + 8, pos + 24).replace(/\0+$/, '');
            const vmaddr = cmd === 0x19 ? (r64(cmdBuf, pos + 24) ?? 0n) : BigInt(r32(cmdBuf, pos + 24) ?? 0);
            const vmsize = Number(cmd === 0x19 ? (r64(cmdBuf, pos + 32) ?? 0n) : BigInt(r32(cmdBuf, pos + 28) ?? 0));
            const fileoff = Number(cmd === 0x19 ? (r64(cmdBuf, pos + 40) ?? 0n) : BigInt(r32(cmdBuf, pos + 32) ?? 0));
            const filesize = Number(cmd === 0x19 ? (r64(cmdBuf, pos + 48) ?? 0n) : BigInt(r32(cmdBuf, pos + 36) ?? 0));
            sections.push({
                name: segName || 'SEG',
                virtualAddress: Number(vmaddr),
                addressHex: formatHex(vmaddr),
                virtualSize: vmsize,
                rawPtr: fileoff,
                rawSize: filesize,
                perms: '',
            });
        } else if (cmd === 0x0c || cmd === 0x18 || cmd === (0x8000001f >>> 0)) { // LC_LOAD_DYLIB / WEAK / REEXPORT
            const strOff = r32(cmdBuf, pos + 8) ?? 24;
            if (strOff < cmdSize) {
                const dylib = readCString(cmdBuf, pos + strOff, cmdSize - strOff);
                if (dylib) dylibs.push(dylib);
            }
        } else if (cmd === (0x80000028 >>> 0) && cmdSize >= 24) { // LC_MAIN
            entryOffset = r64(cmdBuf, pos + 8);
        }
        pos += cmdSize;
    }

    return {
        format: 'macho',
        formatLabel: `Mach-O ${is64 ? '64' : '32'} (${MACHO_TYPES.get(fileType) || `type_${fileType}`})`,
        architecture: MACHO_CPUS.get(cpu) || formatHex(cpu),
        bits: is64 ? 64 : 32,
        entryPoint: entryOffset !== null ? `file offset ${formatHex(entryOffset)}` : '',
        sections,
        exports: [],
        imports: dylibs.map(library => ({ library, functions: [] })),
    };
}

// ─── Встроенный разбор ASAR (Electron), WASM, ZIP/JAR/APK и спецформатов ──────

function parseAsar(fd, fileSize, head) {
    if (head.length < 20 || u32le(head, 0) !== 4) return null;
    const headerSize = u32le(head, 4) ?? 0;
    const picklePayload = u32le(head, 8) ?? 0;
    const jsonLen = u32le(head, 12) ?? 0;
    if (headerSize < 12 || headerSize > 32 * 1024 * 1024 || jsonLen < 2 || jsonLen > headerSize || picklePayload < 4 + jsonLen) {
        return null;
    }
    if (head[16] !== 0x7b) return null; // '{'
    const jsonBuf = readSlice(fd, fileSize, 16, jsonLen);
    let tree;
    try {
        tree = JSON.parse(jsonBuf.toString('utf8'));
    } catch {
        return null;
    }
    if (!tree || typeof tree.files !== 'object') return null;

    const dataBase = 8 + headerSize;
    let fileCount = 0;
    let unpackedCount = 0;
    let totalBytes = 0;
    const nativeAddons = [];
    const entryFiles = [];

    const walk = (node, prefix, depth) => {
        if (!node || typeof node !== 'object' || depth > 12 || fileCount > 20000) return;
        for (const [name, child] of Object.entries(node)) {
            if (!child || typeof child !== 'object') continue;
            const rel = prefix ? `${prefix}/${name}` : name;
            if (child.files && typeof child.files === 'object') {
                walk(child.files, rel, depth + 1);
            } else {
                fileCount++;
                const sz = Number(child.size ?? 0);
                if (Number.isFinite(sz) && sz > 0) totalBytes += sz;
                if (child.unpacked) unpackedCount++;
                if (/\.node$/i.test(name) && nativeAddons.length < 24) nativeAddons.push(rel);
                if ((depth <= 2 && /\.(?:[cm]?js|html|json)$/i.test(name) && !rel.startsWith('node_modules/')) && entryFiles.length < 32) {
                    entryFiles.push(`${rel} (${formatBytes(sz)}${child.unpacked ? ', unpacked' : ''})`);
                }
            }
        }
    };
    walk(tree.files, '', 0);

    let pkgMeta = null;
    const rootPkg = tree.files['package.json'];
    if (rootPkg && !rootPkg.unpacked && Number(rootPkg.size) > 0 && Number(rootPkg.size) <= 65536 && rootPkg.offset !== undefined) {
        const off = dataBase + Number(rootPkg.offset);
        if (Number.isSafeInteger(off) && off + Number(rootPkg.size) <= fileSize) {
            try {
                const rawPkg = JSON.parse(readSlice(fd, fileSize, off, Number(rootPkg.size)).toString('utf8'));
                pkgMeta = {
                    name: typeof rawPkg.name === 'string' ? rawPkg.name : '',
                    version: typeof rawPkg.version === 'string' ? rawPkg.version : '',
                    main: typeof rawPkg.main === 'string' ? rawPkg.main : '',
                    dependencies: Object.keys({ ...rawPkg.dependencies, ...rawPkg.optionalDependencies }).slice(0, 24),
                };
            } catch {}
        }
    }

    return {
        format: 'asar',
        formatLabel: 'Electron ASAR Archive',
        architecture: 'js/electron',
        bits: 0,
        asar: { fileCount, unpackedCount, totalBytes, nativeAddons, entryFiles, pkgMeta },
        sections: [],
        exports: [],
        imports: [],
    };
}

function readLeb128U32(buf, pos) {
    let result = 0;
    let shift = 0;
    let cur = pos;
    while (cur < buf.length && shift < 35) {
        const byte = buf[cur++];
        result |= (byte & 0x7f) << shift;
        if ((byte & 0x80) === 0) return { value: result >>> 0, next: cur };
        shift += 7;
    }
    return null;
}

const WASM_SECTIONS = new Map([
    [0, 'custom'], [1, 'type'], [2, 'import'], [3, 'function'], [4, 'table'],
    [5, 'memory'], [6, 'global'], [7, 'export'], [8, 'start'], [9, 'element'],
    [10, 'code'], [11, 'data'], [12, 'datacount'],
]);

const WASM_EXPORT_KINDS = ['func', 'table', 'memory', 'global'];

function skipWasmImportDesc(buf, pos, kind) {
    if (kind === 0) { // typeidx
        return readLeb128U32(buf, pos)?.next ?? null;
    }
    if (kind === 1) { // tabletype: reftype + limits
        if (pos >= buf.length) return null;
        const flags = readLeb128U32(buf, pos + 1);
        if (!flags) return null;
        const min = readLeb128U32(buf, flags.next);
        if (!min) return null;
        return (flags.value & 1) ? (readLeb128U32(buf, min.next)?.next ?? null) : min.next;
    }
    if (kind === 2) { // memtype: limits
        const flags = readLeb128U32(buf, pos);
        if (!flags) return null;
        const min = readLeb128U32(buf, flags.next);
        if (!min) return null;
        return (flags.value & 1) ? (readLeb128U32(buf, min.next)?.next ?? null) : min.next;
    }
    if (kind === 3) { // globaltype: valtype + mut
        return pos + 2 <= buf.length ? pos + 2 : null;
    }
    return null;
}

function parseWasm(fd, fileSize, head) {
    if (head.length < 8 || u32le(head, 0) !== 0x6d736100) return null;
    const version = u32le(head, 4) ?? 1;
    const sections = [];
    const exports = [];
    const importMap = new Map();

    let offset = 8;
    while (offset < fileSize && sections.length < 64) {
        const hdr = readSlice(fd, fileSize, offset, 16);
        if (!hdr.length) break;
        const id = hdr[0];
        const sz = readLeb128U32(hdr, 1);
        if (!sz) break;
        const payloadOff = offset + sz.next;
        const payloadLen = sz.value;
        let secName = WASM_SECTIONS.get(id) || `sec_${id}`;

        if (id === 0 && payloadLen > 0) {
            const cBuf = readSlice(fd, fileSize, payloadOff, Math.min(128, payloadLen));
            const nLen = readLeb128U32(cBuf, 0);
            if (nLen && nLen.next + nLen.value <= cBuf.length) {
                secName = `custom:${cBuf.toString('utf8', nLen.next, nLen.next + nLen.value)}`;
            }
        } else if (id === 2 && payloadLen > 0) {
            const iBuf = readSlice(fd, fileSize, payloadOff, Math.min(262144, payloadLen));
            const cnt = readLeb128U32(iBuf, 0);
            if (cnt) {
                let p = cnt.next;
                for (let i = 0; i < Math.min(256, cnt.value) && p < iBuf.length; i++) {
                    const modLen = readLeb128U32(iBuf, p);
                    if (!modLen || modLen.next + modLen.value > iBuf.length) break;
                    const modName = iBuf.toString('utf8', modLen.next, modLen.next + modLen.value);
                    p = modLen.next + modLen.value;
                    const fldLen = readLeb128U32(iBuf, p);
                    if (!fldLen || fldLen.next + fldLen.value > iBuf.length) break;
                    const fldName = iBuf.toString('utf8', fldLen.next, fldLen.next + fldLen.value);
                    p = fldLen.next + fldLen.value;
                    if (p >= iBuf.length) break;
                    const kind = iBuf[p++];
                    const nextP = skipWasmImportDesc(iBuf, p, kind);
                    if (nextP === null) break;
                    p = nextP;
                    if (!importMap.has(modName)) importMap.set(modName, []);
                    const list = importMap.get(modName);
                    if (list.length < 128) list.push(`${fldName} (${WASM_EXPORT_KINDS[kind] || kind})`);
                }
            }
        } else if (id === 7 && payloadLen > 0) {
            const eBuf = readSlice(fd, fileSize, payloadOff, Math.min(262144, payloadLen));
            const cnt = readLeb128U32(eBuf, 0);
            if (cnt) {
                let p = cnt.next;
                for (let i = 0; i < Math.min(256, cnt.value) && p < eBuf.length; i++) {
                    const nLen = readLeb128U32(eBuf, p);
                    if (!nLen || nLen.next + nLen.value >= eBuf.length) break;
                    const name = eBuf.toString('utf8', nLen.next, nLen.next + nLen.value);
                    p = nLen.next + nLen.value;
                    const kind = eBuf[p++];
                    const idx = readLeb128U32(eBuf, p);
                    if (!idx) break;
                    p = idx.next;
                    exports.push({ name, address: `#${idx.value}`, kind: WASM_EXPORT_KINDS[kind] || `kind_${kind}` });
                }
            }
        }

        sections.push({
            name: secName,
            virtualAddress: payloadOff,
            addressHex: formatHex(payloadOff),
            virtualSize: payloadLen,
            rawPtr: payloadOff,
            rawSize: payloadLen,
            perms: '',
        });
        offset = payloadOff + payloadLen;
    }

    const imports = [...importMap.entries()].map(([library, functions]) => ({ library, functions }));
    return {
        format: 'wasm',
        formatLabel: `WebAssembly Binary Module (v${version})`,
        architecture: 'wasm32',
        bits: 32,
        sections,
        exports,
        imports,
    };
}

function parseZipContainer(fd, fileSize) {
    if (fileSize < 22) return null;
    const tailLen = Math.min(fileSize, 65557);
    const tail = readSlice(fd, fileSize, fileSize - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
        if (u32le(tail, i) === 0x06054b50) {
            eocd = i;
            break;
        }
    }
    if (eocd < 0) return null;
    const totalEntries = u16le(tail, eocd + 10) ?? 0;
    const cdSize = u32le(tail, eocd + 12) ?? 0;
    const cdOffset = u32le(tail, eocd + 16) ?? 0;
    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || cdOffset + cdSize > fileSize) {
        return {
            format: 'zip',
            formatLabel: 'ZIP64 Container Archive',
            architecture: 'container',
            bits: 0,
            zip: { totalEntries, totalUncompressed: 0, totalCompressed: 0, nativeEntries: [], notableEntries: [] },
            sections: [],
            exports: [],
            imports: [],
        };
    }

    const cd = readSlice(fd, fileSize, cdOffset, Math.min(cdSize, 2 * 1024 * 1024));
    let pos = 0;
    let count = 0;
    let totalUncompressed = 0;
    let totalCompressed = 0;
    let hasAndroidManifest = false;
    let hasDex = false;
    let hasJarManifest = false;
    let hasAppxManifest = false;
    let hasIosPayload = false;
    const nativeEntries = [];
    const notableEntries = [];

    while (pos + 46 <= cd.length && count < 25000) {
        if (u32le(cd, pos) !== 0x02014b50) break;
        const compSize = u32le(cd, pos + 20) ?? 0;
        const uncompSize = u32le(cd, pos + 24) ?? 0;
        const nameLen = u16le(cd, pos + 28) ?? 0;
        const extraLen = u16le(cd, pos + 30) ?? 0;
        const commentLen = u16le(cd, pos + 32) ?? 0;
        if (pos + 46 + nameLen > cd.length) break;
        const name = cd.toString('utf8', pos + 46, pos + 46 + nameLen);
        pos += 46 + nameLen + extraLen + commentLen;
        count++;
        totalCompressed += compSize;
        totalUncompressed += uncompSize;

        if (name === 'AndroidManifest.xml') hasAndroidManifest = true;
        if (/^classes\d*\.dex$/i.test(name)) hasDex = true;
        if (name === 'META-INF/MANIFEST.MF') hasJarManifest = true;
        if (name === 'AppxManifest.xml') hasAppxManifest = true;
        if (name.startsWith('Payload/') && name.includes('.app/')) hasIosPayload = true;

        if (/\.(?:so|dll|dylib|exe|dex|wasm|node)$/i.test(name) && nativeEntries.length < 28) {
            nativeEntries.push(`${name} (${formatBytes(uncompSize)})`);
        } else if (!name.endsWith('/') && notableEntries.length < 28) {
            notableEntries.push(`${name} (${formatBytes(uncompSize)})`);
        }
    }

    const subtype = (hasAndroidManifest || hasDex) ? 'apk'
        : hasIosPayload ? 'ipa'
            : hasAppxManifest ? 'msix'
                : hasJarManifest ? 'jar' : 'zip';
    const labelMap = {
        apk: 'Android Package (APK)',
        ipa: 'Apple iOS App Package (IPA)',
        msix: 'Windows App Package (MSIX/AppX)',
        jar: 'Java Archive (JAR)',
        zip: 'ZIP Archive',
    };
    return {
        format: subtype,
        formatLabel: labelMap[subtype],
        architecture: 'container',
        bits: 0,
        zip: { totalEntries: Math.max(totalEntries, count), totalUncompressed, totalCompressed, nativeEntries, notableEntries },
        sections: [],
        exports: [],
        imports: [],
    };
}

function parseMinidump(fd, fileSize, head) {
    if (head.length < 32 || u32le(head, 0) !== 0x504d444d) return null; // 'MDMP'
    const version = u16le(head, 4) ?? 0;
    const streamCount = Math.min(128, u32le(head, 8) ?? 0);
    const streamDirRva = u32le(head, 12) ?? 0;
    const timestamp = u32le(head, 20) ?? 0;

    const streamNames = new Map([
        [3, 'ThreadList'], [4, 'ModuleList'], [5, 'MemoryList'], [6, 'Exception'],
        [7, 'SystemInfo'], [8, 'ThreadExList'], [9, 'Memory64List'], [11, 'HandleData'],
        [15, 'MiscInfo'], [16, 'MemoryInfoList'], [17, 'ThreadInfoList'],
    ]);
    const streams = [];
    let cpuArch = 'unknown';
    const modules = [];

    if (streamDirRva > 0 && streamCount > 0) {
        const dirBuf = readSlice(fd, fileSize, streamDirRva, streamCount * 12);
        for (let i = 0; i < streamCount && i * 12 + 12 <= dirBuf.length; i++) {
            const stType = u32le(dirBuf, i * 12) ?? 0;
            const stSize = u32le(dirBuf, i * 12 + 4) ?? 0;
            const stRva = u32le(dirBuf, i * 12 + 8) ?? 0;
            if (!stType) continue;
            streams.push(`${streamNames.get(stType) || `Stream#${stType}`} (${formatBytes(stSize)})`);
            if (stType === 7 && stSize >= 24) { // SystemInfoStream
                const sys = readSlice(fd, fileSize, stRva, 24);
                const archCode = u16le(sys, 0);
                cpuArch = archCode === 9 ? 'x86_64' : archCode === 0 ? 'x86' : archCode === 12 ? 'arm64' : archCode === 5 ? 'arm' : `arch_${archCode}`;
            } else if (stType === 4 && stSize >= 4) { // ModuleListStream
                const modHead = readSlice(fd, fileSize, stRva, Math.min(stSize, 4 + 108 * 24));
                const modCount = Math.min(24, u32le(modHead, 0) ?? 0);
                for (let m = 0; m < modCount && 4 + (m + 1) * 108 <= modHead.length; m++) {
                    const baseOfImage = u64le(modHead, 4 + m * 108) ?? 0n;
                    const sizeOfImage = u32le(modHead, 4 + m * 108 + 8) ?? 0;
                    const nameRva = u32le(modHead, 4 + m * 108 + 20) ?? 0;
                    if (nameRva > 0 && nameRva + 4 < fileSize) {
                        const nBuf = readSlice(fd, fileSize, nameRva, 260);
                        const byteLen = Math.min(252, u32le(nBuf, 0) ?? 0);
                        const modName = nBuf.toString('utf16le', 4, 4 + byteLen);
                        if (modName) modules.push(`${basename(modName)} @ ${formatHex(baseOfImage)} (${formatBytes(sizeOfImage)})`);
                    }
                }
            }
        }
    }

    return {
        format: 'minidump',
        formatLabel: `Windows Minidump (MDMP v${version})`,
        architecture: cpuArch,
        bits: cpuArch === 'x86_64' || cpuArch === 'arm64' ? 64 : 32,
        timestamp: timestamp ? new Date(timestamp * 1000).toISOString().slice(0, 19) + 'Z' : '',
        minidump: { streams, modules },
        sections: [],
        exports: [],
        imports: [],
    };
}

function parseSpecialtyHeader(head, ext) {
    if (head.length >= 24 && u32le(head, 0) === 0x46554747) { // 'GGUF'
        const version = u32le(head, 4) ?? 0;
        const tensorCount = u64le(head, 8) ?? 0n;
        const kvCount = u64le(head, 16) ?? 0n;
        return {
            format: 'gguf',
            formatLabel: `GGUF Model v${version} (тензоров: ${tensorCount}, мета-ключей: ${kvCount})`,
            architecture: 'llm-weights',
            bits: 0,
            sections: [],
            exports: [],
            imports: [],
        };
    }
    if (head.length >= 16 && head.toString('ascii', 0, 15) === 'SQLite format 3') {
        return {
            format: 'sqlite',
            formatLabel: 'SQLite 3 Database',
            architecture: 'data',
            bits: 0,
            sections: [],
            exports: [],
            imports: [],
        };
    }
    if (head.length >= 12 && head.toString('ascii', 0, 4) === 'FOR1' && head.toString('ascii', 8, 12) === 'BEAM') {
        return {
            format: 'beam',
            formatLabel: 'Erlang BEAM Bytecode Module',
            architecture: 'beam-vm',
            bits: 0,
            sections: [],
            exports: [],
            imports: [],
        };
    }
    if (ext === '.pyc' && head.length >= 16 && head[2] === 0x0d && head[3] === 0x0a) {
        return {
            format: 'pyc',
            formatLabel: `CPython Bytecode (.pyc, magic ${u16le(head, 0)})`,
            architecture: 'cpython-vm',
            bits: 0,
            sections: [],
            exports: [],
            imports: [],
        };
    }
    if (ext === '.safetensors' && head.length >= 16) {
        const hdrLen = Number(u64le(head, 0) ?? 0n);
        if (hdrLen > 2 && hdrLen < 100 * 1024 * 1024 && head[8] === 0x7b) {
            return {
                format: 'safetensors',
                formatLabel: `Safetensors Model (JSON-заголовок ${formatBytes(hdrLen)})`,
                architecture: 'llm-weights',
                bits: 0,
                sections: [],
                exports: [],
                imports: [],
            };
        }
    }
    return null;
}

// ─── Извлечение информативных строк (ASCII + UTF-16LE с привязкой к секциям) ──

const BORING_STRING_RE = /^(?:[0-9a-fA-F]{16,}|[A-Za-z0-9+/]{32,}={0,2}|(.)\1{5,}|[\s._=-]+|\.?AV[A-Za-z0-9_@]+@@|PAD(?:PAD)+)$/;
const INTERESTING_STRING_RE = /(?:https?:\/\/|[A-Za-z]:\\|\/(?:usr|etc|lib|proc|dev|app)\/|\.(?:dll|exe|so|dylib|pdb|json|js|rs|cpp|c|py|go)\b|error|fail|panic|assert|invalid|token|key|version|usage|config|init|load|open|socket|pipe|%[sdx])/i;

function mapOffsetToSection(fileOffset, info) {
    if (!info?.sections?.length) return { section: '', address: formatHex(fileOffset) };
    for (const sec of info.sections) {
        if (sec.rawSize > 0 && fileOffset >= sec.rawPtr && fileOffset < sec.rawPtr + sec.rawSize) {
            const delta = fileOffset - sec.rawPtr;
            const va = info.imageBaseBig !== undefined
                ? formatHex(info.imageBaseBig + BigInt(sec.virtualAddress + delta))
                : formatHex(sec.virtualAddress + delta);
            return { section: sec.name, address: va };
        }
    }
    return { section: '', address: formatHex(fileOffset) };
}

function buildStringMatcher(filterText) {
    if (!filterText) return null;
    const trimmed = filterText.trim();
    if (!trimmed) return null;
    const rxMatch = /^\/(.+)\/([gimsuy]*)$/.exec(trimmed);
    if (rxMatch && rxMatch[1].length <= 256) {
        try {
            const flags = rxMatch[2].replace(/[gy]/g, '') || 'i';
            const re = new RegExp(rxMatch[1], flags);
            return s => re.test(s);
        } catch {}
    }
    const lower = trimmed.toLowerCase();
    return s => s.toLowerCase().includes(lower);
}

export function extractBinaryStrings(fd, fileSize, info, { filter = '', maxItems = 48, minLen = 5 } = {}) {
    const matcher = buildStringMatcher(filter);
    const regions = [];

    // В PE/ELF сначала сканируем секции данных (.rdata, .rodata, .data), чтобы не забивать выдачу прологами кода.
    if (info?.sections?.length) {
        const dataSecs = info.sections.filter(s => s.rawSize > 0 && !s.perms?.includes('X') &&
            !/^\.(?:reloc|pdata|eh_frame|gcc_except_table|symtab|dynsym)$/i.test(s.name));
        let budget = 2 * 1024 * 1024;
        for (const sec of dataSecs) {
            if (budget <= 0) break;
            const len = Math.min(sec.rawSize, budget);
            regions.push({ offset: sec.rawPtr, length: len });
            budget -= len;
        }
    }
    if (!regions.length) {
        regions.push({ offset: 0, length: Math.min(fileSize, 2 * 1024 * 1024) });
    }

    const candidates = [];
    const seen = new Set();

    const pushCandidate = (rawStr, fileOff, encoding) => {
        const text = rawStr.trim();
        if (text.length < minLen) return;
        if (!matcher && BORING_STRING_RE.test(text)) return;
        if (matcher && !matcher(text)) return;
        const clipped = text.length > 180 ? text.slice(0, 179) + '…' : text;
        if (seen.has(clipped)) return;
        seen.add(clipped);
        let score = INTERESTING_STRING_RE.test(clipped) ? 40 : 10;
        if (/[A-Za-zА-Яа-яЁё]{3}/.test(clipped)) score += 10;
        if (encoding === 'utf16le') score += 5;
        const mapped = mapOffsetToSection(fileOff, info);
        candidates.push({ text: clipped, offset: fileOff, section: mapped.section, address: mapped.address, encoding, score });
    };

    for (const reg of regions) {
        if (candidates.length >= (matcher ? maxItems * 3 : 800)) break;
        const buf = readSlice(fd, fileSize, reg.offset, reg.length);

        // 1. ASCII / UTF-8 печатные последовательности
        let start = -1;
        for (let i = 0; i <= buf.length; i++) {
            const b = i < buf.length ? buf[i] : 0;
            const printable = (b >= 0x20 && b <= 0x7e) || b === 0x09;
            if (printable) {
                if (start < 0) start = i;
            } else if (start >= 0) {
                if (i - start >= minLen) {
                    pushCandidate(buf.toString('utf8', start, Math.min(i, start + 220)), reg.offset + start, 'ascii');
                }
                start = -1;
            }
        }

        // 2. UTF-16LE печатные последовательности (типичны для Windows PE / .NET)
        let uStart = -1;
        let uChars = 0;
        for (let i = 0; i + 1 < buf.length; i += 2) {
            const lo = buf[i];
            const hi = buf[i + 1];
            const okChar = (hi === 0 && lo >= 0x20 && lo <= 0x7e) || (hi === 0x04 && lo >= 0x10 && lo <= 0x4f);
            if (okChar) {
                if (uStart < 0) { uStart = i; uChars = 0; }
                uChars++;
            } else if (uStart >= 0) {
                if (uChars >= minLen) {
                    const end = Math.min(i, uStart + 440);
                    pushCandidate(buf.toString('utf16le', uStart, end), reg.offset + uStart, 'utf16le');
                }
                uStart = -1;
                uChars = 0;
            }
        }
    }

    if (!matcher) {
        candidates.sort((a, b) => b.score - a.score || a.offset - b.offset);
    }
    return candidates.slice(0, maxItems);
}

export function parseBinaryFile(fullPath, { includeStrings = true, stringFilter = '', maxStrings = 24 } = {}) {
    let fd;
    try {
        fd = openSync(fullPath, 'r');
        const st = fstatSync(fd);
        if (!st.isFile()) return { error: `Путь не является обычным файлом: ${fullPath}` };
        const fileSize = st.size;
        const { sha256, partial } = computeBoundedSha256(fd, fileSize);
        const head = readSlice(fd, fileSize, 0, Math.min(fileSize, 65536));
        const ext = extname(fullPath).toLowerCase();

        let info = null;
        if (head.length >= 2 && head[0] === 0x4d && head[1] === 0x5a) {
            info = parsePe(fd, fileSize, head);
        }
        if (!info && head.length >= 4 && head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46) {
            info = parseElf(fd, fileSize, head);
        }
        if (!info) info = parseMachO(fd, fileSize, head);
        if (!info) info = parseAsar(fd, fileSize, head);
        if (!info) info = parseWasm(fd, fileSize, head);
        if (!info) info = parseMinidump(fd, fileSize, head);
        if (!info && ((head.length >= 4 && u32le(head, 0) === 0x04034b50) || ['.zip', '.jar', '.apk', '.aab', '.ipa', '.msix', '.whl', '.nupkg'].includes(ext))) {
            info = parseZipContainer(fd, fileSize);
        }
        if (!info) info = parseSpecialtyHeader(head, ext);
        if (!info) {
            info = {
                format: 'unknown',
                formatLabel: `Неизвестный бинарный формат (magic ${head.subarray(0, 8).toString('hex') || 'пусто'})`,
                architecture: 'unknown',
                bits: 0,
                sections: [],
                exports: [],
                imports: [],
            };
        }

        const strings = includeStrings && !['zip', 'jar', 'apk', 'ipa', 'msix', 'asar'].includes(info.format)
            ? extractBinaryStrings(fd, fileSize, info, { filter: stringFilter, maxItems: maxStrings })
            : (includeStrings && stringFilter
                ? extractBinaryStrings(fd, fileSize, info, { filter: stringFilter, maxItems: maxStrings })
                : []);

        return {
            path: fullPath,
            name: basename(fullPath),
            size: fileSize,
            sha256,
            sha256Partial: partial,
            ...info,
            strings,
        };
    } finally {
        if (fd !== undefined) {
            try { closeSync(fd); } catch {}
        }
    }
}

// ─── Обнаружение и безопасный запуск CLI rea (без shell-инъекций) ─────────────

let cachedReaLauncher;

export function resolveReaCli(override) {
    const explicit = override !== undefined ? override : process.env.GLIMMER_REA_CLI;
    if (explicit !== undefined) {
        if (!explicit || explicit === 'none' || explicit === 'disabled') return null;
        if (typeof explicit === 'object' && typeof explicit.command === 'string') return explicit;
        if (typeof explicit === 'string') {
            if (!existsSync(explicit)) return null;
            if (/\.[cm]?js$/i.test(explicit)) return { command: process.execPath, prefixArgs: [explicit], display: explicit };
            return { command: explicit, prefixArgs: [], display: explicit };
        }
    }

    if (cachedReaLauncher !== undefined) return cachedReaLauncher;

    const scriptCandidates = [];
    if (process.platform === 'win32' && process.env.APPDATA) {
        scriptCandidates.push(join(process.env.APPDATA, 'npm', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'));
    }
    const pathEntries = (process.env.PATH || '').split(delimiter).filter(Boolean);
    for (const dir of pathEntries) {
        scriptCandidates.push(
            join(dir, 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
            join(dirname(dir), 'lib', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'),
        );
    }
    for (const scriptPath of scriptCandidates) {
        if (existsSync(scriptPath)) {
            cachedReaLauncher = { command: process.execPath, prefixArgs: [scriptPath], display: scriptPath };
            return cachedReaLauncher;
        }
    }

    for (const dir of pathEntries) {
        if (process.platform === 'win32') {
            const cmdPath = join(dir, 'rea.cmd');
            if (existsSync(cmdPath)) {
                try {
                    const raw = readFileSync(cmdPath, 'utf8');
                    const relMatch = /"%~dp0\\([^"\r\n]+rea\.mjs)"/i.exec(raw);
                    if (relMatch) {
                        const resolvedScript = resolve(dir, relMatch[1]);
                        if (existsSync(resolvedScript)) {
                            cachedReaLauncher = { command: process.execPath, prefixArgs: [resolvedScript], display: resolvedScript };
                            return cachedReaLauncher;
                        }
                    }
                } catch {}
            }
            const exePath = join(dir, 'rea.exe');
            if (existsSync(exePath)) {
                cachedReaLauncher = { command: exePath, prefixArgs: [], display: exePath };
                return cachedReaLauncher;
            }
        } else {
            const binPath = join(dir, 'rea');
            if (existsSync(binPath)) {
                cachedReaLauncher = { command: binPath, prefixArgs: [], display: binPath };
                return cachedReaLauncher;
            }
        }
    }

    cachedReaLauncher = null;
    return null;
}

export function clearReaCache() {
    cachedReaLauncher = undefined;
}

function parseReaJsonPayload(stdout, stderr) {
    for (const raw of [stdout, stderr]) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const lines = raw.trim().split(/\r?\n/);
        for (let i = lines.length - 1; i >= 0; i--) {
            const line = lines[i].trim();
            if (!line.startsWith('{') || line.startsWith('{"rea_progress"')) continue;
            try {
                return JSON.parse(line);
            } catch {}
        }
        try {
            const parsed = JSON.parse(raw);
            if (!parsed?.rea_progress) return parsed;
        } catch {}
    }
    return null;
}

function formatReaFailure(err, parsed, timeoutMs) {
    if (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') {
        return 'Запрос к REA отменён.';
    }
    if (err?.killed && !parsed) {
        return `Превышен лимит ожидания REA (${Math.round(timeoutMs / 1000)} с). На крупном бинарнике сузь запрос или запусти rea из терминала с увеличенным REA_GHIDRA_STARTUP_TIMEOUT_MS.`;
    }
    if (parsed && typeof parsed === 'object') {
        const issues = Array.isArray(parsed.details?.issues)
            ? parsed.details.issues.map(x => x?.message).filter(Boolean).join('; ')
            : '';
        const msg = [parsed.code && `[${parsed.code}]`, parsed.message, issues].filter(Boolean).join(' ');
        if (msg) return msg;
    }
    const stderrClean = String(err?.stderr ?? '')
        .split(/\r?\n/)
        .filter(l => l.trim() && !l.trim().startsWith('{"rea_progress"'))
        .slice(-3)
        .join(' | ')
        .trim();
    return stderrClean || err?.message || 'Неизвестная ошибка запуска REA CLI.';
}

export function runReaCli(launcher, args, { timeoutMs = FAST_REA_TIMEOUT_MS, signal } = {}) {
    return new Promise(resolvePromise => {
        if (!launcher) {
            resolvePromise({ ok: false, error: 'REA CLI не установлен.' });
            return;
        }
        const fullArgs = [...(launcher.prefixArgs || []), ...args, '--format', 'json'];
        execFile(
            launcher.command,
            fullArgs,
            {
                timeout: timeoutMs,
                maxBuffer: 16 * 1024 * 1024,
                windowsHide: true,
                encoding: 'utf8',
                signal,
            },
            (err, stdout, stderr) => {
                const parsed = parseReaJsonPayload(stdout, stderr);
                if (!err && parsed && !parsed.code) {
                    resolvePromise({ ok: true, data: parsed });
                    return;
                }
                if (parsed && parsed.evidence_id && parsed.normalized_result !== undefined) {
                    resolvePromise({ ok: true, data: parsed });
                    return;
                }
                resolvePromise({ ok: false, error: formatReaFailure(err, parsed, timeoutMs), data: parsed });
            },
        );
    });
}

// ─── Выжимка ответов REA без JSON-мусора и p-code простыней ───────────────────

function formatManagedMethodSig(m) {
    const sig = m?.signature;
    const params = Array.isArray(sig?.parameter_types) ? sig.parameter_types.join(', ') : '';
    const ret = sig?.return_type || 'void';
    const owner = m?.declaring_type ? `${m.declaring_type}.` : '';
    return `${owner}${m?.name || '?'}(${params}) -> ${ret}`;
}

function summarizeReaManaged(artifactEv, membersEv, filter = '') {
    const lines = [];
    const art = artifactEv?.normalized_result;
    const mem = membersEv?.normalized_result;
    if (art) {
        const asm = art.assembly ? `${art.assembly.name} v${art.assembly.version}` : '';
        const mvid = art.module?.mvid ? `, MVID ${art.module.mvid}` : '';
        const refs = Array.isArray(art.references) ? art.references.slice(0, 12).map(r => `${r.name} (${r.version})`).join(', ') : '';
        lines.push(`REA .NET (${artifactEv.evidence_id}): ${asm || 'CLI'}${mvid}`);
        if (refs) lines.push(`  Сборки-зависимости: ${refs}`);
    }
    if (mem) {
        const matcher = buildStringMatcher(filter);
        const methods = Array.isArray(mem.methods) ? mem.methods : [];
        const matched = matcher
            ? methods.filter(m => matcher(formatManagedMethodSig(m)) || matcher(String(m.token ?? '')))
            : methods;
        lines.push(`  Методы CIL (${matched.length} из ${methods.length}):`);
        for (const m of matched.slice(0, 45)) {
            const ilBytes = m.body?.il_size ?? 0;
            const rva = m.rva ? formatHex(m.rva) : '0x0';
            lines.push(`    ${m.token} [RVA ${rva}, IL ${ilBytes} Б] ${formatManagedMethodSig(m)}`);
        }
        if (matched.length > 45) lines.push(`    … и ещё ${matched.length - 45} методов (уточни target)`);
        const userStrings = Array.isArray(mem.user_strings?.literals) ? mem.user_strings.literals : [];
        const matchedStrings = matcher ? userStrings.filter(s => matcher(String(s.value ?? ''))) : userStrings;
        if (matchedStrings.length) {
            lines.push(`  Строки #US ldstr (${Math.min(20, matchedStrings.length)} из ${userStrings.length}):`);
            for (const s of matchedStrings.slice(0, 20)) {
                lines.push(`    ${s.token}: ${JSON.stringify(String(s.value).slice(0, 140))}`);
            }
        }
    }
    return lines;
}

function summarizeReaManagedDecompile(membersEv, target) {
    const mem = membersEv?.normalized_result;
    if (!mem || !Array.isArray(mem.methods)) return ['Не удалось прочитать метаданные методов .NET.'];
    const needle = target.trim().toLowerCase();
    const matches = mem.methods.filter(m => {
        const full = `${m.declaring_type || ''}.${m.name || ''}`.toLowerCase();
        const name = String(m.name || '').toLowerCase();
        const tok = String(m.token || '').toLowerCase();
        const rvaHex = m.rva ? formatHex(m.rva).toLowerCase() : '';
        return name === needle || full === needle || tok === needle || rvaHex === needle || full.includes(needle);
    });
    if (!matches.length) {
        return [`Метод «${target}» не найден в сборке .NET (всего методов: ${mem.methods.length}). Вызови action="symbols" для списка.`];
    }
    const lines = [
        `REA .NET CIL-разбор (${membersEv.evidence_id}) — совпадений: ${matches.length} (показаны первые ${Math.min(3, matches.length)})`,
        'Примечание: для IL-only .NET показаны декодированные CIL-инструкции и граф вызовов без загрузки CLR.',
    ];
    const edges = Array.isArray(mem.call_edges) ? mem.call_edges : [];
    const strMap = new Map((mem.user_strings?.literals ?? []).map(s => [s.token, s.value]));

    for (const m of matches.slice(0, 3)) {
        lines.push('', `── ${formatManagedMethodSig(m)} [token ${m.token}, RVA ${formatHex(m.rva ?? 0)}, IL ${m.body?.il_size ?? 0} Б] ──`);
        const anchors = Array.isArray(m.body?.anchors) ? m.body.anchors : [];
        for (const a of anchors.slice(0, 140)) {
            const off = 'IL_' + a.il_offset.toString(16).padStart(4, '0');
            let opText = a.operand !== null && a.operand !== undefined ? String(a.operand) : '';
            if (a.operand_kind === 'string' && strMap.has(opText)) {
                opText += ` (${JSON.stringify(String(strMap.get(opText)).slice(0, 96))})`;
            } else if (a.operand_kind === 'method') {
                const edge = edges.find(e => e.caller_token === m.token && e.il_offset === a.il_offset);
                if (edge) opText += ` (${edge.target_declaring_type ? edge.target_declaring_type + '.' : ''}${edge.target_name})`;
            }
            lines.push(`  ${off}: ${a.opcode}${opText ? ' ' + opText : ''}`);
        }
        if (anchors.length > 140) lines.push(`  … ещё ${anchors.length - 140} CIL-инструкций`);
    }
    return lines;
}

function summarizeReaFunctionDossier(ev) {
    const res = ev?.normalized_result;
    if (!res || typeof res !== 'object') return ['Пустой ответ декомпилятора REA.'];
    const proc = res.procedure || {};
    const api = res.native_api || {};
    const lines = [];
    const prov = ev.provider?.name ? `${ev.provider.name}${ev.provider.version ? ' ' + ev.provider.version : ''}` : 'REA';
    lines.push(`Функция: ${proc.name || '?'} @ ${proc.address || '?'} [${prov}, ${ev.evidence_id}]`);
    if (proc.signature) lines.push(`Сигнатура: ${proc.signature}`);
    const bodyBytes = proc.body?.total_bytes;
    const ranges = Array.isArray(proc.body?.ranges)
        ? proc.body.ranges.map(r => `${r.start}..${r.end}`).join(', ')
        : '';
    if (bodyBytes || ranges) {
        lines.push(`Тело: ${bodyBytes ? `${bodyBytes} Б` : ''}${ranges ? ` (${ranges})` : ''}${proc.classification?.thunk ? ' [thunk]' : ''}`);
    }
    if (Array.isArray(api.parameters) && api.parameters.length) {
        const pList = api.parameters.slice(0, 10).map(p => `${p.name || '?'} (${p.data_type || '?'}${p.storage ? ' @ ' + p.storage : ''})`).join(', ');
        const ret = api.return_type ? ` -> ${api.return_type.data_type || '?'}${api.return_type.storage ? ' @ ' + api.return_type.storage : ''}` : '';
        lines.push(`ABI (${api.calling_convention || 'auto'}): (${pList})${ret}`);
    }

    const fmtRefList = (arr, key = 'name') => arr.slice(0, 12).map(item => {
        if (typeof item === 'string') return item;
        const p = item?.source_procedure || item?.target_procedure || item;
        const nm = p?.[key] || p?.name || p?.value || '';
        const addr = p?.address || item?.source_address || item?.target_address || '';
        return nm && addr ? `${nm} (${addr})` : (nm || addr);
    }).filter(Boolean);

    if (Array.isArray(res.callers) && res.callers.length) {
        lines.push(`Вызывается из (${res.callers.length}): ${fmtRefList(res.callers).join(', ')}`);
    } else if (Array.isArray(res.incoming_references) && res.incoming_references.length) {
        lines.push(`Входящие ссылки (${res.incoming_references.length}): ${fmtRefList(res.incoming_references).join(', ')}`);
    }
    if (Array.isArray(res.callees) && res.callees.length) {
        lines.push(`Вызывает (${res.callees.length}): ${fmtRefList(res.callees).join(', ')}`);
    }
    if (Array.isArray(res.referenced_strings) && res.referenced_strings.length) {
        const strs = res.referenced_strings.slice(0, 10).map(s => {
            const val = typeof s === 'string' ? s : (s?.value ?? '');
            const addr = s?.address ? `${s.address}: ` : '';
            return `${addr}${JSON.stringify(String(val).slice(0, 80))}`;
        });
        lines.push(`Строки в функции (${res.referenced_strings.length}): ${strs.join('; ')}`);
    }

    const pseudo = typeof res.pseudocode === 'string' ? res.pseudocode.replace(/\r\n/g, '\n').trim() : '';
    if (pseudo) {
        lines.push('', '── Псевдокод (реконструкция декомпилятора, не исходник) ──');
        for (const pLine of pseudo.split('\n')) lines.push(pLine);
    } else {
        lines.push('', 'Псевдокод недоступен (внешний символ или функция без тела).');
    }

    const asm = Array.isArray(res.assembly) ? res.assembly : [];
    if (asm.length && (!pseudo || asm.length <= 40)) {
        lines.push('', `── Инструкции (${asm.length}) ──`);
        for (const aLine of asm.slice(0, 60)) lines.push('  ' + aLine);
    }
    return lines;
}

function summarizeReaAsar(ev) {
    const res = ev?.normalized_result;
    if (!res) return [];
    const lines = [`REA Electron/JS граф (${ev.evidence_id}):`];
    const st = res.statistics;
    if (st) {
        lines.push(`  Разобрано JS-файлов: ${st.parsed_javascript_files ?? 0} (релевантных файлов: ${st.relevant_files ?? 0}, ошибок парсинга: ${st.parse_failures ?? 0})`);
    }
    const sum = res.summary;
    if (sum) {
        const ipc = sum.ipc || {};
        lines.push(`  Electron: окон BrowserWindow=${sum.browser_windows ?? 0}, preload=${sum.preload_entrypoints ?? 0}, contextBridge=${sum.context_bridge_apis ?? 0}, IPC-операций=${ipc.operations ?? 0} (литеральных каналов: ${ipc.literal_channels ?? 0}), нативных аддонов=${sum.native_addon_bindings ?? 0}`);
    }
    const nodes = Array.isArray(res.graph?.nodes) ? res.graph.nodes : [];
    const roles = [];
    for (const node of nodes) {
        if (['electron-main', 'electron-preload', 'electron-renderer', 'ipc-channel', 'native-addon'].includes(node?.kind)) {
            const label = node.observations?.[0]?.label || node.identity?.path || node.identity?.key || '';
            if (label && roles.length < 16) roles.push(`${node.kind}: ${label}`);
        }
    }
    if (roles.length) lines.push(`  Точки входа и границы: ${roles.join('; ')}`);
    return lines;
}

// ─── Форматирование паспорта и режимов binary_inspect ─────────────────────────

function renderPassportHeader(parsed) {
    const lines = [
        `Артефакт: ${parsed.name} (${formatBytes(parsed.size)})`,
        `Путь: ${parsed.path}`,
        `SHA-256: ${parsed.sha256 || 'пропущен (файл > 64 МБ)'}`,
        `Формат: ${parsed.formatLabel} · архитектура: ${parsed.architecture}${parsed.bits ? ` (${parsed.bits}-бит)` : ''}`,
    ];
    const details = [];
    if (parsed.imageBase) details.push(`ImageBase ${parsed.imageBase}`);
    if (parsed.entryPoint) details.push(`Entry ${parsed.entryPoint}`);
    if (parsed.subsystem) details.push(`Subsystem ${parsed.subsystem}`);
    if (parsed.interpreter) details.push(`Interp ${parsed.interpreter}`);
    if (parsed.timestamp) details.push(`Сборка ${parsed.timestamp}`);
    if (details.length) lines.push(details.join(' · '));
    if (parsed.mitigations?.length) lines.push(`Защиты/флаги: ${parsed.mitigations.join(', ')}`);
    if (parsed.pdbPath) lines.push(`PDB: ${parsed.pdbPath}`);
    return lines;
}

function renderOverviewBody(parsed) {
    const lines = [];

    if (parsed.asar) {
        const a = parsed.asar;
        lines.push('', `ASAR-инвентарь: файлов ${a.fileCount}, объём данных ${formatBytes(a.totalBytes)}${a.unpackedCount ? `, распаковано рядом (.unpacked): ${a.unpackedCount}` : ''}`);
        if (a.pkgMeta) {
            const p = a.pkgMeta;
            lines.push(`package.json: ${p.name || '?'}@${p.version || '?'} · main: ${p.main || '(не задан)'}`);
            if (p.dependencies.length) lines.push(`Зависимости: ${p.dependencies.join(', ')}`);
        }
        if (a.nativeAddons.length) lines.push(`Нативные модули (.node): ${a.nativeAddons.join(', ')}`);
        if (a.entryFiles.length) {
            lines.push('Ключевые файлы архива:');
            for (const f of a.entryFiles.slice(0, 20)) lines.push(`  ${f}`);
        }
    }

    if (parsed.zip) {
        const z = parsed.zip;
        lines.push('', `Архив: записей ${z.totalEntries}, распакованный объём ${formatBytes(z.totalUncompressed)} (сжатый ${formatBytes(z.totalCompressed)})`);
        if (z.nativeEntries.length) {
            lines.push(`Вложенные бинарные модули (${z.nativeEntries.length}):`);
            for (const item of z.nativeEntries.slice(0, 20)) lines.push(`  ${item}`);
        }
        if (z.notableEntries.length) {
            lines.push('Примеры файлов в контейнере:');
            for (const item of z.notableEntries.slice(0, 18)) lines.push(`  ${item}`);
        }
    }

    if (parsed.minidump) {
        if (parsed.minidump.streams.length) lines.push('', `Потоки Minidump: ${parsed.minidump.streams.join(', ')}`);
        if (parsed.minidump.modules.length) {
            lines.push(`Загруженные модули (${parsed.minidump.modules.length}):`);
            for (const mod of parsed.minidump.modules) lines.push(`  ${mod}`);
        }
    }

    if (parsed.sections?.length) {
        lines.push('', `Секции (${parsed.sections.length}):`);
        for (const s of parsed.sections.slice(0, 24)) {
            const addr = s.addressHex ?? (parsed.imageBaseBig !== undefined
                ? formatHex(parsed.imageBaseBig + BigInt(s.virtualAddress))
                : formatHex(s.virtualAddress));
            const perms = s.perms ? ` [${s.perms}]` : '';
            lines.push(`  ${s.name.padEnd(14)} VA ${addr}  vsize ${formatBytes(s.virtualSize)}  raw ${formatBytes(s.rawSize)}${perms}`);
        }
        if (parsed.sections.length > 24) lines.push(`  … и ещё ${parsed.sections.length - 24} секций`);
    }

    if (parsed.exports?.length) {
        const hdr = parsed.exportDllName ? ` (${parsed.exportDllName})` : '';
        lines.push('', `Экспорты${hdr} (${Math.min(32, parsed.exports.length)} из ${parsed.exports.length}):`);
        for (const e of parsed.exports.slice(0, 32)) {
            const extra = e.forwarder ? ` -> ${e.forwarder}` : e.kind ? ` [${e.kind}]` : e.ordinal ? ` (ord ${e.ordinal})` : '';
            lines.push(`  ${e.address}  ${e.name}${extra}`);
        }
        if (parsed.exports.length > 32) lines.push(`  … и ещё ${parsed.exports.length - 32} экспортов (используй action="symbols" и target)`);
    }

    if (parsed.imports?.length) {
        const totalFns = parsed.imports.reduce((acc, g) => acc + g.functions.length, 0);
        lines.push('', `Импорты (${parsed.imports.length} библиотек${totalFns ? `, ~${totalFns} функций` : ''}):`);
        for (const imp of parsed.imports.slice(0, 18)) {
            const sample = imp.functions.slice(0, 10).join(', ');
            const more = imp.functions.length > 10 ? ` … (+${imp.functions.length - 10})` : '';
            lines.push(`  ${imp.library}${sample ? ': ' + sample + more : ''}`);
        }
        if (parsed.imports.length > 18) lines.push(`  … и ещё ${parsed.imports.length - 18} библиотек`);
    }

    if (parsed.strings?.length) {
        lines.push('', `Информативные строки (${parsed.strings.length}):`);
        for (const s of parsed.strings.slice(0, 20)) {
            const loc = s.section ? `${s.section} ${s.address}` : s.address;
            const enc = s.encoding === 'utf16le' ? ' [utf16]' : '';
            lines.push(`  ${loc}${enc}: ${JSON.stringify(s.text)}`);
        }
    }

    return lines;
}

function normalizeAction(rawAction) {
    const clean = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : '';
    if (!clean || ['overview', 'summary', 'info', 'headers', 'passport'].includes(clean)) return 'overview';
    if (['symbols', 'functions', 'procedures', 'exports', 'imports'].includes(clean)) return 'symbols';
    if (['decompile', 'pseudocode', 'function', 'code'].includes(clean)) return 'decompile';
    if (['disasm', 'disassemble', 'instructions', 'asm'].includes(clean)) return 'disasm';
    if (['strings', 'text'].includes(clean)) return 'strings';
    if (['xrefs', 'references', 'refs'].includes(clean)) return 'xrefs';
    return null;
}

export async function inspectBinary(cwd, params = {}, options = {}) {
    if (typeof cwd !== 'string' || !cwd) throw Error('Не задан рабочий каталог проекта.');
    const rawPath = typeof params?.path === 'string' ? params.path.trim() : '';
    if (!rawPath) throw Error('Укажи путь к бинарному файлу в поле path.');

    const action = normalizeAction(params?.action);
    if (!action) {
        return `Неизвестный режим action="${params.action}". Допустимые режимы: "overview", "symbols", "decompile", "disasm", "strings", "xrefs".`;
    }
    const target = typeof params?.target === 'string' ? params.target.trim() : '';
    const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;

    const fullPath = resolve(cwd, rawPath);
    let st;
    try {
        st = statSync(fullPath);
    } catch {
        return `Файл не найден: ${rawPath}`;
    }
    if (st.isDirectory()) {
        return `Путь указывает на каталог, а не на бинарный артефакт: ${rawPath}. Укажи конкретный файл (.exe, .dll, .so, .asar, .apk, .wasm и т. п.) или используй repo_map.`;
    }

    if (['decompile', 'disasm', 'xrefs'].includes(action) && !target) {
        return `Для режима "${action}" обязательно укажи имя функции/символа или адрес 0x... в поле target. Сначала вызови binary_inspect с action="overview" или action="symbols".`;
    }

    const launcher = resolveReaCli(options.reaCli);
    const fastTimeout = options.fastTimeoutMs ?? FAST_REA_TIMEOUT_MS;
    const deepTimeout = options.ghidraTimeoutMs ?? DEEP_REA_TIMEOUT_MS;
    const signal = options.signal;

    // 1. Режим поиска строк — мгновенный встроенный сканер + #US строки .NET
    if (action === 'strings') {
        const parsed = parseBinaryFile(fullPath, { includeStrings: true, stringFilter: target, maxStrings: 80 });
        if (parsed.error) return parsed.error;
        const lines = [
            `Строки артефакта: ${parsed.name} (${parsed.formatLabel})${target ? `, фильтр «${target}»` : ''}`,
        ];
        if (parsed.format === 'pe-dotnet' && launcher) {
            const memRes = await runReaCli(launcher, ['inspect-managed-members', fullPath], { timeoutMs: fastTimeout, signal });
            if (memRes.ok) {
                const matcher = buildStringMatcher(target);
                const literals = Array.isArray(memRes.data?.normalized_result?.user_strings?.literals)
                    ? memRes.data.normalized_result.user_strings.literals
                    : [];
                const matchedUs = matcher ? literals.filter(s => matcher(String(s.value ?? ''))) : literals;
                if (matchedUs.length) {
                    lines.push('', `Строки .NET #US ldstr (${matchedUs.length} из ${literals.length}):`);
                    for (const s of matchedUs.slice(0, 50)) {
                        lines.push(`  ${s.token} (+${formatHex(s.offset ?? 0)}): ${JSON.stringify(String(s.value).slice(0, 180))}`);
                    }
                }
            }
        }
        if (parsed.strings.length) {
            lines.push('', `Найдено печатных строк (ASCII/UTF-16LE): ${parsed.strings.length}`);
            for (const s of parsed.strings) {
                const loc = s.section ? `${s.section} ${s.address}` : s.address;
                const enc = s.encoding === 'utf16le' ? ' [utf16]' : '';
                lines.push(`  ${loc}${enc}: ${JSON.stringify(s.text)}`);
            }
        } else {
            lines.push('', 'Подходящих печатных строк в секциях файла не найдено.');
        }
        return enforceBudget(lines, maxChars, 'уточни подстроку в target');
    }

    const parsed = parseBinaryFile(fullPath, { includeStrings: action === 'overview', maxStrings: 20 });
    if (parsed.error) return parsed.error;

    // 2. Режим паспорта (overview) — мгновенные заголовки + быстрые target-free пробы REA
    if (action === 'overview') {
        const lines = [...renderPassportHeader(parsed), ...renderOverviewBody(parsed)];

        if (!launcher) {
            lines.push('', 'Статус REA: CLI rea не найден в системе — показан встроенный статический разбор заголовков.');
        } else if (parsed.format === 'pe-dotnet') {
            const [artRes, memRes] = await Promise.all([
                runReaCli(launcher, ['inspect-managed-artifact', fullPath], { timeoutMs: fastTimeout, signal }),
                runReaCli(launcher, ['inspect-managed-members', fullPath], { timeoutMs: fastTimeout, signal }),
            ]);
            if (artRes.ok || memRes.ok) {
                lines.push('', ...summarizeReaManaged(artRes.data, memRes.data));
            }
        } else if (parsed.format === 'pe') {
            const impRes = await runReaCli(launcher, ['inspect-pe-imports', fullPath], { timeoutMs: fastTimeout, signal });
            if (impRes.ok) {
                const nr = impRes.data?.normalized_result;
                const imphash = nr?.imphash?.md5;
                const delayCount = nr?.coverage?.delay_imports ?? 0;
                lines.push('', `REA PE-проверка (${impRes.data.evidence_id}): imphash=${imphash || 'n/a'}, DLL=${nr?.coverage?.examined_dlls ?? 0}, импортов=${nr?.coverage?.imports ?? 0}, delay-load=${delayCount}`);
            }
            const hasRustMarker = parsed.sections.some(s => s.name === '.dep-v0') || parsed.strings.some(s => s.text.includes('/rustc/'));
            if (hasRustMarker) {
                const rustRes = await runReaCli(launcher, ['inspect-rust-binary', fullPath], { timeoutMs: fastTimeout, signal });
                const pkgs = rustRes.data?.normalized_result?.packages;
                if (rustRes.ok && Array.isArray(pkgs) && pkgs.length) {
                    const sample = pkgs.slice(0, 14).map(p => `${p.name}@${p.version}`).join(', ');
                    lines.push(`REA Rust (.dep-v0): ${pkgs.length} крейтов (${sample}${pkgs.length > 14 ? ' …' : ''})`);
                }
            }
            const hasGoMarker = parsed.sections.some(s => s.name.includes('go.buildinfo')) || parsed.strings.some(s => /\bgo1\.\d+/.test(s.text));
            if (hasGoMarker) {
                const goRes = await runReaCli(launcher, ['inspect-go-binary', fullPath], { timeoutMs: fastTimeout, signal });
                const nr = goRes.data?.normalized_result;
                if (goRes.ok && nr?.go_version) {
                    lines.push(`REA Go buildinfo: ${nr.go_version}${nr.main_module?.path ? `, модуль ${nr.main_module.path}` : ''}`);
                }
            }
        } else if (parsed.format === 'asar' && parsed.size <= 16 * 1024 * 1024) {
            const asarRes = await runReaCli(launcher, ['analyze-javascript-application', fullPath], { timeoutMs: fastTimeout, signal });
            if (asarRes.ok) lines.push('', ...summarizeReaAsar(asarRes.data));
        } else if (parsed.format === 'apk') {
            const apkRes = await runReaCli(launcher, ['inspect-apk-signature', fullPath], { timeoutMs: fastTimeout, signal });
            const nr = apkRes.data?.normalized_result;
            if (apkRes.ok && nr) {
                const schemes = nr.posture?.strongest_scheme || 'unknown';
                lines.push('', `REA APK-подпись (${apkRes.data.evidence_id}): сильнейшая схема=${schemes}, signers=${Array.isArray(nr.signers) ? nr.signers.length : 0}`);
            }
        } else if (parsed.format === 'gguf' || parsed.format === 'safetensors') {
            const modRes = await runReaCli(launcher, ['inspect-model-artifact', fullPath, '--hash', 'header'], { timeoutMs: fastTimeout, signal });
            const nr = modRes.data?.normalized_result;
            if (modRes.ok && nr) {
                lines.push('', `REA модель (${modRes.data.evidence_id}): формат=${nr.format || parsed.format}, тензоров=${nr.tensor_count ?? '?'}`);
            }
        }

        lines.push('', 'Дальнейшие шаги: binary_inspect с action="symbols" (список функций), "decompile" / "disasm" / "xrefs" (с полем target) или "strings".');
        return enforceBudget(lines, maxChars, 'используй action="symbols" или "strings" с полем target');
    }

    // 3. Режим списка и поиска символов/функций (symbols)
    if (action === 'symbols') {
        const lines = [`Символы и функции: ${parsed.name} (${parsed.formatLabel})${target ? `, фильтр «${target}»` : ''}`];
        const matcher = buildStringMatcher(target);

        if (parsed.format === 'pe-dotnet' && launcher) {
            const memRes = await runReaCli(launcher, ['inspect-managed-members', fullPath], { timeoutMs: fastTimeout, signal });
            if (memRes.ok) {
                lines.push('', ...summarizeReaManaged(null, memRes.data, target));
                return enforceBudget(lines, maxChars, 'уточни имя типа или метода в target');
            }
            lines.push(`Диагностика REA: ${memRes.error}`);
        } else if (['pe', 'elf', 'macho'].includes(parsed.format) && launcher) {
            const searchArgs = target
                ? ['search', fullPath, '--kind', 'procedures', '--mode', 'literal', `--pattern=${target}`]
                : ['search', fullPath, '--kind', 'procedures', '--mode', 'regex', '--pattern=.'];
            const procRes = await runReaCli(launcher, searchArgs, { timeoutMs: deepTimeout, signal });
            if (procRes.ok && Array.isArray(procRes.data?.normalized_result)) {
                const items = procRes.data.normalized_result;
                // Собственные и экспортируемые функции ставим выше внешних импортов.
                const sorted = items.slice().sort((a, b) => {
                    const aExt = a?.symbol?.external ? 1 : 0;
                    const bExt = b?.symbol?.external ? 1 : 0;
                    return aExt - bExt || String(a?.address ?? '').localeCompare(String(b?.address ?? ''));
                });
                lines.push(`REA / ${procRes.data.provider?.name || 'Ghidra'} (${procRes.data.evidence_id}) — найдено процедур: ${sorted.length}`);
                for (const item of sorted.slice(0, 120)) {
                    const sym = item?.symbol || {};
                    const tag = sym.external ? ' [external]' : sym.source === 'imported' ? ' [export/sym]' : '';
                    lines.push(`  ${item.address || '?'}  ${item.value || '?'}${tag}`);
                }
                if (sorted.length > 120) {
                    lines.push(`  … и ещё ${sorted.length - 120} процедур (передай подстроку имени в target)`);
                }
                return enforceBudget(lines, maxChars, 'передай подстроку имени функции в target');
            }
            lines.push(`Диагностика REA (показана таблица заголовков): ${procRes.error}`);
        } else if (!launcher) {
            lines.push('Статус REA: CLI rea не найден — показаны статические таблицы экспортов/импортов из заголовков.');
        }

        const matchedExports = matcher ? parsed.exports.filter(e => matcher(e.name) || matcher(e.address)) : parsed.exports;
        lines.push('', `Экспорты (${matchedExports.length} из ${parsed.exports.length}):`);
        for (const e of matchedExports.slice(0, 80)) {
            lines.push(`  ${e.address}  ${e.name}${e.forwarder ? ' -> ' + e.forwarder : ''}`);
        }
        const flatImports = [];
        for (const imp of parsed.imports) {
            for (const fn of imp.functions) {
                const full = `${imp.library}!${fn}`;
                if (!matcher || matcher(full)) flatImports.push(full);
            }
        }
        if (flatImports.length) {
            lines.push('', `Импорты (${Math.min(80, flatImports.length)} из ${flatImports.length}):`);
            for (const item of flatImports.slice(0, 80)) lines.push(`  ${item}`);
        }
        return enforceBudget(lines, maxChars, 'уточни подстроку в target');
    }

    // 4. Режимы decompile / disasm / xrefs
    if (parsed.format === 'pe-dotnet') {
        if (!launcher) {
            return `Артефакт ${parsed.name} — сборка .NET (${parsed.formatLabel}), но CLI rea не найден в системе. Установите rea-agents для декодирования методов CIL.`;
        }
        const memRes = await runReaCli(launcher, ['inspect-managed-members', fullPath], { timeoutMs: fastTimeout, signal });
        if (!memRes.ok) return `Ошибка REA при чтении метаданных .NET: ${memRes.error}`;
        if (action === 'xrefs') {
            const edges = Array.isArray(memRes.data?.normalized_result?.call_edges) ? memRes.data.normalized_result.call_edges : [];
            const needle = target.toLowerCase();
            const hits = edges.filter(e =>
                String(e.target_name || '').toLowerCase().includes(needle) ||
                String(e.caller || '').toLowerCase().includes(needle) ||
                String(e.target_token || '').toLowerCase() === needle);
            const lines = [`Перекрёстные вызовы .NET (${memRes.data.evidence_id}) для «${target}» — найдено: ${hits.length}`];
            for (const h of hits.slice(0, 80)) {
                lines.push(`  ${h.caller} +IL_${h.il_offset.toString(16).padStart(4, '0')} --[${h.opcode}]--> ${h.target_declaring_type ? h.target_declaring_type + '.' : ''}${h.target_name} (${h.target_token})`);
            }
            return enforceBudget(lines, maxChars, 'уточни имя метода в target');
        }
        return enforceBudget(summarizeReaManagedDecompile(memRes.data, target), maxChars, 'укажи точное имя метода или токен 0x06...');
    }

    if (!launcher) {
        const expHit = parsed.exports.find(e => e.name.toLowerCase() === target.toLowerCase() || e.address.toLowerCase() === target.toLowerCase());
        const fallbackNote = expHit ? ` В таблице экспортов найден символ ${expHit.name} по адресу ${expHit.address}.` : '';
        return `Невозможно выполнить "${action}" для «${target}»: CLI rea не найден в системе.${fallbackNote} Для декомпиляции и дизассемблирования необходим установленный rea-agents с провайдером Ghidra.`;
    }

    if (action === 'decompile') {
        const fnRes = await runReaCli(launcher, ['function', fullPath, `--procedure=${target}`], { timeoutMs: deepTimeout, signal });
        if (!fnRes.ok) {
            return `REA не смог декомпилировать «${target}» в ${parsed.name}: ${fnRes.error}\nПроверь точное имя или адрес функции через binary_inspect с action="symbols".`;
        }
        return enforceBudget(summarizeReaFunctionDossier(fnRes.data), maxChars, 'для длинной функции проверь отдельные подвызовы по адресам callees');
    }

    if (action === 'disasm') {
        const insRes = await runReaCli(launcher, ['instructions', fullPath, `--procedure=${target}`], { timeoutMs: deepTimeout, signal });
        if (!insRes.ok) {
            return `REA не смог дизассемблировать «${target}» в ${parsed.name}: ${insRes.error}\nПроверь точное имя или адрес функции через binary_inspect с action="symbols".`;
        }
        const nr = insRes.data?.normalized_result || {};
        const proc = nr.procedure || {};
        const ins = Array.isArray(nr.instructions) ? nr.instructions : [];
        const lines = [
            `Дизассемблирование: ${proc.name || target} @ ${proc.address || '?'} [${insRes.data.provider?.name || 'Ghidra'}, ${insRes.data.evidence_id}]`,
            `Инструкций: ${ins.length}${proc.body?.total_bytes ? ` (${proc.body.total_bytes} Б)` : ''}`,
            '',
            ...ins.map(line => '  ' + line),
        ];
        return enforceBudget(lines, maxChars, 'укажи конкретную подфункцию в target');
    }

    if (action === 'xrefs') {
        const xrRes = await runReaCli(launcher, ['xrefs', fullPath, `--address=${target}`], { timeoutMs: deepTimeout, signal });
        if (!xrRes.ok) {
            return `REA не смог получить ссылки на «${target}» в ${parsed.name}: ${xrRes.error}`;
        }
        const nr = xrRes.data?.normalized_result;
        const list = Array.isArray(nr) ? nr : (Array.isArray(nr?.references) ? nr.references : []);
        const lines = [
            `Перекрёстные ссылки на «${target}» [${xrRes.data.provider?.name || 'Ghidra'}, ${xrRes.data.evidence_id}] — найдено: ${list.length}`,
        ];
        for (const item of list.slice(0, 120)) {
            const fromAddr = item?.source_address || item?.from_address || item?.address || '?';
            const fromFn = item?.source_procedure?.name || item?.from_procedure || '';
            const toAddr = item?.target_address || item?.to_address || target;
            const kind = typeof item?.kind === 'string' ? item.kind : (item?.kind?.type || '');
            lines.push(`  ${fromAddr}${fromFn ? ` (${fromFn})` : ''} -> ${toAddr}${kind ? ` [${kind}]` : ''}`);
        }
        if (list.length > 120) lines.push(`  … и ещё ${list.length - 120} ссылок`);
        return enforceBudget(lines, maxChars);
    }

    return '';
}
