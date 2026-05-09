FROM node:20-alpine

WORKDIR /app

ENV NODE_ENV=production \
    TELEPROXY_HOST=0.0.0.0 \
    TELEPROXY_PORT=47873 \
    TELEPROXY_CONTROL_PORT=47874 \
    TELEPROXY_STATE_FILE=/data/state.json \
    TELEPROXY_LOG_DIR=/data/logs

COPY package.json package-lock.json ./
COPY dist ./dist

RUN mkdir -p /data/logs && chown -R node:node /app /data

USER node

EXPOSE 47873 47874

CMD ["node", "dist/daemon.js"]
