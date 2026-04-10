#!/bin/bash

set -e

PROXY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${GLM_PROXY_PORT:-4001}"

echo "🚀 Starting GLM Cursor Proxy (Production)"
echo "========================================="
echo ""

cd "$PROXY_DIR"

if [ ! -d "$PROXY_DIR/node_modules" ]; then
  echo "📦 Installing dependencies..."
  npm install
fi

echo ""
echo "🔐 Provide Z.AI API key:"
echo "1) Paste when prompted (recommended)"
echo "2) Or pass via CLI: node proxy.js --api-key <key>"
echo ""

read -r -s -p "Enter Z.AI API key: " ZAI_KEY
echo ""

if [ -z "$ZAI_KEY" ]; then
  echo "❌ API key required. Exiting."
  exit 1
fi

echo "✅ Starting proxy on port $PORT..."
PORT="$PORT" node proxy.js --api-key "$ZAI_KEY"
