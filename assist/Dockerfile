# 「AI に相談」で CLI を動かす専用コンテナ。backend の秘密やファイルは持たない。
FROM node:22-slim
ARG ASSIST_NPM=@anthropic-ai/claude-code
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/* && npm install -g ${ASSIST_NPM}
COPY . /opt/app/assist
ENV PYTHONPATH=/opt/app
USER node
WORKDIR /tmp
CMD ["python3", "-m", "assist.receiver"]
