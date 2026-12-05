# Build context is the repository root (see docker-compose.yml): the frontend
# imports the shared design system from ../packages/ui.
FROM node:22-alpine AS builder

WORKDIR /app

COPY packages/ui ./packages/ui
COPY frontend/package*.json ./frontend/
WORKDIR /app/frontend
RUN npm ci

COPY frontend/ ./
RUN npm run build

# ── Production stage ──────────────────────────────────────────────────────────
FROM nginx:alpine AS production

COPY --from=builder /app/frontend/dist /usr/share/nginx/html
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]
