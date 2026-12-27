#ifdef NDEBUG
#undef NDEBUG
#endif

#include "speculative-tree.h"

#include <algorithm>
#include <cassert>
#include <cstdio>
#include <numeric>

// Тот же вызов, что и у DFlash-2: последний токен ещё не вставлен в prompt.
static void follow(common_dflash2_echo & echo, const llama_tokens & tokens) {
    assert(!tokens.empty());
    echo.follow({ tokens.begin(), tokens.end() - 1 }, tokens.back());
}

static void check(const common_dflash2_echo & echo, const llama_tokens & tokens) {
    common_dflash2_echo fresh;
    fresh.follow(tokens, LLAMA_TOKEN_NULL);
    assert(echo.text == tokens);
    assert(echo.places == fresh.places);
    assert(echo.ask({}).word == fresh.ask({}).word);
    int32_t matched, expected_match;
    llama_tokens burst, expected;
    echo.propose_burst(15, matched, burst);
    fresh.propose_burst(15, expected_match, expected);
    assert(matched == expected_match && burst == expected);
}

int main() {
    llama_tokens original(96);
    std::iota(original.begin(), original.end(), 100);
    std::copy_n(original.begin() + 4, 24, original.end() - 24);

    common_dflash2_echo echo;
    follow(echo, original);
    assert(echo.ask({}).word == 128);
    auto edited = original;
    edited[28] = 911;
    follow(echo, edited);
    int32_t matched;
    llama_tokens burst;
    echo.propose_burst(15, matched, burst);
    assert(matched == 24 && burst.size() == 15 && burst.front() == 911);
    assert(echo.ask({}).word == 911);

    // Меняем каждую позицию без изменения длины, затем увеличиваем длину с правкой внутри.
    for (size_t i = 0; i < original.size(); ++i) {
        auto changed = original;
        changed[i] = 999;
        follow(echo, original);
        follow(echo, changed);
        check(echo, changed);
        follow(echo, original);
        changed.push_back(700);
        follow(echo, changed);
        check(echo, changed);
    }

    // Новый запрос может совпадать по длине с ожидаемым продолжением предыдущего.
    follow(echo, original);
    echo.accept(2);
    echo.reset();
    assert(echo.text.empty() && echo.places.empty() && echo.pending_append == 0);
    edited.insert(edited.end(), { 21, 22, 23 });
    follow(echo, edited);
    check(echo, edited);

    // Откат, новая ветвь, дописывание по одному токену и целыми блоками.
    echo.accept(7);
    llama_tokens history(edited.begin(), edited.begin() + 11);
    follow(echo, history);
    check(echo, history);
    for (uint16_t n = 0; n <= 15; ++n) {
        echo.accept(n);
        for (int i = 0; i <= n; ++i) {
            history.push_back(800 + i);
        }
        follow(echo, history);
        check(echo, history);
    }
    echo.accept(0);
    echo.follow({}, LLAMA_TOKEN_NULL);
    check(echo, {});
    follow(echo, { 7 });
    check(echo, { 7 });
    std::puts("DraftEcho OK");
}
