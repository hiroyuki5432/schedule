# 「AI に相談」で CLI を動かす専用コンテナ。backend の秘密やファイルは持たない。
FROM node:22-slim
# ASSIST_CLI=copilot なら Copilot CLI を入れる。版を固定したいときは ASSIST_NPM で指定。
ARG ASSIST_CLI=claude
ARG ASSIST_NPM=
RUN apt-get update && apt-get install -y --no-install-recommends python3 ca-certificates \
 && rm -rf /var/lib/apt/lists/* && pkg="${ASSIST_NPM}" \
 && if [ -z "$pkg" ]; then case "$ASSIST_CLI" in copilot) pkg=@github/copilot ;; *) pkg=@anthropic-ai/claude-code ;; esac; fi \
 && npm install -g "$pkg"
COPY . /opt/app/assist
ENV PYTHONPATH=/opt/app
USER node
WORKDIR /tmp
CMD ["python3", "-m", "assist.receiver"]
