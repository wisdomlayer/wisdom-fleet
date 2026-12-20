# The sandbox image for Wisdom Fleet workers: Node, git and the three harnesses.
# Build it with `fleet sandbox build`. A project that needs more tools (Python, a database
# client, its own build chain) adds them in .fleet/Dockerfile, starting FROM this image; the
# fleet builds that one instead when it exists.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates curl ripgrep procps less openssh-client \
 && rm -rf /var/lib/apt/lists/*

ARG CLAUDE_CODE_VERSION=latest
ARG CODEX_VERSION=latest
ARG PI_VERSION=latest
RUN npm install -g \
      @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
      @openai/codex@${CODEX_VERSION} \
      @earendil-works/pi-coding-agent@${PI_VERSION} \
 && npm cache clean --force

# Harnesses do not update themselves inside a sandbox; rebuild the image instead.
ENV DISABLE_AUTOUPDATER=1 \
    PI_SKIP_VERSION_CHECK=1

# Not root: Claude Code refuses to run without permission prompts as root, and the agent
# should not own the container. The fleet mounts a private home at /home/agent.
RUN mkdir -p /home/agent /workspace && chown node:node /home/agent /workspace
USER node
WORKDIR /workspace
CMD ["sleep", "infinity"]
