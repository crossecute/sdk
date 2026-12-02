FROM node:22-bookworm-slim

ARG SDK_VERSION=0.7.2
RUN npm install --global --ignore-scripts --no-audit --no-fund "@crossecute/sdk@${SDK_VERSION}" \
 && mkdir -p /var/lib/crossecute-archive \
 && chown node:node /var/lib/crossecute-archive

COPY --chmod=0755 run.sh /usr/local/bin/crossecute-archive-run

USER node
VOLUME /var/lib/crossecute-archive
ENTRYPOINT ["crossecute-archive-run"]
CMD ["/etc/crossecute/archive"]
