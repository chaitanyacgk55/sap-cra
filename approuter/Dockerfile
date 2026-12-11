FROM node:20-alpine

WORKDIR /app

# Install only the approuter runtime
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

# Routing + auth config
COPY xs-app.json ./

ENV PORT=5000
EXPOSE 5000

CMD ["npm", "start"]
