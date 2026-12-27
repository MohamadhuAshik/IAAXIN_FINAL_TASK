FROM node:22-bookworm-slim

# Install Temporal CLI so `temporal server start-dev` runs inside the same container
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl ca-certificates \
  && ARCH="$(dpkg --print-architecture)" \
  && curl -fsSL "https://temporal.download/cli/archive/latest?platform=linux&arch=${ARCH}" -o /tmp/temporal.tar.gz \
  && tar -xzf /tmp/temporal.tar.gz -C /usr/local/bin temporal \
  && chmod +x /usr/local/bin/temporal \
  && rm -rf /tmp/temporal.tar.gz /var/lib/apt/lists/* \
  && temporal --version

WORKDIR /app

COPY package*.json ./

RUN npm ci --fetch-retries=5 --fetch-retry-mintimeout=20000 --fetch-retry-maxtimeout=120000

COPY . .

CMD ["node", "temporal/start-docker.js"]
