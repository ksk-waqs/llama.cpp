#pragma once

#include <algorithm>
#include <cstdint>

// Единицы бюджета — МиБ. Резерв относится к свободной памяти всей машины.
// Не считаем системную память, занятую драйвером, ещё одним свободным пулом.
namespace glimmer_budget {
    constexpr int reserve_commit = 4864;
    constexpr int reserve_gpu    = 3072;
    constexpr int reserve_ram    = 2304;
    constexpr int working_min    = 1536;
    constexpr int working_max    = 13312;
    constexpr int cache_max      = 9216;

    inline int working_set(int used, int free_ram) {
        return std::clamp(used + free_ram - reserve_ram, working_min, working_max);
    }

    // После освобождения даём остальным процессам небольшой запас и время на загрузку.
    inline int release(int commit, int gpu) {
        const int deficit = std::max(reserve_commit - commit, reserve_gpu - gpu);
        if (commit < 2560 || gpu < 1024) {
            return cache_max;
        }
        return deficit > 384 ? deficit + 384 : 0;
    }

    inline int available(int commit, int gpu, int cached) {
        return std::max(0, std::min({commit - reserve_commit, gpu - reserve_gpu, cache_max - cached}));
    }

    // Обратный порядок битов равномерно распределяет чтения по ходу вычислений.
    // Когда свободной памяти становится меньше, уже выбранные позиции остаются в наборе.
    inline unsigned priority(unsigned index) {
        unsigned key = 0;
        for (int bit = 0; bit < 8; ++bit) {
            key = (key << 1) | (index & 1);
            index >>= 1;
        }
        return key;
    }
}
