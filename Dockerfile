# The board as one image: the server and the built web app. It has no runner.
FROM node:24-bookworm-slim AS build
WORKDIR /app
# The lockfile pins three git dependencies as ssh URLs; npm ci needs git and HTTPS for them.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && apt-get clean \
  && git config --global url."https://github.com/".insteadOf "ssh://git@github.com/"
COPY package.json package-lock.json ./
COPY platform/package.json platform/
COPY server/package.json server/
COPY runner/package.json runner/
COPY web/package.json web/
RUN npm ci
COPY . .
RUN npm run build -w web && npm run build -w server

FROM node:24-bookworm-slim
# The board makes its kept clones with git.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
  && apt-get clean
WORKDIR /app
COPY --from=build --chown=node:node /app /app
# Kept clones live under BOARD_HOME, which a volume holds in the compose file.
ENV NODE_ENV=production BOARD_HOME=/data PORT=4100
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4100)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
# Operator commands run in this container: `npm run user:add -w server -- <email>`.
CMD ["node", "server/dist/src/server.js"]
