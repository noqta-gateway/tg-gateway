FROM node:22-slim
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev || npm install --omit=dev
COPY server.mjs ./
ENV PORT=7860
EXPOSE 7860
CMD ["node", "server.mjs"]
