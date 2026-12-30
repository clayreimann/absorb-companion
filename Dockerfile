FROM node:24-alpine

WORKDIR /opt/absorb-companion
COPY server.mjs series.mjs podcasts.mjs together.mjs ./

# The companion listens on loopback unless told otherwise, which a container cannot be reached on.
ENV ABSORB_COMPANION_HOST=0.0.0.0 ABSORB_COMPANION_DATA=/data
VOLUME /data
EXPOSE 8787

# Long timeout: until the server has answered once, this asks it what kind it is and can wait up to 40 seconds.
HEALTHCHECK --interval=30s --timeout=50s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (Number(process.env.ABSORB_COMPANION_PORT) || 8787) + '/capabilities', { signal: AbortSignal.timeout(45000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "server.mjs"]
