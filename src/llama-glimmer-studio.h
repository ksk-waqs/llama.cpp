#pragma once

#include "ggml-backend.h"

#include <cstdlib>
#include <cstring>
#include <memory>

inline bool llama_glimmer_studio_requested() {
    const char * mode = std::getenv("LLAMA_GLIMMER_STUDIO");
    return mode && std::strcmp(mode, "1") == 0;
}

struct llama_glimmer_file;
std::shared_ptr<llama_glimmer_file> llama_glimmer_open(int fd);

struct llama_glimmer_studio {
    virtual ~llama_glimmer_studio() = default;
    virtual void prepare() = 0;
    virtual void finish() = 0;
    virtual bool copy(ggml_backend_t backend, const ggml_tensor * src, ggml_tensor * dst) = 0;
};
