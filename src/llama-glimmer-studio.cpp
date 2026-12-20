#include "llama-glimmer-studio.h"
#include "llama-glimmer-budget.h"
#include "llama-context.h"
#include "llama-model.h"

#ifndef NOMINMAX
#define NOMINMAX
#endif
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <psapi.h>
#include <io.h>

#include <array>
#include <atomic>
#include <chrono>
#include <cinttypes>
#include <condition_variable>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <unordered_map>
#include <vector>

// Повторно открываем тот же объект файловой системы. Путь к GGUF больше не разрешаем.
// Если файловая система не поддерживает прямое чтение, остаётся отображение файла.
struct llama_glimmer_file {
    HANDLE handle = INVALID_HANDLE_VALUE;

    ~llama_glimmer_file() {
        if (handle != INVALID_HANDLE_VALUE) {
            CloseHandle(handle);
        }
    }
};

std::shared_ptr<llama_glimmer_file> llama_glimmer_open(int fd) {
    auto file = std::make_shared<llama_glimmer_file>();
    file->handle = ReOpenFile((HANDLE) _get_osfhandle(fd), GENERIC_READ, FILE_SHARE_READ,
            FILE_FLAG_OVERLAPPED | FILE_FLAG_NO_BUFFERING);
    return file;
}

namespace {
constexpr size_t mb = 1024 * 1024;
constexpr size_t alignment = 4096;
constexpr size_t n_ffn = 52 * 3;
constexpr size_t n_draft = 5 * 3;
constexpr size_t n_small = n_draft + 52 * 5;

int mib(size_t bytes) {
    return int((bytes + mb - 1) / mb);
}

// Не используем cudaMemGetInfo для оценки чужих выделений WDDM.
// UUID тот же, что у единственного устройства в CUDA_VISIBLE_DEVICES.
struct device_memory {
    struct info {
        uint64_t total, free, used;
    };

    HMODULE dll = LoadLibraryExW(L"nvml.dll", nullptr, LOAD_LIBRARY_SEARCH_SYSTEM32);
    void * device = nullptr;
    int (*query)(void *, info *) = nullptr;
    int (*shutdown)() = nullptr;
    bool initialized = false;

    device_memory() {
        const char * uuid = std::getenv("CUDA_VISIBLE_DEVICES");
        if (!dll || !uuid || std::strncmp(uuid, "GPU-", 4) != 0 || std::strchr(uuid, ',')) {
            return;
        }
        auto init = (int (*)()) GetProcAddress(dll, "nvmlInit_v2");
        auto find = (int (*)(const char *, void **)) GetProcAddress(dll, "nvmlDeviceGetHandleByUUID");
        query = (int (*)(void *, info *)) GetProcAddress(dll, "nvmlDeviceGetMemoryInfo");
        shutdown = (int (*)()) GetProcAddress(dll, "nvmlShutdown");
        if (init && find && query && shutdown && init() == 0) {
            initialized = true;
            if (find(uuid, &device) != 0) {
                device = nullptr;
            }
        }
    }

    ~device_memory() {
        if (initialized) {
            shutdown();
        }
        if (dll) {
            FreeLibrary(dll);
        }
    }

    int free_mib() const {
        info m{};
        return device && query(device, &m) == 0 ? int(m.free / mb) : 0;
    }
};

// Ограничение действует только в выделенном сервере модели. Рабочий набор и
// остаток системного лимита выделения памяти Windows учитываются раздельно.
struct working_set {
    HANDLE process = GetCurrentProcess();
    SIZE_T original_min = 0, original_max = 0;
    DWORD original_flags = 0;
    MEMORY_PRIORITY_INFORMATION original_priority{};
    bool changed = false;
    std::atomic<int> limit{0};

    bool adjust(const MEMORYSTATUSEX & mem) {
        PROCESS_MEMORY_COUNTERS pmc{};
        if (!GetProcessMemoryInfo(process, &pmc, sizeof(pmc))) {
            return false;
        }
        const int cap = glimmer_budget::working_set(int(pmc.WorkingSetSize / mb), int(mem.ullAvailPhys / mb));
        if (cap + 128 < limit || cap > limit + 384) {
            if (!SetProcessWorkingSetSizeEx(process, mb, cap * mb,
                        QUOTA_LIMITS_HARDWS_MIN_DISABLE | QUOTA_LIMITS_HARDWS_MAX_ENABLE)) {
                return false;
            }
            limit = cap;
        }
        return true;
    }

    bool start() {
        MEMORYSTATUSEX m{};
        m.dwLength = sizeof(m);
        MEMORY_PRIORITY_INFORMATION low{MEMORY_PRIORITY_LOW};
        if (!GlobalMemoryStatusEx(&m) || !GetProcessWorkingSetSizeEx(process, &original_min, &original_max, &original_flags) ||
                !GetProcessInformation(process, ProcessMemoryPriority, &original_priority, sizeof(original_priority)) ||
                !SetProcessInformation(process, ProcessMemoryPriority, &low, sizeof(low))) {
            return false;
        }
        changed = true;
        return adjust(m);
    }

    ~working_set() {
        if (changed) {
            SetProcessInformation(process, ProcessMemoryPriority, &original_priority, sizeof(original_priority));
            DWORD flags = original_flags;
            if (!(flags & QUOTA_LIMITS_HARDWS_MAX_ENABLE)) {
                flags |= QUOTA_LIMITS_HARDWS_MAX_DISABLE;
            }
            SetProcessWorkingSetSizeEx(process, original_min, original_max, flags);
        }
    }
};

struct weight {
    const ggml_tensor * src = nullptr;
    const void * address = nullptr;
    size_t bytes = 0;
    size_t alloc = 0;
    size_t offset = 0;
    size_t end = 0;
    bool stream = false;
    bool ffn = false;
    ggml_backend_buffer_ptr buffer;
    ggml_tensor mirror{};
};

// Временные буферы на CPU принадлежат очереди. CUDA по возможности закрепляет
// страницы. Их можно занять снова только после завершения синхронной передачи.
struct read_queue {
    struct chunk {
        ggml_backend_buffer_ptr buffer;
        uint8_t * data = nullptr;
        OVERLAPPED request{};
        const weight * current = nullptr;
        DWORD length = 0;
        DWORD skip = 0;

        ~chunk() {
            if (request.hEvent) {
                CloseHandle(request.hEvent);
            }
        }
    };

    std::array<chunk, 3> pages;
    std::shared_ptr<llama_glimmer_file> file;
    size_t size = 0;
    size_t capacity = 0;
    std::array<weight *, n_ffn> queue{};
    size_t next = 0, count = 0;
    uint64_t bytes_read = 0;
    bool enabled = false;

    void start(const llama_model & model, size_t file_size, size_t block, ggml_backend_dev_t dev) {
        file = model.glimmer_file;
        size = file_size;
        capacity = block + 2 * alignment;
        auto host = ggml_backend_dev_host_buffer_type(dev);
        if (!file || file->handle == INVALID_HANDLE_VALUE || !host) {
            return;
        }
        LARGE_INTEGER actual;
        if (!GetFileSizeEx(file->handle, &actual) || size_t(actual.QuadPart) != size) {
            return;
        }
        for (auto & page : pages) {
            page.request.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
            page.buffer.reset(ggml_backend_buft_alloc_buffer(host, capacity + alignment));
            if (!page.request.hEvent || !page.buffer) {
                drain();
                return;
            }
            const auto base = uintptr_t(ggml_backend_buffer_get_base(page.buffer.get()));
            page.data = (uint8_t *) ((base + alignment - 1) & ~(alignment - 1));
        }
        enabled = true;
    }

    void disable() {
        if (enabled) {
            LLAMA_LOG_WARN("Glimmer studio: direct read unavailable, using mapped weights\n");
            enabled = false;
        }
    }

    void submit(chunk & page) {
        if (!enabled || next >= count) {
            return;
        }
        const weight * w = queue[next++];
        const size_t begin = w->offset & ~(alignment - 1);
        const size_t len = (w->offset - begin + w->bytes + alignment - 1) & ~(alignment - 1);
        if (len > capacity || len > UINT32_MAX || begin > size || len > size - begin) {
            disable();
            return;
        }
        HANDLE event = page.request.hEvent;
        ResetEvent(event);
        page.request = {};
        page.request.hEvent = event;
        page.request.Offset = DWORD(begin);
        page.request.OffsetHigh = DWORD(uint64_t(begin) >> 32);
        page.skip = DWORD(w->offset - begin);
        page.length = DWORD(len);
        if (!ReadFile(file->handle, page.data, page.length, nullptr, &page.request) && GetLastError() != ERROR_IO_PENDING) {
            disable();
            return;
        }
        page.current = w;
    }

    chunk * get(const weight & w) {
        if (!w.stream || !enabled) {
            return nullptr;
        }
        for (auto & page : pages) {
            if (page.current == &w) {
                DWORD received = 0;
                const BOOL ok = GetOverlappedResult(file->handle, &page.request, &received, TRUE);
                page.current = nullptr;
                if (!ok || received != page.length) {
                    disable();
                    return nullptr;
                }
                bytes_read += w.bytes;
                return &page;
            }
        }
        return nullptr;
    }

    void drain() {
        for (auto & page : pages) {
            if (page.current) {
                CancelIoEx(file->handle, &page.request);
                DWORD ignored = 0;
                GetOverlappedResult(file->handle, &page.request, &ignored, TRUE);
                page.current = nullptr;
            }
            if (!enabled) {
                page.buffer.reset();
                page.data = nullptr;
            }
        }
        next = count = 0;
    }

    ~read_queue() {
        drain();
    }
};

// Для матриц, оставшихся в рабочем наборе, обычное постраничное чтение
// при первом обращении может задержать и CUDA, и контроллер памяти. Вызываем
// PrefetchVirtualMemory только для текущего микробатча и с ограничением упреждения.
struct mapped_reader {
    static constexpr size_t block = 16 * mb;
    static constexpr size_t ahead = 384 * mb / block;
    std::array<WIN32_MEMORY_RANGE_ENTRY, (n_ffn + 52 * 5) * 8> spans{};
    size_t count = 0, next = 0, limit = 0, running = 0;
    std::array<std::thread, 2> workers;
    std::mutex mutex;
    std::condition_variable changed;
    bool stopping = false;
    bool active = false;

    void start() {
        for (auto & t : workers) {
            try {
                t = std::thread([this] {
                    std::unique_lock<std::mutex> lock(mutex);
                    while (true) {
                        changed.wait(lock, [&] { return stopping || next < limit; });
                        if (stopping) {
                            return;
                        }
                        auto span = spans[next++];
                        ++running;
                        lock.unlock();
                        // Это только подсказка системе. Вычисление всегда читает исходный тензор.
                        PrefetchVirtualMemory(GetCurrentProcess(), 1, &span, 0);
                        lock.lock();
                        --running;
                        if (!running) {
                            changed.notify_all();
                        }
                    }
                });
                active = true;
            } catch (const std::system_error &) {
                break;
            }
        }
    }

    void add(weight & w, bool needed) {
        if (active && needed) {
            for (size_t off = 0; off < w.bytes && count < spans.size(); off += block) {
                spans[count++] = { (char *) w.address + off, std::min(block, w.bytes - off) };
            }
        }
        w.end = count;
    }

    void advance(size_t through) {
        if (!active || count == 0) {
            return;
        }
        std::lock_guard<std::mutex> lock(mutex);
        next = std::max(next, through);
        limit = std::min(count, std::max(limit, through + ahead));
        if (next < limit) {
            changed.notify_all();
        }
    }

    void drain() {
        std::unique_lock<std::mutex> lock(mutex);
        next = count = limit = 0;
        changed.wait(lock, [&] { return running == 0; });
    }

    ~mapped_reader() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            stopping = true;
            changed.notify_all();
        }
        for (auto & t : workers) {
            if (t.joinable()) {
                t.join();
            }
        }
    }
};

struct studio final : llama_glimmer_studio {
    device_memory gpu;
    working_set process;
    read_queue reader;
    mapped_reader mapped;
    ggml_backend_buffer_type_t cuda = nullptr;

    // Фиксированный набор исходных тензоров из одной пары моделей. Граф не получает
    // указателей на кэш. Его входы сохраняют размеры, размещение и время жизни.
    std::array<weight, n_small + n_ffn> weights{};
    std::unordered_map<const ggml_tensor *, weight *> lookup;
    size_t registered = 0;
    size_t reserved = 0;
    size_t cached = 0;
    uint64_t hit_bytes = 0;
    int64_t pause_until = 0;
    std::mutex mutex;
    std::atomic<bool> stop{false};
    std::thread monitor;

    void add(const ggml_tensor * src, const llama_model::mapping & map, bool ffn) {
        if (!src || !src->data || src->type != GGML_TYPE_NVFP4 || src->view_src || src->op != GGML_OP_NONE ||
                !src->buffer || !ggml_is_contiguous(src) || !ggml_backend_buffer_is_host(src->buffer) ||
                ggml_backend_buffer_get_usage(src->buffer) != GGML_BACKEND_BUFFER_USAGE_WEIGHTS ||
                (src->flags & (GGML_TENSOR_FLAG_INPUT | GGML_TENSOR_FLAG_PARAM))) {
            throw std::runtime_error("expected immutable mapped NVFP4 weights");
        }
        weight & w = weights.at(registered++);
        w.src = src;
        w.address = src->data;
        w.bytes = ggml_nbytes(src);
        w.alloc = ggml_backend_buft_get_alloc_size(cuda, src);
        w.ffn = ffn;
        w.offset = uintptr_t(src->data) - uintptr_t(map.addr);
        if (w.bytes == 0 || w.alloc < w.bytes || w.offset > map.size || w.bytes > map.size - w.offset ||
                !lookup.emplace(src, &w).second) {
            throw std::runtime_error("invalid Glimmer weight range");
        }
        if (!ffn) {
            reserved += w.alloc;
        }
    }

    void start(const llama_model & target, const llama_model & draft, ggml_backend_dev_t dev) {
        const auto maps = target.get_mappings();
        const auto dm = draft.get_mappings();
        if (maps.size() != 1 || dm.size() != 1 || target.layers.size() != 52 || draft.layers.size() != 5 ||
                !gpu.free_mib() || !process.start()) {
            throw std::runtime_error("expected one mapped Glimmer pair and Windows memory counters");
        }
        cuda = ggml_backend_dev_buffer_type(dev);
        for (const auto & layer : draft.layers) {
            add(layer.ffn_up,   dm[0], false);
            add(layer.ffn_gate, dm[0], false);
            add(layer.ffn_down, dm[0], false);
        }
        for (const auto & layer : target.layers) {
            add(layer.wq,         maps[0], false);
            add(layer.wk,         maps[0], false);
            add(layer.wv,         maps[0], false);
            add(layer.wqkv_gate,  maps[0], false);
            add(layer.wo,         maps[0], false);
        }
        for (const auto & layer : target.layers) {
            add(layer.ffn_gate, maps[0], true);
            add(layer.ffn_up,   maps[0], true);
            add(layer.ffn_down, maps[0], true);
        }
        const size_t block = weights.back().bytes;
        for (const auto & w : weights) {
            if (w.ffn && (w.bytes != block || block > 128 * mb)) {
                throw std::runtime_error("inconsistent FFN blocks");
            }
        }
        reader.start(target, maps[0].size, block, dev);
        mapped.start();
        monitor = std::thread([this] {
            while (!stop) {
                adjust();
                std::this_thread::sleep_for(std::chrono::milliseconds(120));
            }
        });
        LLAMA_LOG_INFO("Glimmer studio: %zu mapped weights, direct reads %s, one memory controller\n",
                registered, reader.enabled ? "enabled" : "disabled");
    }

    ~studio() override {
        stop = true;
        if (monitor.joinable()) {
            monitor.join();
            LLAMA_LOG_INFO("Glimmer studio: cache hits %" PRIu64 " MiB, direct reads %" PRIu64 " MiB\n",
                    hit_bytes / mb, reader.bytes_read / mb);
        }
    }

    void adjust() {
        MEMORYSTATUSEX m{};
        m.dwLength = sizeof(m);
        if (!GlobalMemoryStatusEx(&m)) {
            return;
        }
        process.adjust(m);
        std::lock_guard<std::mutex> lock(mutex);
        if (!cached || !GlobalMemoryStatusEx(&m)) {
            return;
        }
        const int commit = int(m.ullAvailPageFile / mb);
        const int vram = gpu.free_mib();
        const size_t requested = glimmer_budget::release(commit, vram) * mb;
        if (requested == 0) {
            return;
        }
        const size_t initial = cached;
        // Сначала освобождаем крупные матрицы Glimmer, затем внимание и драфтер.
        for (auto it = weights.rbegin(); it != weights.rend() && initial - cached < requested; ++it) {
            if (it->buffer) {
                it->buffer.reset();
                cached -= it->alloc;
                if (!it->ffn) {
                    reserved += it->alloc;
                }
            }
        }
        pause_until = ggml_time_us() + 2000000;
        LLAMA_LOG_INFO("Glimmer studio: released %zu MiB, commit %d MiB, VRAM %d MiB before release\n",
                (initial - cached) / mb, commit, vram);
    }

    void prepare() override {
        std::array<weight *, n_ffn> missing{};
        size_t count = 0;
        size_t keep = 0;
        {
            std::lock_guard<std::mutex> lock(mutex);
            // Помимо матриц в рабочем наборе остаются служебные буферы, входные
            // эмбеддинги, страницы драфтера и снимки контекста одного слота.
            const size_t occupied = reserved + 1984 * mb;
            const size_t budget = process.limit * mb;
            if (budget > occupied) {
                keep = (budget - occupied) / weights.back().bytes;
            }
            for (size_t i = n_small; i < weights.size(); ++i) {
                weight & w = weights[i];
                w.stream = false;
                if (!w.buffer) {
                    missing[count++] = &w;
                }
            }
        }
        keep = reader.enabled ? std::min(keep, count) : count;
        auto rank = [this](const weight * w) {
            return glimmer_budget::priority(unsigned(w - &weights[n_small]));
        };
        std::sort(missing.begin(), missing.begin() + count, [&](const weight * a, const weight * b) {
            return rank(a) < rank(b);
        });
        for (size_t i = 0; i < count - keep; ++i) {
            missing[i]->stream = true;
        }
        for (auto & w : weights) {
            if (w.stream) {
                reader.queue[reader.count++] = &w;
            }
        }
        for (auto & page : reader.pages) {
            reader.submit(page);
        }
        {
            std::lock_guard<std::mutex> lock(mutex);
            for (size_t i = 0; i < 52; ++i) {
                for (size_t j = 0; j < 8; ++j) {
                    auto & w = weights[j < 5 ? n_draft + 5 * i + j : n_small + 3 * i + j - 5];
                    mapped.add(w, !w.buffer && !(w.stream && reader.enabled));
                }
            }
        }
        mapped.advance(0);
    }

    void finish() override {
        reader.drain();
        mapped.drain();
    }

    // Помещаем в кэш только невидимую для графа копию. На промахе и при
    // нехватке места планировщик может выполнить исходное копирование.
    bool populate(weight & w, const void * data, std::unique_lock<std::mutex> & lock) {
        if (ggml_time_us() < pause_until) {
            return false;
        }
        MEMORYSTATUSEX m{};
        m.dwLength = sizeof(m);
        if (!GlobalMemoryStatusEx(&m)) {
            return false;
        }
        const int room = glimmer_budget::available(int(m.ullAvailPageFile / mb), gpu.free_mib(), mib(cached));
        const int need = mib(w.alloc + (w.ffn ? reserved : 0));
        if (room < need) {
            return false;
        }

        ggml_backend_buffer_ptr buffer(ggml_backend_buft_alloc_buffer(cuda, w.alloc));
        if (!buffer) {
            pause_until = ggml_time_us() + 5000000;
            return false;
        }
        w.mirror = *w.src;
        w.mirror.buffer = nullptr;
        w.mirror.data = nullptr;
        w.mirror.extra = nullptr;
        if (ggml_backend_tensor_alloc(buffer.get(), &w.mirror, ggml_backend_buffer_get_base(buffer.get())) != GGML_STATUS_SUCCESS) {
            return false;
        }
        // Пока копия не опубликована, её видит только поток вычисления.
        // Не блокируем выгрузку других блоков на время чтения с диска.
        lock.unlock();
        ggml_backend_tensor_set(&w.mirror, data, 0, w.bytes);
        lock.lock();
        if (ggml_time_us() < pause_until) {
            return false;
        }
        w.buffer = std::move(buffer);
        cached += w.alloc;
        if (!w.ffn) {
            reserved -= w.alloc;
        }
        return true;
    }

    bool copy(ggml_backend_t backend, const ggml_tensor * src, ggml_tensor * dst) override {
        const auto it = lookup.find(src);
        if (it == lookup.end() || !dst || !dst->data || dst->view_src || src->type != dst->type ||
                !ggml_are_same_shape(src, dst) || !ggml_are_same_stride(src, dst) ||
                ggml_backend_get_default_buffer_type(backend) != cuda) {
            return false;
        }
        weight & w = *it->second;
        if (src->data != w.address || ggml_nbytes(src) != w.bytes) {
            return false;
        }
        auto * page = reader.get(w);
        const void * data = page ? page->data + page->skip : src->data;
        bool copied = false;
        bool populated = false;
        {
            std::unique_lock<std::mutex> lock(mutex);
            if (w.buffer) {
                hit_bytes += w.bytes;
                ggml_backend_tensor_copy(&w.mirror, dst);
                copied = true;
            } else if (populate(w, data, lock)) {
                ggml_backend_tensor_copy(&w.mirror, dst);
                copied = true;
                populated = true;
            }
        }
        if (populated && !page) {
            // Полные страницы только внутри проверенного тензора. Включённые
            // в этот режим GGUF доступны лишь для чтения и не закреплены mlock.
            const auto begin = (uintptr_t(w.address) + alignment - 1) & ~(alignment - 1);
            const auto end = (uintptr_t(w.address) + w.bytes) & ~(alignment - 1);
            if (begin < end) {
                VirtualUnlock((void *) begin, end - begin);
            }
        }
        if (w.end > 0) {
            mapped.advance(w.end);
        }
        if (page) {
            if (!copied) {
                ggml_backend_tensor_set(dst, data, 0, w.bytes);
            }
            reader.submit(*page);
            copied = true;
        }
        return copied;
    }
};
} // namespace

bool llama_glimmer_studio_init(llama_context * target, llama_context * draft) {
    const auto eligible = [](const llama_context * ctx) {
        return ctx && !ctx->glimmer_studio && !ctx->model.no_alloc() && !ctx->moe_cache && !ctx->opt_ctx &&
            ctx->sched && ggml_backend_sched_get_n_copies(ctx->sched.get()) == 1 &&
            !ctx->cparams.training && !ctx->cparams.cb_eval && !ctx->cparams.pipeline_parallel &&
            ctx->cparams.op_offload && ctx->cparams.n_seq_max == 1 &&
            ctx->model.load_mode() == LLAMA_LOAD_MODE_MMAP && ctx->model.n_devices() == 1 &&
            ctx->model.ftype() == LLAMA_FTYPE_MOSTLY_NVFP4 &&
            !ctx->backend_ptrs.empty() && std::strcmp(ggml_backend_name(ctx->backend_ptrs.front()), "CUDA0") == 0;
    };
    const char * batch = std::getenv("GGML_OP_OFFLOAD_MIN_BATCH");
    if (!batch || std::strcmp(batch, "1") != 0 || !llama_glimmer_studio_requested() ||
            std::getenv("LLAMA_GLIMMER_PREFETCH") || !eligible(target) ||
            !eligible(draft) || target->model.arch != LLM_ARCH_MUSE_GLIMMER || draft->model.arch != LLM_ARCH_DFLASH ||
            target->model.n_gpu_layers() != 53 || draft->model.n_gpu_layers() < 6 ||
            llama_model_dflash_variant(&draft->model) != LLAMA_DFLASH_VARIANT_DFLASH2 ||
            target->cparams.n_ctx_seq != 32768 || draft->ctx_parent != target) {
        return false;
    }
    try {
        auto state = std::make_shared<studio>();
        state->start(target->model, draft->model, ggml_backend_get_device(target->backend_ptrs.front()));
        target->glimmer_studio = state;
        draft->glimmer_studio = state;
        return true;
    } catch (const std::exception & error) {
        LLAMA_LOG_ERROR("Glimmer studio: %s\n", error.what());
        return false;
    }
}
