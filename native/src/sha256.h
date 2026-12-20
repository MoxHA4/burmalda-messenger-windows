// Self-contained SHA-256 (FIPS 180-4) used for appKey = SHA256(normalized full image path).
// Kept portable so the exact same code is exercised by Linux host tests and the Windows build.
#pragma once

#include <cstddef>
#include <cstdint>
#include <string>

namespace bma {

class Sha256 {
public:
    Sha256();
    void update(const void *data, size_t len);
    // Finalizes and returns 64 lowercase hex characters. Call once.
    std::string finalHex();

private:
    void transform(const uint8_t block[64]);

    uint32_t h_[8];
    uint64_t totalBytes_;
    uint8_t buf_[64];
    size_t bufLen_;
};

std::string sha256Hex(const std::string &data);

} // namespace bma
