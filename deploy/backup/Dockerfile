# The `backup` service of docker-compose.yml, and its restore: pg_dump, pg_restore, psql, rclone and age (for the
# optional encryption), without the Postgres server binaries or contrib extensions. Its Postgres major version
# follows the compose file's postgres service: pg_dump refuses a newer server.
FROM postgres:18.6-alpine3.24@sha256:77f585114c32fbca283dc835b0596f4e52b51b4c6662d7810b2f4084f60a1873 AS pg

FROM alpine:3.24
COPY --from=pg /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /usr/local/bin/
COPY --from=pg /usr/local/lib/libpq.so* /usr/local/lib/
RUN set -eux; \
    apk add --no-cache --virtual .scan-deps pax-utils; \
    runDeps="$( \
      scanelf --needed --nobanner --format '%n#p' \
        /usr/local/bin/pg_dump /usr/local/bin/pg_restore /usr/local/bin/psql /usr/local/lib/libpq.so* \
      | tr ',' '\n' \
      | sort -u \
      | awk 'NF && system("[ -e /usr/local/lib/" $1 " ]") != 0 { print "so:" $1 }' \
    )"; \
    apk add --no-cache rclone age ca-certificates $runDeps; \
    apk del --no-network .scan-deps; \
    addgroup -g 70 -S postgres; \
    adduser -u 70 -S -D -G postgres postgres; \
    pg_dump --version; pg_restore --version; psql --version
COPY --chmod=755 backup.sh restore.sh /usr/local/bin/
# This entrypoint replaces the image's own, which is what steps down from root.
USER postgres
ENTRYPOINT ["/usr/local/bin/backup.sh"]
