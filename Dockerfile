# The whole game in one image: the Node game server, which also serves the built browser client.
#   docker build -t tanking-game .
#   docker run -p 8080:8080 tanking-game      then open http://localhost:8080

# Build stage. Its output is plain JS, so it runs on the build machine's own platform even when building for others.
FROM --platform=$BUILDPLATFORM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# Runtime stage: only Node, the bundled server and the static client files.
FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080 STATIC_DIR=/app/dist
COPY --from=build /app/dist ./dist
COPY --from=build /app/dist-server/server.mjs ./server.mjs
USER node
EXPOSE 8080
CMD ["node", "server.mjs"]
