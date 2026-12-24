#pragma once

#include "llama.h"
#include "speculative.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstdint>
#include <random>
#include <unordered_map>
#include <utility>
#include <vector>

// Калиброванные веса компактной сети оценки ветвей дерева (15 -> 32 -> 4, LeakyReLU 0.1).
// Источник: проект Sneo (MIT License, Oscar Santana Arias).
inline constexpr float common_dflash2_tree_odds_table[] = {
    0.46758f, -0.45875f, -0.64466f, 2.03936f, 0.55730f, 0.24319f, 0.31916f, 1.22826f, -0.32050f, -0.07450f, 0.40444f, -1.98605f,
    -0.02379f, -0.82322f, -0.09342f, 0.04278f, 1.02255f, 0.43000f, 0.62329f, 0.26513f, 0.77701f, -1.41979f, -0.40561f, -0.13090f,
    0.00992f, 0.16278f, -0.16944f, -0.84035f, -1.78270f, -1.24317f, -0.83873f, 0.93319f, 0.27967f, 0.95682f, 0.57387f, 1.17854f,
    -0.16787f, -1.45227f, -0.41398f, 0.00713f, -0.10854f, -0.14176f, -0.37125f, 0.01336f, 0.32746f, 0.63909f, -0.39239f, -0.12792f,
    0.68058f, 0.12335f, -0.17996f, 1.41140f, 0.49394f, -0.04915f, -0.09728f, 0.39234f, -0.15452f, -0.11741f, -1.78265f, -1.31120f,
    0.33630f, -0.16756f, -0.07940f, 0.00615f, -0.43598f, -0.14583f, 1.23519f, 0.11740f, -0.23367f, -0.04900f, 0.38791f, 0.10633f,
    0.49839f, -1.14662f, -1.47850f, -0.24132f, 0.07745f, 0.07874f, 0.34259f, -0.09541f, 0.54910f, -0.67156f, 0.24753f, 1.21077f,
    0.00354f, 0.77447f, 0.80344f, -0.60169f, -0.50294f, -0.10174f, 0.08990f, 0.01124f, 0.06659f, 0.21994f, 0.01779f, -0.03833f,
    -5.31435f, -0.09713f, 0.53864f, 0.37279f, 0.20692f, -0.01490f, -0.42274f, 0.49541f, -0.44991f, -0.25920f, -0.07129f, 0.79918f,
    -0.50657f, -0.04509f, 0.13148f, 1.31760f, 0.15342f, 0.53545f, 0.02901f, -0.67148f, 0.31559f, -0.08952f, 0.09321f, -0.34537f,
    -0.13063f, 0.18001f, 0.46277f, -0.22309f, -0.21547f, 0.17068f, 0.75546f, -0.65605f, 0.16986f, 0.16616f, -0.38872f, 0.20615f,
    -0.48761f, -0.07085f, -0.30421f, -0.07647f, -0.12052f, 0.17230f, 0.24057f, -0.33839f, -0.43094f, -4.41538f, 0.31743f, 0.53037f,
    0.01597f, 0.53668f, 0.41652f, -0.54352f, -0.22361f, -0.43204f, -0.03471f, -0.08336f, -0.17302f, -1.36649f, -0.70202f, 0.64038f,
    0.69172f, -0.00968f, -0.11918f, -0.30141f, 0.32980f, 0.36650f, -1.69684f, 0.26742f, -0.63479f, 0.10105f, 0.25437f, -0.16380f,
    0.46370f, -0.11620f, -0.13560f, -5.04001f, -0.03944f, 0.39495f, 0.26197f, 0.45126f, -0.05046f, -0.90035f, 0.21037f, -0.31662f,
    -0.29960f, -0.28022f, -0.47611f, -0.21390f, 0.19815f, -0.53277f, 0.74851f, -0.34512f, -0.28360f, -0.29233f, -1.69907f, -0.00003f,
    0.43555f, 0.00398f, 0.69429f, -0.10895f, -0.30871f, -0.48486f, -0.07210f, -0.71212f, 0.35265f, -0.98095f, 0.03448f, 0.53123f,
    -0.57140f, 0.63615f, 0.71748f, 0.04170f, -0.86662f, 0.18701f, 0.02480f, -0.21992f, -0.52148f, 0.61507f, -0.00008f, -0.16151f,
    -1.10608f, 0.06208f, 0.48604f, -0.47430f, 0.49919f, -0.08648f, 0.19552f, -0.72957f, -0.03552f, 0.21331f, 0.10721f, -0.25791f,
    0.59876f, 0.34844f, -0.22849f, -0.79777f, -2.34353f, -0.42021f, -0.39261f, 0.67376f, 0.72644f, -0.02104f, 0.30823f, -0.37000f,
    0.01706f, -0.20434f, -0.06513f, -0.12971f, 0.00924f, -0.26701f, -1.71677f, 0.24816f, 0.11866f, -0.20060f, 0.87236f, -0.71051f,
    1.13261f, -0.26640f, 0.09949f, -0.80000f, 0.40440f, 0.31678f, 0.53700f, 0.32582f, 0.61878f, 0.76582f, 0.37424f, -0.54414f,
    0.61816f, -0.48654f, 0.16518f, 0.01518f, 0.18065f, 0.14145f, -0.17993f, 0.05794f, -0.29950f, 0.31846f, -0.07455f, -0.27753f,
    0.75201f, -0.61990f, 1.20727f, -0.61921f, 0.66534f, -0.90422f, 1.22948f, -0.70029f, -0.76041f, 0.11519f, -0.10191f, 0.05523f,
    -0.77517f, 0.01963f, 0.10418f, -3.31084f, -0.33213f, 0.54329f, -0.12571f, 0.77885f, 0.42395f, 0.04979f, 1.32317f, -0.03966f,
    0.00426f, 0.02709f, -0.11707f, 0.20292f, 0.03094f, -0.04762f, -5.76433f, -0.28925f, 0.70870f, 0.64939f, 0.43648f, 0.17064f,
    0.00822f, -0.04553f, -0.36868f, 0.34425f, 0.12145f, 0.15328f, 1.34067f, -0.16089f, 0.50877f, -3.53437f, -1.19901f, 0.11599f,
    -0.26606f, -0.14908f, 0.09725f, -1.63900f, 0.25427f, -0.67126f, 0.38782f, 0.00659f, 0.18982f, -0.18052f, -0.08234f, 0.13915f,
    -1.30575f, -0.42456f, 0.73238f, 0.23231f, -0.21738f, 0.17837f, -0.03470f, -0.13346f, 0.46895f, 0.00913f, 0.10512f, 0.06322f,
    0.06931f, -0.02495f, 0.52487f, 0.32350f, -1.74574f, 0.31128f, -0.71614f, 0.49233f, 0.55950f, 0.04467f, -0.24038f, 0.66544f,
    0.33653f, -0.05515f, -0.52181f, 0.88409f, -0.04376f, -0.31984f, -0.78254f, 0.83911f, 0.64491f, -0.49878f, 0.28891f, -0.34398f,
    0.38665f, -0.60839f, -0.11558f, -1.21080f, 0.64784f, 0.27920f, 0.39590f, -0.05423f, 0.15284f, -0.17351f, -0.06695f, 0.50856f,
    -0.00294f, 0.26758f, -0.01144f, 0.66707f, 0.66544f, -0.22842f, 0.57255f, 0.10273f, -0.24399f, -0.94334f, 0.21042f, -0.19109f,
    -0.05987f, -1.06315f, -0.21082f, -0.47804f, -0.58643f, 0.41154f, 0.65245f, 0.24783f, 0.65325f, 0.02615f, -0.00312f, 0.32436f,
    -0.18449f, 0.11386f, -0.31011f, -0.48523f, -0.73237f, -0.37147f, -0.36965f, -0.61711f, 0.12665f, -0.43849f, -0.37131f, -0.65072f,
    -0.03729f, 0.15925f, -0.12686f, 0.16202f, 0.11912f, 0.22420f, -6.95098f, -0.03292f, 0.38132f, -0.23210f, -0.70084f, 0.45762f,
    -0.39583f, 1.19821f, 0.57979f, -0.00353f, -0.07186f, 0.07619f, -0.19457f, -0.01060f, 0.06615f, -4.48481f, 0.12495f, 0.60034f,
    0.39446f, 0.15426f, 0.04252f, 0.01957f, -0.22376f, 0.20058f, 0.06145f, -0.08583f, 0.28511f, 0.68281f, 0.34423f, -0.20966f,
    -0.98418f, -0.05413f, 0.60604f, 0.09128f, -1.02446f, 0.34398f, -0.76088f, -0.07510f, 0.84429f, 0.08374f, -0.34344f, -0.31130f,
    0.46248f, 0.09677f, -0.04573f, -0.35941f, -1.83250f, -0.51740f, -0.26374f, -0.01526f, 0.60662f, 0.43202f, 0.18986f, -0.39912f,
    -0.41294f, 0.25678f, 0.09674f, -0.10387f, -0.07211f, 0.06187f, -0.11684f, 0.55093f, 0.55865f, -0.02077f, -0.23790f, -0.04669f,
    -0.05356f, -0.18727f, -0.13911f, -0.01512f, 0.27046f, 0.13296f, 0.06443f, 0.17023f, -0.09339f, 0.19121f, 0.08288f, 0.11222f,
    -0.23871f, 0.31678f, 0.00706f, 0.28756f, -0.04658f, -0.01903f, 0.17265f, -0.23720f, -1.03830f, 0.85540f, 0.43696f, -0.53902f,
    -0.53559f, -0.30029f, 1.06490f, -0.94399f, -0.28609f, 0.25497f, -0.69397f, 0.84184f, 0.32382f, -0.21781f, -0.06359f, 0.51219f,
    -0.22111f, 0.17110f, -1.07498f, -0.55092f, 0.80869f, 1.59634f, -0.31784f, -0.20145f, -0.34613f, -0.30649f, 0.46356f, 0.11486f,
    -2.74518f, -1.31714f, -0.43843f, 0.43067f, 6.51898f, -0.88346f, 0.67792f, 0.64811f, -0.55307f, -0.56231f, -0.43451f, 0.13951f,
    0.02421f, 0.04171f, 0.33101f, -0.32050f, 0.35225f, 0.23102f, -0.04864f, 0.08346f, 1.39309f, 0.47502f, -0.20250f, 0.12648f,
    -0.20743f, 0.09509f, 0.82286f, 0.04764f, -0.22499f, 0.21197f, -0.04613f, -0.79476f, -0.01282f, -2.56315f, 0.07037f, -0.26167f,
    0.56923f, 0.02767f, -0.42425f, 0.19828f, 0.19945f, 0.69348f, 0.37884f, -0.06886f, 2.21207f, 0.45213f, 0.39493f, 0.82084f,
    0.17362f, 1.52739f, 0.85458f, -0.85219f, -0.60006f, 0.08676f, 0.19692f, 0.54365f, -1.14641f, 0.00328f, 2.24276f, 0.84634f,
    0.46283f, -0.76996f, -0.88070f, 0.07298f, 0.00794f, -1.21232f, -0.59276f, 2.14864f, 0.34297f, 0.49582f, 0.25149f, -0.93029f,
    0.57154f, 0.05461f, -0.75353f, -0.63308f, -0.98935f, -1.58301f, -0.03561f, -0.17503f, -2.52768f, -1.13966f, -1.73788f, 0.47483f,
    -0.19599f, -0.19022f, 0.48997f, -0.95459f, 0.51043f, -1.23671f, -2.55878f, -1.36806f, 1.67512f, -0.69096f, -0.37599f, -0.39719f,
    -0.73074f, 0.19061f, 0.04602f, -1.24424f, -1.13211f, -0.47052f, 0.44703f, -0.01249f,
};

// Инкрементальный биграммный суффиксный индекс активного контекста.
// Используется как для голосования за продолжения внутри дерева DFlash-2,
// так и для прямого копирования длинных совпадений при правке существующего кода без запуска драфтера.
struct common_dflash2_echo {
    static constexpr int32_t REACH = 24;

    std::unordered_map<uint64_t, std::vector<int32_t>> places;
    std::vector<llama_token> text;

    static uint64_t pair_of(llama_token a, llama_token b) {
        return ((uint64_t) (uint32_t) a << 32) | (uint32_t) b;
    }

    void reset() {
        places.clear();
        text.clear();
    }

    // Инкрементально дописывает новые токены за O(число новых токенов).
    // При смене запроса или откате истории перестраивает таблицу.
    void follow(const llama_tokens & prompt, llama_token id_last) {
        const size_t total = prompt.size() + (id_last != LLAMA_TOKEN_NULL ? 1 : 0);
        auto at_new = [&](size_t idx) -> llama_token {
            return idx < prompt.size() ? prompt[idx] : id_last;
        };

        size_t same = 0;
        if (!text.empty() && text.size() <= total) {
            // Быстрая проверка хвоста текущего контекста без линейного обхода всего окна 128K.
            const size_t check_tail = std::min<size_t>(text.size(), 16);
            bool tail_ok = (text[0] == at_new(0)) && (text[text.size() / 2] == at_new(text.size() / 2));
            for (size_t k = 0; tail_ok && k < check_tail; ++k) {
                const size_t pos = text.size() - 1 - k;
                if (text[pos] != at_new(pos)) {
                    tail_ok = false;
                }
            }
            if (tail_ok) {
                same = text.size();
            }
        }

        if (same == 0 && !text.empty()) {
            while (same < text.size() && same < total && text[same] == at_new(same)) {
                ++same;
            }
            if (same < text.size()) {
                places.clear();
                same = 0;
            }
        }

        text.resize(total);
        for (size_t i = same; i < total; ++i) {
            text[i] = at_new(i);
        }
        for (size_t i = std::max<size_t>(same, 1); i < total; ++i) {
            if (text[i - 1] >= 0 && text[i] >= 0) {
                places[pair_of(text[i - 1], text[i])].push_back((int32_t) i);
            }
        }
    }

    struct vote_t {
        llama_token word   = -1;
        float       share  = 0.0f;
        float       length = 0.0f;
        float       count  = 0.0f;
    };

    // Взвешенное квадратом длины суффикса голосование за следующий токен после ветви branch.
    vote_t ask(const std::vector<llama_token> & branch) const {
        vote_t best;
        const int32_t size = (int32_t) (text.size() + branch.size());
        if (size < 2) {
            return best;
        }
        auto word = [&](int32_t i) -> llama_token {
            return i < (int32_t) text.size() ? text[i] : branch[i - (int32_t) text.size()];
        };
        const llama_token w_prev = word(size - 2);
        const llama_token w_curr = word(size - 1);
        if (w_prev < 0 || w_curr < 0) {
            return best;
        }

        const auto found = places.find(pair_of(w_prev, w_curr));
        if (found == places.end()) {
            return best;
        }

        std::vector<std::pair<llama_token, float>> votes;
        votes.reserve(16);
        float all = 0.0f;
        for (int32_t n = 0, i = (int32_t) found->second.size() - 1; i >= 0 && n < 64; --i) {
            const int32_t at = found->second[i];
            if (at + 1 >= (int32_t) text.size() || text[at + 1] < 0) {
                continue;
            }
            int32_t length = 2;
            while (length < REACH && at >= length && text[at - length] == word(size - 1 - length)) {
                ++length;
            }
            const llama_token cand = text[at + 1];
            auto it = std::find_if(votes.begin(), votes.end(), [cand](const auto & v) { return v.first == cand; });
            if (it == votes.end()) {
                votes.emplace_back(cand, 0.0f);
                it = votes.end() - 1;
            }
            const float w = (float) (length * length);
            it->second += w;
            all += w;
            best.length = std::max(best.length, (float) length);
            best.count  = (float) (++n);
        }

        for (const auto & v : votes) {
            if (v.second > best.share * all) {
                best.word  = v.first;
                best.share = v.second / all;
            }
        }
        return best;
    }

    // Прямое предложение цепочки из контекста при длинном точном совпадении суффикса (правка кода).
    void propose_burst(int32_t max_len, int32_t & matched_len, llama_tokens & out) const {
        matched_len = 0;
        out.clear();
        const int32_t now = (int32_t) text.size() - 1;
        if (now < 4 || max_len <= 0 || text[now - 1] < 0 || text[now] < 0) {
            return;
        }

        const auto found = places.find(pair_of(text[now - 1], text[now]));
        if (found == places.end()) {
            return;
        }

        int32_t best_at  = -1;
        int32_t best_len = 0;
        for (int32_t n = 0, i = (int32_t) found->second.size() - 1; i >= 0 && n < 32; --i, ++n) {
            const int32_t at = found->second[i];
            if (at < 0 || at >= now) {
                continue;
            }
            int32_t len = 2;
            while (len < 64 && at >= len && text[at - len] == text[now - len]) {
                ++len;
            }
            if (len > best_len) {
                best_len = len;
                best_at  = at;
            }
        }

        if (best_at < 0 || best_len < 3) {
            return;
        }

        matched_len = best_len;
        int32_t count = std::min<int32_t>(max_len, now - best_at);
        // Выравниваем длину пакета под 8 или 16 токенов с якорем, чтобы сохранять граф и захваченный CUDA Graph.
        if (max_len >= 7) {
            if (count >= 15) {
                count = 15;
            } else if (count >= 7) {
                count = 7;
            } else {
                return;
            }
        } else if (count <= 0) {
            return;
        }

        out.reserve(count);
        for (int32_t k = 0; k < count; ++k) {
            const llama_token tok = text[best_at + 1 + k];
            if (tok < 0) {
                break;
            }
            out.push_back(tok);
        }
    }
};

// Планировщик спекулятивного дерева над решёткой селектора DFlash-2 (15 x 16 кандидатов) и суффиксным индексом.
struct common_dflash2_tree_planner {
    static constexpr int32_t WIDE   = 16;
    static constexpr int32_t ROWS   = 15;
    static constexpr int32_t INPUTS = 15;
    static constexpr int32_t HIDDEN = 32;
    static constexpr int32_t HEADS  = 4;

    static_assert(sizeof(common_dflash2_tree_odds_table) / sizeof(float) ==
                  HIDDEN * (INPUTS + 1) + HEADS * (HIDDEN + 1),
                  "размер таблицы весов common_dflash2_tree_odds_table не совпадает с конфигурацией сети");

    float               doubt = 0.3f;
    common_dflash2_echo echo;

    struct child_t {
        llama_token id    = 0;
        double      hope  = 0.0;
        double      draw  = 0.0;
        float       kept  = 0.0f;
        double      after = 0.0;
        bool        used  = false;
    };

    struct branch_t {
        std::vector<child_t>     children;
        std::vector<llama_token> words;
        int32_t                  drawn = -1;
        bool                     draws = false;
        float                    reach = 1.0f;
        int32_t                  next  = -1;
        float                    worth = 0.0f;
    };

    struct raw_node_t {
        llama_token                             id     = 0;
        int32_t                                 parent = -1;
        int32_t                                 depth  = 0;
        int32_t                                 drawn  = -1;
        std::vector<std::pair<llama_token, double>> odds;
    };

    std::vector<branch_t>   branches;
    std::vector<raw_node_t> raw_nodes;

    static std::array<float, HEADS> judge(const std::array<float, INPUTS> & x) {
        const float * w    = common_dflash2_tree_odds_table;
        const float * bias = w + HIDDEN * INPUTS;
        const float * head = bias + HIDDEN;
        std::array<float, HEADS> y;
        for (int32_t k = 0; k < HEADS; ++k) {
            y[k] = head[k * (HIDDEN + 1) + HIDDEN];
        }
        for (int32_t j = 0; j < HIDDEN; ++j, w += INPUTS) {
            float sum = bias[j];
            for (int32_t i = 0; i < INPUTS; ++i) {
                sum += w[i] * x[i];
            }
            if (sum < 0.0f) {
                sum *= 0.1f;
            }
            for (int32_t k = 0; k < HEADS; ++k) {
                y[k] += head[k * (HIDDEN + 1) + j] * sum;
            }
        }
        return y;
    }

    void weigh(
            branch_t          & b,
            int32_t             depth,
            const llama_token * ids,
            const float       * scores,
            int32_t             before,
            double              heat,
            float               draw_temp_scale = 1.0f,
            float               draw_top_p      = 1.0f) const {
        const float * block = scores + (size_t) depth * WIDE * WIDE;
        std::array<double, WIDE> logs = {};
        for (int32_t k = 0; k < WIDE; ++k) {
            if (before >= 0) {
                logs[k] = block[before * WIDE + k];
            } else {
                for (int32_t j = 0; j < WIDE; ++j) {
                    logs[k] += block[j * WIDE + k] / WIDE;
                }
            }
        }

        double top    = *std::max_element(logs.begin(), logs.end());
        double sum    = 0.0;
        double spread = 0.0;
        for (const double v : logs) {
            sum += std::exp((v - top) / heat);
        }
        for (double & v : logs) {
            v = (v - top) / heat - std::log(sum);
            spread -= v * std::exp(v);
        }
        top = -std::log(sum);

        const auto vote = echo.ask(b.words);
        int32_t said = (int32_t) (std::find(ids + depth * WIDE, ids + (depth + 1) * WIDE, vote.word) - (ids + depth * WIDE));
        if (vote.word < 0) {
            said = -1;
        }

        std::array<float, INPUTS> x = {
            depth / 15.0f,
            depth ? 0.0f : 1.0f,
            before >= 0 ? 1.0f : 0.0f,
            vote.length / common_dflash2_echo::REACH,
            vote.share,
            std::log1p(vote.count) / 4.0f,
            (float) spread / 2.0f,
            doubt / 2.0f,
            0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f, 0.0f,
        };

        const int32_t count = said == WIDE ? WIDE + 1 : WIDE;
        b.children.reserve(count + 1);
        double hopes  = 0.0;
        double draws  = 0.0;
        double afters = 0.0;

        for (int32_t k = 0; k <= count; ++k) {
            const bool   rest  = k == count;
            const bool   extra = !rest && k == WIDE;
            const double log_v = rest ? -2.0 : extra ? -6.0 : std::max(logs[k], -12.0);
            x[8]  = rest ? 0.0f : (float) (log_v / 4.0);
            x[9]  = rest ? 0.0f : (float) ((log_v - top) / 4.0);
            x[10] = rest || extra ? 0.0f : (float) std::exp(log_v);
            x[11] = (!rest && k == said) ? 1.0f : 0.0f;
            x[12] = rest || extra ? 0.0f : k / 16.0f;
            x[13] = extra ? 1.0f : 0.0f;
            x[14] = rest ? 1.0f : 0.0f;

            const auto y = judge(x);
            const double draw_scale = draw_temp_scale > 1e-4f ? (double) draw_temp_scale : 1.0;
            child_t c;
            c.id    = extra ? vote.word : rest ? -1 : ids[depth * WIDE + k];
            c.hope  = std::exp(log_v + y[0]);
            c.draw  = rest ? 0.0 : std::exp((log_v + y[1]) / draw_scale);
            c.kept  = 1.0f / (1.0f + std::exp(-y[2]));
            c.after = std::exp(log_v + y[3]);

            hopes += c.hope;
            draws  = std::max(draws, c.draw);
            afters += c.after;
            b.children.push_back(c);
        }

        const double least = draws / 50.0;
        draws = 0.0;
        for (const auto & c : b.children) {
            if (c.draw >= least) {
                draws += c.draw;
            }
        }
        for (auto & c : b.children) {
            c.hope /= hopes;
            c.draw  = (c.draw >= least && draws > 0.0) ? c.draw / draws : 0.0;
            c.after /= afters;
        }
        b.children.pop_back();

        // Ядерное отсечение хвоста в распределении розыгрыша снижает срывы длинных цепочек, не меняя целевое распределение.
        if (draw_top_p > 0.0f && draw_top_p < 1.0f && b.children.size() > 1 && draws > 0.0) {
            std::array<int32_t, WIDE + 1> order_idx = {};
            const int32_t n_ch = (int32_t) b.children.size();
            for (int32_t k = 0; k < n_ch; ++k) {
                order_idx[k] = k;
            }
            std::sort(order_idx.begin(), order_idx.begin() + n_ch, [&](int32_t ia, int32_t ib) {
                return b.children[ia].draw > b.children[ib].draw;
            });
            double acc_p = 0.0;
            bool   cut   = false;
            for (int32_t s = 0; s < n_ch; ++s) {
                const int32_t k = order_idx[s];
                if (cut) {
                    b.children[k].draw = 0.0;
                } else {
                    acc_p += b.children[k].draw;
                    if (acc_p >= (double) draw_top_p) {
                        cut = true;
                    }
                }
            }
            if (acc_p > 0.0) {
                for (auto & c : b.children) {
                    c.draw /= acc_p;
                }
            }
        }
    }

    static void offer(branch_t & b) {
        b.next  = -1;
        b.worth = 0.0f;
        if (b.draws && b.drawn < 0) {
            for (const auto & c : b.children) {
                b.worth += (float) (c.draw * c.kept) * b.reach;
            }
            return;
        }
        const float lost = b.drawn < 0 ? 1.0f : 1.0f - b.children[b.drawn].kept;
        for (int32_t k = 0; k < (int32_t) b.children.size(); ++k) {
            const child_t & c     = b.children[k];
            const float     worth = b.reach * (float) (b.drawn < 0 ? c.hope : lost * c.after);
            if (!c.used && worth > b.worth) {
                b.next  = k;
                b.worth = worth;
            }
        }
    }

    // Строит дерево размером до `most` узлов (<= 32) и топологически упорядочивает его по неубыванию глубины (BFS),
    // чтобы позиции в llama_batch были монотонными и маска предков помещалась в uint32_t.
    template <typename Rng>
    void build_bfs(
            llama_token                  anchor_token,
            const llama_token          * ids,
            const float                * scores,
            double                       temperature,
            int32_t                      most,
            int32_t                      max_depth,
            const std::array<float, 3> & floors,
            Rng                        & rng,
            common_speculative_tree    & out_tree,
            float                        draw_temp_scale = 1.0f,
            float                        draw_top_p      = 1.0f) {
        out_tree.clear();
        branches.clear();
        raw_nodes.clear();

        most      = std::min<int32_t>(most, 32);
        max_depth = std::min<int32_t>(max_depth, ROWS);
        if (most < 2 || max_depth < 1) {
            return;
        }

        branches.reserve(most);
        raw_nodes.reserve(most);

        const double heat = temperature > 0.0 ? temperature : 1.0;

        auto plant = [&](llama_token id, int32_t parent, int32_t before, float reach) {
            raw_node_t node;
            branch_t   b;
            node.id     = id;
            node.parent = parent;
            b.reach     = reach;
            if (parent >= 0) {
                node.depth = raw_nodes[parent].depth + 1;
                b.words    = branches[parent].words;
                b.words.push_back(id);
            }
            if (node.depth < max_depth) {
                weigh(b, node.depth, ids, scores, before, heat, draw_temp_scale, draw_top_p);
                b.draws = temperature > 0.0 &&
                    std::count_if(b.children.begin(), b.children.end(),
                                  [](const child_t & c) { return c.draw > 0.0; }) > 1;
                offer(b);
            }
            raw_nodes.push_back(std::move(node));
            branches.push_back(std::move(b));
        };

        plant(anchor_token, -1, 0, 1.0f);

        for (int32_t count = 1; count < most; ++count) {
            const int32_t at = (int32_t) (std::max_element(
                branches.begin(), branches.end(),
                [](const branch_t & a, const branch_t & b) { return a.worth < b.worth; }) - branches.begin());
            float worth = branches[at].worth;
            if (worth <= 0.0f || (count % 8 == 0 && count / 8 <= 3 && worth <= floors[count / 8 - 1])) {
                break;
            }
            branch_t & b    = branches[at];
            int32_t    pick = b.next;
            if (pick < 0) {
                double roll = std::uniform_real_distribution<double>(0.0, 1.0)(rng);
                for (int32_t k = 0; k < (int32_t) b.children.size() && roll >= 0.0; ++k) {
                    if (b.children[k].draw > 0.0) {
                        pick = k;
                        roll -= b.children[k].draw;
                    }
                }
                b.drawn             = pick;
                worth               = b.reach * b.children[pick].kept;
                raw_nodes[at].drawn = count;
                for (const auto & c : b.children) {
                    if (c.draw > 0.0) {
                        raw_nodes[at].odds.emplace_back(c.id, c.draw);
                    }
                }
            }
            b.children[pick].used = true;
            offer(b);
            const llama_token child_id = b.children[pick].id;
            plant(child_id, at, pick < WIDE ? pick : -1, worth);
        }

        const int32_t n_nodes = (int32_t) raw_nodes.size();
        if (n_nodes <= 1) {
            return;
        }

        // Стабильная сортировка по глубине переводит дерево в BFS-порядок (pos не убывает, parent < child).
        std::array<int32_t, 32> order = {};
        std::array<int32_t, 32> inv   = {};
        for (int32_t i = 0; i < n_nodes; ++i) {
            order[i] = i;
        }
        std::stable_sort(order.begin(), order.begin() + n_nodes, [&](int32_t a, int32_t b) {
            return raw_nodes[a].depth < raw_nodes[b].depth;
        });
        for (int32_t new_i = 0; new_i < n_nodes; ++new_i) {
            inv[order[new_i]] = new_i;
        }

        out_tree.n_horizon = max_depth;
        out_tree.nodes.resize(n_nodes);
        for (int32_t new_i = 0; new_i < n_nodes; ++new_i) {
            const auto & src = raw_nodes[order[new_i]];
            auto &       dst = out_tree.nodes[new_i];
            dst.id     = src.id;
            dst.depth  = src.depth;
            dst.parent = src.parent < 0 ? -1 : inv[src.parent];
            dst.drawn  = src.drawn < 0 ? -1 : inv[src.drawn];
            dst.mask   = (dst.parent < 0 ? 0u : out_tree.nodes[dst.parent].mask) | (1u << new_i);
            dst.odds.clear();
            if (!src.odds.empty()) {
                dst.odds.reserve(src.odds.size());
                for (const auto & kv : src.odds) {
                    dst.odds.push_back({ kv.first, 0.0f, (float) kv.second });
                }
            }
        }
    }
};
