# OALink proxy image: zero-dependency Node.js service (oalink.mjs only).
FROM node:24-alpine

ENV NODE_ENV=production \
    OALINK_HOST=0.0.0.0 \
    OALINK_PORT=8787

WORKDIR /app

# Only the single runtime file is needed (see README: "部署只需要这一个文件").
COPY oalink.mjs ./

RUN addgroup -S oalink && adduser -S -G oalink oalink
USER oalink

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${OALINK_PORT}/healthz" >/dev/null 2>&1 || exit 1

# Configuration (OPENAI_*, OALINK_API_KEY, ...) is injected at runtime via env_file.
CMD ["node", "/app/oalink.mjs"]
