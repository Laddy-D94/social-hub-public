FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN chown -R node:node /app

USER node

ENV PORT=8788
ENV HOST=127.0.0.1

EXPOSE 8788

CMD ["npm", "run", "mcp:http"]
