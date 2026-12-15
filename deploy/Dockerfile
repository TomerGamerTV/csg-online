# Car Stealing Online community server, headless, in a container.
#
# Build from the repository root:
#   docker build -f deploy/Dockerfile -t cso-server .
# The server folder (server.json, mods/, resources/, data/) is the volume /srv/cso. Make one first:
#   docker run --rm -v cso-data:/srv/cso cso-server init . --lan
# See deploy/docker-compose.yml and README.md "Running headless".
FROM node:22-alpine

# No dependencies to install: only the package itself.
WORKDIR /opt/cso-server
COPY package.json LICENSE ./
COPY bin ./bin
COPY src ./src
COPY spec ./spec

# A user of its own; it owns only the server folder.
RUN addgroup -S cso && adduser -S -G cso -H -h /srv/cso cso \
 && mkdir -p /srv/cso && chown cso:cso /srv/cso && chmod 750 /srv/cso
USER cso
WORKDIR /srv/cso
VOLUME ["/srv/cso"]

ENV NODE_ENV=production \
    HEADLESS=1
# Game port (TCP, and UDP for the status ping), content port (mods, /health).
EXPOSE 7777/tcp 7777/udp 7778/tcp

# Asks the running server for its status line over TCP; exit 0 when it answers.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "/opt/cso-server/bin/cso-server.mjs", "status", "--timeout", "3000"]

# SIGTERM (docker stop) tells players, saves data and exits 0; SIGHUP (docker kill -s HUP) reloads server.json.
STOPSIGNAL SIGTERM
ENTRYPOINT ["node", "/opt/cso-server/bin/cso-server.mjs"]
CMD ["start", "--headless"]
