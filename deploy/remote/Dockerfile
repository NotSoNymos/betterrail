FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-fund --no-audit && npm cache clean --force
COPY relay.mjs edge.mjs ./
USER node
EXPOSE 8080
CMD ["node","relay.mjs"]
