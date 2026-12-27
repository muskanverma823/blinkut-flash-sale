
FROM node:22-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src

RUN npm run build

FROM node:22-alpine

WORKDIR /app

ENV NODE_ENV=production

RUN apk add --no-cache nginx

COPY package*.json ./
RUN npm install --omit=dev

COPY --from=build /app/dist ./dist

COPY nginx.conf /etc/nginx/nginx.conf
COPY start-all.sh /app/start-all.sh

RUN chmod +x /app/start-all.sh

EXPOSE 10000

CMD ["/app/start-all.sh"]
