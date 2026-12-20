#ifdef NDEBUG
#undef NDEBUG
#endif

#include "../src/llama-glimmer-budget.h"

#include <array>
#include <cassert>
#include <cstdio>

int main() {
    using namespace glimmer_budget;

    assert(working_set(0, 0) == working_min);
    assert(working_set(8192, reserve_ram) == 8192);
    assert(working_set(8192, reserve_ram - 384) == 8192 - 384);
    assert(working_set(8192, 32768) == working_max);
    assert(release(reserve_commit, reserve_gpu) == 0);
    assert(release(reserve_commit - 384, reserve_gpu) == 0);
    assert(release(reserve_commit - 385, reserve_gpu) == 385 + 384);
    assert(release(reserve_commit - 500, reserve_gpu - 600) == 600 + 384);
    assert(release(2559, reserve_gpu + 4000) == cache_max);
    assert(release(reserve_commit + 4000, 1023) == cache_max);
    assert(release(0, 0) == cache_max);
    assert(available(32768, 16384, cache_max) == 0);
    assert(available(32768, 16384, 0) == cache_max);
    assert(available(32768, reserve_gpu + 120, 0) == 120);
    assert(available(reserve_commit + 128, 16384, 0) == 128);
    for (int cached = 0; cached <= cache_max; cached += 71) {
        for (int commit = 0; commit <= 32768; commit += 251) {
            for (int gpu = 0; gpu <= 16384; gpu += 347) {
                const int room = available(commit, gpu, cached);
                assert(room >= 0 && room <= cache_max - cached);
                if (room > 0) {
                    assert(room + reserve_commit <= commit);
                    assert(room + reserve_gpu <= gpu);
                    assert(release(commit, gpu) == 0);
                }
                assert(available(commit + 1, gpu, cached) >= room);
                assert(available(commit, gpu + 1, cached) >= room);
                assert(available(commit, gpu, cached + 1) <= room);
            }
        }
    }

    // Ранжирование 156 матриц даёт последовательные вложенные множества.
    std::array<bool, 256> seen{};
    for (unsigned i = 0; i < 156; ++i) {
        const unsigned key = priority(i);
        assert(key < seen.size() && !seen[key]);
        assert(priority(key) == i);
        assert((key < 128) == (i % 2 == 0));
        seen[key] = true;
    }
    std::puts("Glimmer memory budget OK");
}
