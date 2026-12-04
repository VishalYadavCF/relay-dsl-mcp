# Local / test image for the relay-dsl MCP server. No auth: see src/server.ts, never point it at prod.
#
#   docker build -t relay-dsl-mcp .
#   docker run -d --name relay-dsl-mcp -p 127.0.0.1:3977:3977 \
#     -e RELAY_API_BASE_URL=http://host.docker.internal:8096/workflowsvc \
#     -e RELAY_MERCHANT_ID=1 -e RELAY_USER_ID=1 -e MCP_SECRET=<24+ url-safe chars> relay-dsl-mcp
#
# Or as your own sandbox merchant through the merchant gateway (defaults to the sandbox gateway). The token file is
# re-read on every call, so paste a fresh dashboard token into it when it expires; no restart needed:
#   docker run -d --name relay-dsl-mcp -p 127.0.0.1:3977:3977 \
#     -v "$PWD/.data/merchant-token:/run/relay-token:ro" -e RELAY_AUTH_TOKEN_FILE=/run/relay-token \
#     -e MCP_SECRET=<24+ url-safe chars> relay-dsl-mcp
#
# Behind a TLS-intercepting proxy, drop its CA bundle at ./extra-ca.pem (gitignored) before building so npm ci
# can reach the registry.
FROM node:24.22.1-alpine
WORKDIR /app
COPY package.json package-lock.json extra-ca.pe[m] ./
RUN if [ -f extra-ca.pem ]; then export NODE_EXTRA_CA_CERTS=/app/extra-ca.pem; fi \
 && npm ci --no-audit --no-fund \
 && rm -f extra-ca.pem
COPY tsconfig.json ./
COPY src ./src
USER node
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3977 RELAY_STORE=api
EXPOSE 3977
CMD ["node", "--import", "tsx", "src/server.ts"]
