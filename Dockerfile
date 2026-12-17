# Tiny image: the app has zero npm dependencies.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production DATA_DIR=/data
# Railway mounts volumes as root, so the app runs as root inside the container.
COPY package.json ./
COPY src ./src
COPY public ./public
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${PORT:-3000}/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
