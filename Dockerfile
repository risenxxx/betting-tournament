FROM node:26.15.0-alpine3.25 AS base
RUN npm install --global pnpm@12.29.0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./

FROM base AS build
RUN pnpm install --frozen-lockfile
COPY .swcrc ./
COPY src ./src
RUN pnpm build

FROM base AS production-dependencies
RUN pnpm install --frozen-lockfile --prod

FROM node:26.15.0-alpine3.25
ENV NODE_ENV=production
WORKDIR /app
COPY package.json ./
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
CMD ["node", "--enable-source-maps", "dist/main.js"]
