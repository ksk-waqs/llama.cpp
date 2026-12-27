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

struct common_dflash2_tree_shape {
    int32_t max_depth  = 0;
    int32_t max_width  = 0;
    int32_t spec_nodes = 0;
};

inline common_dflash2_tree_shape common_dflash2_measure_tree(const common_speculative_tree & tree) {
    common_dflash2_tree_shape s;
    if (tree.empty()) {
        return s;
    }
    std::array<int32_t, 32> per_depth = {};
    for (size_t i = 1; i < tree.nodes.size(); ++i) {
        const int32_t d = tree.nodes[i].depth;
        if (d > 0) {
            s.max_depth = std::max(s.max_depth, d);
            if (d < (int32_t) per_depth.size()) {
                s.max_width = std::max(s.max_width, ++per_depth[d]);
            }
            ++s.spec_nodes;
        }
    }
    return s;
}

// Калиброванные веса компактной сети оценки ветвей дерева (15 -> 32 -> 4, LeakyReLU 0.1).
// Архитектура: проект Sneo (MIT License, Oscar Santana Arias); веса перекалиброваны под
// Muse-Glimmer-1.5-30B-Custom11 + DFlash-2 Lean NVFP4 (русский High, код и ATEM при temp = 0.6).
inline constexpr float common_dflash2_tree_odds_table[] = {
    0.64065f, -0.41314f, -0.40770f, 1.87797f, 0.64371f, 0.22586f, 0.39197f, 1.33056f, -0.36506f, -0.10552f, 0.57386f, -2.18966f,
    -0.16002f, -0.83275f, -0.15014f, -0.05694f, 0.91646f, 0.55257f, 0.63509f, 0.18799f, 0.75708f, -1.42462f, -0.63323f, 0.06949f,
    0.22904f, 0.05005f, -0.18263f, -0.12886f, -1.90020f, -1.26754f, -0.49962f, 0.91416f, 0.34983f, 0.82672f, 0.54538f, 1.34462f,
    0.09653f, -1.38574f, -0.53325f, -0.05619f, -0.33066f, -0.14280f, 0.19630f, -0.09031f, 0.32932f, 0.77437f, -0.55002f, -0.21657f,
    0.75232f, 0.18639f, -0.19716f, 1.40051f, 0.58308f, 0.02031f, 0.12387f, 0.15683f, -0.06752f, -0.22157f, -1.74407f, -1.33501f,
    0.48258f, -0.17018f, 0.04824f, 0.04926f, -0.41932f, -0.05438f, 1.19173f, -0.01228f, -0.05760f, 0.07203f, 0.34577f, 0.11278f,
    0.33034f, -1.13505f, -1.65986f, -0.41850f, 0.18983f, 0.20397f, 0.39146f, 0.05015f, 0.62364f, -0.64015f, 0.25029f, 1.13414f,
    -0.06128f, 0.69163f, 0.95491f, -0.77243f, -0.56800f, -0.18257f, 0.27743f, 0.06964f, 0.19606f, 0.29062f, 0.04600f, 0.02220f,
    -5.37916f, -0.21537f, 0.51299f, 0.29476f, 0.09062f, -0.13126f, 0.00998f, 0.55665f, -0.55216f, -0.29255f, -0.24860f, 0.70654f,
    -0.38941f, -0.06272f, 0.29485f, 1.49856f, 0.28983f, 0.55443f, -0.09864f, -0.61072f, 0.52234f, -0.41137f, -0.01146f, -0.51418f,
    -0.05124f, -0.04106f, 0.54468f, -0.22795f, -0.27075f, 0.20802f, 0.89023f, -0.76996f, -0.02510f, 0.14373f, -0.56859f, 0.21038f,
    -0.45443f, 0.07643f, -0.48856f, -0.19953f, -0.01298f, 0.22398f, 0.22889f, -0.40330f, -0.35425f, -4.37381f, 0.42361f, 0.46413f,
    0.04161f, 0.43325f, 0.48923f, -0.40598f, -0.13541f, -0.45132f, -0.01307f, -0.13905f, -0.09035f, -1.27792f, -0.76305f, 0.67924f,
    0.54454f, -0.19950f, -0.08946f, -0.30646f, 0.26032f, 0.59916f, -1.85368f, 0.43875f, -0.47210f, 0.08961f, 0.28916f, -0.36256f,
    0.46294f, -0.09971f, 0.04868f, -4.95152f, -0.02446f, 0.40569f, 0.16926f, 0.29227f, 0.19871f, -1.03965f, 0.12155f, -0.25917f,
    0.01159f, -0.33107f, -0.54478f, -0.14285f, 0.18938f, -0.46485f, 0.97033f, -0.03259f, -0.22573f, -0.48325f, -1.72254f, 0.01736f,
    0.08856f, 0.03915f, 0.72738f, -0.11420f, -0.29077f, -0.47542f, -0.16145f, -0.65227f, 0.42325f, -0.87036f, -0.07736f, 0.61865f,
    -0.53675f, 0.74269f, 0.70624f, -0.00436f, -0.75456f, 0.24995f, 0.09903f, -0.25921f, -0.69080f, 0.65436f, -0.02675f, -0.22300f,
    -0.98004f, 0.06177f, 0.65908f, -0.32927f, 0.66096f, -0.16662f, 0.20833f, -0.67011f, 0.10316f, 0.22620f, 0.06540f, -0.34750f,
    0.65653f, 0.24062f, -0.09044f, -0.61096f, -2.10886f, -0.68676f, -0.35656f, 0.68312f, 0.67898f, 0.17572f, 0.17186f, -0.44356f,
    0.06294f, -0.44670f, -0.25414f, -0.16449f, 0.16853f, -0.31382f, -1.70527f, 0.32354f, 0.02546f, -0.16263f, 0.65320f, -0.71647f,
    1.05648f, -0.24784f, -0.00203f, -0.99469f, 0.28182f, 0.16140f, 0.64071f, 0.38032f, 0.50739f, 0.64072f, 0.42366f, -0.65846f,
    0.68922f, -0.55358f, 0.07855f, -0.05988f, 0.23930f, 0.19960f, 0.00581f, -0.07365f, -0.58146f, 0.28719f, -0.15423f, 0.00043f,
    0.78038f, -0.53130f, 1.18453f, -0.83285f, 0.56026f, -1.03032f, 0.96082f, -0.55281f, -0.91877f, -0.09702f, -0.06436f, -0.01115f,
    -0.91453f, -0.16690f, -0.01846f, -3.41521f, -0.13783f, 0.67402f, -0.23536f, 0.53650f, 0.46265f, -0.10539f, 1.36986f, 0.02931f,
    0.02953f, 0.05323f, 0.18153f, 0.30889f, -0.02675f, -0.08582f, -5.91075f, -0.25392f, 0.69056f, 0.64132f, 0.20282f, 0.29109f,
    0.30679f, -0.15182f, -0.36708f, 0.36679f, 0.12240f, 0.23809f, 1.32632f, -0.32947f, 0.33314f, -3.45871f, -1.20506f, 0.30569f,
    -0.32009f, -0.00480f, -0.01051f, -1.34001f, 0.30255f, -0.61417f, 0.30758f, 0.01822f, -0.01611f, -0.12100f, 0.07437f, 0.09449f,
    -1.38740f, -0.44943f, 0.66492f, 0.31661f, -0.30781f, 0.16454f, -0.09634f, -0.10051f, 0.45790f, -0.17654f, 0.17469f, 0.17872f,
    -0.02237f, -0.26962f, 0.66986f, 0.24067f, -1.82826f, 0.46954f, -0.81554f, 0.35172f, 0.67181f, -0.12405f, -0.22726f, 0.70319f,
    0.57350f, -0.11234f, -0.68552f, 0.80354f, -0.16166f, -0.29966f, -0.72174f, 0.65896f, 0.64242f, -0.55441f, 0.30648f, -0.24731f,
    0.38669f, -0.45228f, -0.04833f, -1.22288f, 0.74429f, 0.08466f, 0.34551f, -0.23376f, -0.02891f, -0.18539f, -0.07946f, 0.54795f,
    -0.01596f, 0.20325f, 0.09026f, 0.40453f, 0.67640f, -0.18128f, 0.37009f, -0.06158f, -0.10263f, -0.81137f, 0.06957f, -0.18146f,
    -0.14342f, -1.11358f, -0.05260f, -0.36465f, -0.59205f, 0.25403f, 0.60807f, 0.24971f, 0.84044f, 0.06065f, 0.03360f, 0.50027f,
    -0.32718f, -0.06496f, -0.29034f, -0.30918f, -0.59654f, -0.49205f, -0.32712f, -0.71920f, -0.00351f, -0.48915f, -0.17548f, -0.72532f,
    -0.08077f, 0.35915f, 0.09289f, 0.37345f, 0.18739f, 0.25442f, -6.85462f, -0.19460f, 0.43091f, -0.21994f, -0.47848f, 0.33336f,
    -0.38599f, 1.26965f, 0.43310f, -0.05597f, 0.10294f, 0.33358f, -0.09756f, -0.00137f, -0.10850f, -4.57173f, 0.10584f, 0.62377f,
    0.30515f, 0.09377f, -0.07914f, -0.07920f, -0.24656f, 0.11517f, -0.08989f, -0.08292f, 0.17429f, 0.61221f, 0.51886f, -0.16973f,
    -1.18221f, -0.22726f, 0.61198f, 0.12834f, -1.22800f, 0.44190f, -0.80883f, -0.22899f, 0.67998f, 0.18320f, -0.34109f, -0.79720f,
    0.47463f, 0.03236f, -0.05299f, -0.07991f, -1.76368f, -0.43732f, -0.20830f, 0.04900f, 0.80035f, 0.07316f, 0.10055f, -0.37514f,
    -0.21651f, 0.31770f, 0.39989f, 0.03882f, -0.09356f, 0.13087f, -0.19583f, 0.49856f, 0.57656f, -0.15286f, -0.35752f, -0.22739f,
    0.02470f, -0.25516f, -0.14290f, 0.00950f, 0.27937f, 0.22333f, 0.14452f, 0.22813f, 0.04056f, 0.07750f, -0.19148f, -0.05582f,
    -0.09276f, 0.05665f, -0.29966f, 0.54391f, -0.25763f, -0.09756f, 0.10129f, -0.29053f, -1.18994f, 1.00500f, 0.45518f, -0.59528f,
    -0.63123f, -0.59566f, 1.08923f, -1.05550f, -0.26718f, 0.30835f, -0.76279f, 0.84352f, 0.57359f, -0.26238f, -0.17420f, 0.51342f,
    -0.18151f, 0.34031f, -1.11518f, -0.67099f, 0.83906f, 1.50609f, -0.36929f, -0.13833f, -0.19361f, -0.30595f, 0.45028f, -0.01848f,
    -2.89867f, -1.35955f, -0.41034f, 0.39292f, 6.43996f, -1.04111f, 0.80202f, 0.63157f, -0.68908f, -0.43517f, -0.51439f, 0.00032f,
    -0.29083f, 0.10661f, 0.44469f, -0.42014f, 0.34301f, 0.39783f, -0.17676f, -0.13374f, 1.38606f, 0.48286f, -0.30313f, -0.11967f,
    -0.28307f, 0.16034f, 0.74164f, 0.02483f, -0.65040f, -0.01660f, -0.08620f, -0.74633f, 0.02839f, -2.50064f, 0.01755f, -0.40072f,
    0.63588f, 0.02816f, -0.70500f, 0.27305f, 0.25823f, 0.53045f, 0.41413f, -0.20140f, 2.33283f, 0.36834f, 0.29751f, 0.76491f,
    0.01337f, 1.50417f, 0.85662f, -0.85285f, -0.55395f, 0.17951f, 0.35170f, 0.49678f, -0.87632f, 0.04806f, 2.36509f, 0.87894f,
    0.39546f, -0.79001f, -0.89060f, 0.16815f, -0.04298f, -1.40667f, -0.63970f, 2.10646f, 0.23786f, 0.50970f, 0.21072f, -0.81073f,
    0.67265f, -0.13433f, -0.78312f, -0.57796f, -0.78884f, -1.41934f, -0.28538f, -0.20757f, -2.46059f, -1.05259f, -1.78296f, 0.54371f,
    -0.11118f, -0.14516f, 0.71488f, -0.60501f, 0.34086f, -1.01882f, -2.35561f, -1.35736f, 1.58416f, -0.67781f, -0.27340f, -0.33978f,
    -0.59257f, -0.01740f, -0.34676f, -1.27301f, -1.35093f, -0.39256f, 0.27334f, -0.11816f,
};

// Инкрементальный биграммный суффиксный индекс активного контекста.
// Используется как для голосования за продолжения внутри дерева DFlash-2,
// так и для прямого копирования длинных совпадений при правке существующего кода без запуска драфтера.
struct common_dflash2_echo {
    static constexpr int32_t REACH = 24;

    std::unordered_map<uint64_t, std::vector<int32_t>> places;
    std::vector<llama_token> text;
    size_t pending_append = 0;

    static uint64_t pair_of(llama_token a, llama_token b) {
        return ((uint64_t) (uint32_t) a << 32) | (uint32_t) b;
    }

    void reset() {
        places.clear();
        text.clear();
        pending_append = 0;
    }

    // До следующего раунда в историю войдут принятые токены и один токен основной модели.
    void accept(uint16_t n_accepted) {
        pending_append = (size_t) n_accepted + 1;
    }

    void follow(const llama_tokens & prompt, llama_token id_last) {
        const size_t total = prompt.size() + (id_last != LLAMA_TOKEN_NULL ? 1 : 0);
        auto at_new = [&](size_t idx) -> llama_token {
            return idx < prompt.size() ? prompt[idx] : id_last;
        };

        // Пропускаем сравнение префикса 128K только для очередного подтверждённого
        // дописывания в том же запросе. При откате или замене сверяем все токены.
        const size_t appended = std::exchange(pending_append, 0);
        const bool append_only = appended > 0 && text.size() + appended == total;
        if (!text.empty() && (text.size() > total ||
                              text.back() != at_new(text.size() - 1) ||
                              (!append_only && !std::equal(text.begin(), text.end() - 1, prompt.begin())))) {
            reset();
        }

        const size_t same = text.size();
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

        out_tree.nodes.resize(n_nodes);
        int32_t actual_max_depth = 0;
        for (int32_t new_i = 0; new_i < n_nodes; ++new_i) {
            const auto & src = raw_nodes[order[new_i]];
            auto &       dst = out_tree.nodes[new_i];
            dst.id     = src.id;
            dst.depth  = src.depth;
            actual_max_depth = std::max(actual_max_depth, dst.depth);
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
        out_tree.n_horizon = actual_max_depth;
    }
};
