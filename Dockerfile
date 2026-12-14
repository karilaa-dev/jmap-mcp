FROM oven/bun:1.4.5
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production && mkdir /data && chown bun:bun /data
COPY src ./src
COPY public ./public
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3100 DATABASE_PATH=/data/mail.sqlite
USER bun
EXPOSE 3100
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD bun -e "process.exit((await fetch('http://127.0.0.1:'+process.env.PORT+'/healthz')).ok?0:1)"
CMD ["bun", "src/index.ts"]
