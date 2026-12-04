FROM node:20-alpine
WORKDIR /app
COPY package.json server.js cleaner.js recipes.json keys.example.json ./
RUN npm install --omit=dev
ENV HUB_URL=https://botpouch.com
ENTRYPOINT ["node", "server.js"]
