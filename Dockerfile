FROM node:24-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
# Applied at startup as the cornellius role
COPY drizzle ./drizzle
# The node user is uid 1000, the same as mine on lomos-local, so files in ~/study/ stay mine
USER node
CMD ["node", "src/index.ts"]
