#!/usr/bin/env bash
# OALink 一键启动脚本（Linux / macOS）
# 首次运行会从 .env.example 生成 .env；填好密钥后重新运行即可在后台启动并等待健康检查通过。
set -euo pipefail
cd "$(dirname "$0")"

if [ ! -f .env ]; then
    cp .env.example .env
    echo "已创建 .env（来自 .env.example）。"
    echo "请先编辑 .env，填入 OPENAI_BASE_URL / OPENAI_API_KEY / OPENAI_MODEL，然后重新运行本脚本。"
    exit 1
fi

command -v node >/dev/null 2>&1 || { echo "未找到 Node.js，请先安装 Node.js 20+：https://nodejs.org/"; exit 1; }
major=$(node -p 'process.versions.node.split(".")[0]')
[ "$major" -ge 20 ] || { echo "当前 Node.js 版本为 $(node --version)，需要 20 或更高版本。"; exit 1; }

# 读取 .env 中的端口（去掉可能存在的 CR，避免在 Windows 上编辑过的 .env 解析出错）
env_get() { grep -E "^[[:space:]]*$1[[:space:]]*=" .env | tail -1 | cut -d= -f2- | tr -d ' \r' || true; }
port=$(env_get OALINK_PORT)
port=${port:-8787}
url="http://127.0.0.1:${port}/healthz"

healthy() { curl -fsS --max-time 2 "$url" 2>/dev/null | grep -q '"status"[[:space:]]*:[[:space:]]*"ok"'; }

if healthy; then
    echo "OALink 已在运行: http://127.0.0.1:${port}"
    exit 0
fi

if [ "$(env_get OPENAI_API_KEY)" = "sk-your-upstream-key" ]; then
    echo "提示：.env 中的 OPENAI_API_KEY 仍是示例占位符，请确认已填入真实密钥。"
fi

mkdir -p logs
nohup node --env-file=.env oalink.mjs >> logs/oalink.out.log 2>> logs/oalink.err.log &
pid=$!

for _ in $(seq 1 30); do
    sleep 0.5
    if healthy; then
        echo "OALink 已启动: http://127.0.0.1:${port} (pid ${pid})"
        tail -n 2 logs/oalink.out.log 2>/dev/null || true
        echo "日志: logs/oalink.out.log / logs/oalink.err.log"
        exit 0
    fi
done

echo "OALink 启动失败，错误日志如下:"
tail -n 20 logs/oalink.err.log 2>/dev/null || true
exit 1
