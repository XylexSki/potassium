FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY scripts ./scripts
RUN node scripts/fetch-webblox.mjs
COPY . .
CMD ["node", "server.js"]
