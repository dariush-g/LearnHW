# The HTTP API. It has no dependencies beyond Node and the docker CLI,
# which it uses to start one runner container per request.
FROM node:22-alpine
RUN apk add --no-cache docker-cli
WORKDIR /app
COPY server.mjs ./
EXPOSE 8787
CMD ["node", "server.mjs"]
