# Build and test environment. Node 22 matches the version used in CI.
FROM node:22-alpine

WORKDIR /app

# The project has no npm dependencies; only the sources and fixtures are needed.
COPY package.json build.mjs index.html ./
COPY src ./src
COPY test ./test

CMD ["node", "--test"]
