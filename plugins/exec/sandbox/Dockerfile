FROM node:22-alpine

# System packages — comprehensive dev toolchain
RUN apk add --no-cache \
    python3 py3-pip py3-setuptools \
    git curl wget jq \
    bash coreutils grep sed gawk findutils \
    make gcc g++ musl-dev linux-headers \
    procps htop tree file less vim \
    openssh-client ca-certificates \
    tar gzip bzip2 xz zip unzip \
    && ln -sf python3 /usr/bin/python \
    && pip3 install --no-cache-dir --break-system-packages \
       requests pyyaml

# Create non-root user for execution
RUN adduser -D -h /workspace -s /bin/bash sandbox \
    && mkdir -p /workspace /tmp/sandbox \
    && chown sandbox:sandbox /workspace /tmp/sandbox

WORKDIR /workspace

# Default: run as non-root
USER sandbox

CMD ["bash"]
