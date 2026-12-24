FROM node:26-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --no-audit --no-fund
COPY src/ src/
COPY tests/ tests/
RUN npm run build

FROM node:26-alpine
ENV HOST=0.0.0.0
ENV PORT=3000
ENV DB_PATH=/app/data/booking.db
WORKDIR /app
COPY --from=builder /app/dist/ dist/
COPY public/ public/
RUN mkdir -p /app/data && chown -R node:node /app/data
VOLUME ["/app/data"]
EXPOSE 3000
USER node
CMD ["node", "dist/src/server.js"]
