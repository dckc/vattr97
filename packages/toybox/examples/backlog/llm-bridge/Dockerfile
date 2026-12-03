# syntax=docker/dockerfile:1
# The LLM bridge (bridge.js) in a container, for running it without
# installing Claude Code: see compose.yaml and README.md. It needs no packages
# of toybox's, only its own two files and the claude CLI.
ARG NODE_VERSION=24.14.1
FROM node:${NODE_VERSION}-slim

ARG CLAUDE_CODE_VERSION=2.1.334
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
  && npm cache clean --force

WORKDIR /bridge
RUN echo '{ "type": "module", "private": true }' > package.json
COPY bridge.js serve.js ./

# claude answers and does nothing else: no updates, no telemetry
ENV DISABLE_AUTOUPDATER=1 \
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
USER node
EXPOSE 8790
# all interfaces, in here: publish the port on the host's 127.0.0.1 only
ENTRYPOINT ["node", "serve.js", "--host", "0.0.0.0", "--port", "8790"]
