FROM oven/bun:1.4.5-alpine

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

COPY protocol.ts operationQueue.ts driveClient.ts packageArchive.ts uploadArchive.ts app.ts server.ts ./

USER bun
EXPOSE 8080

CMD ["bun", "server.ts"]
