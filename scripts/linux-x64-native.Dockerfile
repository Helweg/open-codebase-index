# syntax=docker/dockerfile:1
# Copy only the pinned Rust toolchain; all C/C++ compilation and linking use Jammy.
FROM rust:1.97.1-slim-bookworm@sha256:39f68a3e8e3ff425f8945ffa91128e60ff930d53e17fbb5214e95824bdd46f1b AS rust
FROM ubuntu:22.04@sha256:9040fa528ca1bf83869d9572c53fa2047335e980ac5606774b369d3363d97591 AS build
COPY --from=rust /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=rust /usr/local/rustup/toolchains/ /opt/rust/
RUN set -eux; \
    test "$(dpkg --print-architecture)" = amd64; \
    snapshot=https://snapshot.ubuntu.com/ubuntu/20261224T000000Z/; \
    printf 'deb %s %s main universe\n' "$snapshot" jammy "$snapshot" jammy-updates "$snapshot" jammy-security > /etc/apt/sources.list; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-get install -y --no-install-recommends gcc-12 g++-12 libc6-dev; \
    dpkg-query -W gcc-12 g++-12 binutils libc6 libc6-dev libgcc-s1 libstdc++6; \
    rm -rf /var/lib/apt/lists/*
# GCC 12 provides the AVX-512 FP16 intrinsics used by usearch's simsimd.
ENV PATH="/opt/rust/1.97.1-x86_64-unknown-linux-gnu/bin:$PATH" \
    CC=gcc-12 CXX=g++-12 CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER=gcc-12 \
    RUSTFLAGS="-C target-cpu=generic"
WORKDIR /src
COPY Cargo.toml Cargo.lock build.rs ./
COPY src/ src/
COPY queries/ queries/
COPY vendor/ vendor/
RUN --mount=type=cache,target=/root/.cargo/registry \
    rustc --version --verbose && \
    cargo build --locked --release --target x86_64-unknown-linux-gnu && \
    install -Dm755 target/x86_64-unknown-linux-gnu/release/libcodebase_index_native.so \
      /out/codebase-index-native.linux-x64-gnu.node

FROM scratch
COPY --from=build /out/ /
