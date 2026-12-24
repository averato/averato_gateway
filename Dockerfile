# The Averato gateway, on its own (github.com/averato/averato_gateway). Build context: this repository.
#   docker build -t averato-gateway .                               # contracts from ./contracts (e.g. a git submodule)
#   docker build -t averato-gateway .        # without ./contracts: fetched from averato_contracts at CONTRACTS_REF
# The deployment, the system keys and the keystore come from a mounted folder (GATEWAY_DEPLOYMENT, GATEWAY_SYSTEM_KEYS,
# GATEWAY_KEYSTORE); keys are never part of the image.
FROM node:22-slim
ARG CONTRACTS_REF=d42068dd138569177edd39249eaf21c8eed16633
WORKDIR /app/gateway
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund --ignore-scripts
COPY . ./
RUN if [ ! -f contracts/AverToken.aes ]; then \
      test -n "$CONTRACTS_REF" || { echo "no contracts: add ./contracts or pass --build-arg CONTRACTS_REF"; exit 1; }; \
      apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/* \
      && git clone https://github.com/averato/averato_contracts.git /tmp/c && git -C /tmp/c checkout "$CONTRACTS_REF" \
      && rm -rf contracts && cp -r /tmp/c/contracts ./contracts && rm -rf /tmp/c; fi
RUN chmod -R a+rX contracts
USER node
EXPOSE 8140
CMD ["node", "src/server.mjs"]
