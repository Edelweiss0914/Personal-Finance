FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci && ls node_modules | grep recharts || echo "RECHARTS MISSING"
COPY . .
RUN npm run build

FROM nginx:alpine
COPY --from=build /app/dist /usr/share/nginx/html
EXPOSE 80
