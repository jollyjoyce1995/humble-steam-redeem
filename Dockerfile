FROM node:25-bookworm-slim

WORKDIR /app

# Copy package manifests and install dependencies
COPY package.json bun.lock* ./
RUN npm install --omit=dev

# Install Playwright Chromium and its OS dependencies
RUN npx playwright install --with-deps chromium

# Copy application source and web UI assets
COPY tsconfig.json ./
COPY src ./src
COPY public ./public

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DATA_DIR=/app/data
ENV HUMBLE_HEADLESS=true

RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 3000

CMD ["node", "src/index.ts"]
