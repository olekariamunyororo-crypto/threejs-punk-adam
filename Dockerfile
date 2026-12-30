# syntax=docker/dockerfile:1
# Static Vite + Three.js build served by nginx.
# Image: ghcr.io/olekariamunyororo-crypto/threejs-punk-adam

# --- build ---
FROM node:20-alpine AS build
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY index.html vite.config.js ./
COPY engine ./engine
COPY public ./public
COPY src ./src

RUN npm run build

# --- runtime ---
FROM nginx:1.27-alpine AS runtime

COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD wget -qO- http://127.0.0.1/ >/dev/null || exit 1

CMD ["nginx", "-g", "daemon off;"]
