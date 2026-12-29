FROM --platform=$BUILDPLATFORM oven/bun:1.4.4-alpine AS build
WORKDIR /app
COPY proxy.ts server.ts ./
RUN bun build server.ts --target=bun --minify --outfile server.js

FROM oven/bun:1.4.4-alpine
WORKDIR /app
COPY --from=build /app/server.js ./
USER bun
EXPOSE 8090 8091
CMD ["bun", "--smol", "server.js"]
