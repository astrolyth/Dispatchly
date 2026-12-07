FROM node:26-alpine AS web
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ ./
RUN npm run build

FROM node:26-alpine AS api
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci
COPY backend/ ./
RUN npm run build

FROM node:26-alpine
WORKDIR /app/backend
ENV NODE_ENV=production
COPY backend/package*.json ./
RUN npm ci --omit=dev
COPY --from=api /app/backend/dist ./dist
COPY --from=web /app/frontend/dist /app/frontend/dist
RUN mkdir -p uploads && chown -R node:node /app
USER node
EXPOSE 3001
CMD ["sh", "-c", "node --enable-source-maps dist/src/db/migrate.js up && node --enable-source-maps dist/src/index.js"]
