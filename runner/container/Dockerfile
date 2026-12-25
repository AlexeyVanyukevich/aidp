# The default image of an isolated run's container. A project's own image is built FROM this one,
# which hands it the `board.image` label the runner builds this with.
FROM node:24-bookworm
ARG CLAUDE_SERIES
ARG TSX_VERSION

# git, a Docker daemon for the run's private use, and the system libraries Chromium needs.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git iptables \
  && install -m 0755 -d /etc/apt/keyrings \
  && curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" > /etc/apt/sources.list.d/docker.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin \
  && npx -y playwright@1 install-deps chromium \
  && rm -rf /var/lib/apt/lists/*

# Its install script puts the native binary in place, and npm runs none it was not told to.
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code "@anthropic-ai/claude-code@${CLAUDE_SERIES}"

# The hooks run from the board's mounted `runner` and `platform`: these are what their imports
# resolve to from there. The git settings are the container's alone.
RUN mkdir -p /board/run /board/claude /board/worktree /board/linked /board/runner /board/platform \
  && cd /board \
  && npm install --no-save --no-package-lock "tsx@${TSX_VERSION}" \
  && mkdir -p node_modules/@board \
  && ln -s ../../platform node_modules/@board/platform \
  && chown node:node /board/run /board/claude /board/worktree /board/linked \
  && usermod -aG docker node \
  && git config --system safe.directory '*' \
  && git config --system 'url.https://github.com/.insteadOf' 'ssh://git@github.com/'

ENV CLAUDE_CONFIG_DIR=/board/claude
USER node
