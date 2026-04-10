/**
 * Production-quality Cursor → Z.AI GLM proxy.
 *
 * Goals:
 * - Preserve current working functionality
 * - Accept API key via CLI arg, env var, or interactive prompt
 * - Support /v1/chat/completions and /v1/responses
 * - Log all incoming requests without leaking secrets
 */

const express = require('express');
const fetch = require('node-fetch');
const readline = require('readline');

const DEFAULT_PORT = 4001;
const DEFAULT_ZAI_BASE_URL = 'https://api.z.ai/api/coding/paas/v4';

const REDACTED_HEADERS = new Set(['authorization', 'x-api-key']);

const redactHeaders = (headers = {}) => {
  const sanitized = {};
  Object.keys(headers).forEach((key) => {
    if (REDACTED_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = '***';
      return;
    }
    sanitized[key] = headers[key];
  });
  return sanitized;
};

const logRequest = (req, debugEnabled) => {
  if (!debugEnabled) {
    return;
  }
  console.log('--- Incoming request ---');
  console.log(`Path: ${req.method} ${req.path}`);
  console.log(`Headers: ${JSON.stringify(redactHeaders(req.headers))}`);
  console.log(`Body keys: ${JSON.stringify(Object.keys(req.body || {}))}`);
  console.log('------------------------');
};

const parseArgs = () => {
  const args = process.argv.slice(2);
  const config = {
    apiKey: null,
    prompt: false,
    debug: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--api-key' || arg === '-k') {
      config.apiKey = args[i + 1];
      i += 1;
      continue;
    }
    if (arg === '--prompt') {
      config.prompt = true;
    }
    if (arg === '--debug') {
      config.debug = true;
    }
  }

  return config;
};

const promptForApiKey = async () => {
  if (!process.stdin.isTTY) {
    return null;
  }

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  const apiKey = await new Promise((resolve) => {
    rl.question('Enter Z.AI API key: ', (answer) => resolve(answer.trim()));
  });

  rl.close();
  return apiKey || null;
};

const resolveApiKey = async () => {
  const args = parseArgs();
  if (args.apiKey) {
    return args.apiKey;
  }

  if (process.env.ZAI_API_KEY) {
    return process.env.ZAI_API_KEY;
  }

  if (args.prompt) {
    return promptForApiKey();
  }

  return null;
};

const cleanRequestBody = (body) => {
  const cleaned = { ...body };

  delete cleaned.cache_control;
  delete cleaned.cache_control_prompts;
  delete cleaned.thinking;
  delete cleaned.reasoning_effort;
  delete cleaned.extended_thinking;
  delete cleaned.budget_tokens;
  delete cleaned.metadata;
  delete cleaned.stream_options;

  cleaned.stream = false;
  return cleaned;
};

const transformToolResults = (messages) => {
  return messages.map((msg) => {
    if (msg.role === 'tool') {
      let content = msg.content;

      if (typeof content === 'object') {
        content = JSON.stringify(content);
      } else if (Array.isArray(content)) {
        const toolResult = content.find((c) => c.type === 'tool_result');
        if (toolResult) {
          return {
            role: 'tool',
            content: JSON.stringify(toolResult.content?.[0]?.text || toolResult.content || ''),
            tool_call_id: toolResult.tool_use_id || msg.tool_call_id,
          };
        }
        content = JSON.stringify(content);
      } else if (typeof content !== 'string') {
        content = JSON.stringify(content);
      }

      return {
        role: 'tool',
        content,
        tool_call_id: msg.tool_call_id,
      };
    }

    if (msg.role === 'user' && Array.isArray(msg.content)) {
      const toolResult = msg.content.find((c) => c.type === 'tool_result');
      if (toolResult) {
        return {
          role: 'tool',
          content: JSON.stringify(toolResult.content?.[0]?.text || ''),
          tool_call_id: toolResult.tool_use_id,
        };
      }
    }

    return msg;
  });
};

const transformTools = (tools) => {
  if (!Array.isArray(tools)) return tools;

  return tools.map((tool) => {
    if (tool.function) {
      return tool;
    }

    if (tool.name) {
      return {
        type: 'function',
        function: tool,
      };
    }

    return tool;
  });
};

const normalizeMessagesFromResponses = (body) => {
  if (Array.isArray(body?.messages)) {
    return body.messages;
  }

  if (Array.isArray(body?.input)) {
    if (body.input.length > 0 && body.input[0]?.role) {
      return body.input;
    }

    const combinedText = body.input
      .map((item) => item?.text || item?.content || '')
      .filter(Boolean)
      .join('\n');

    return [{ role: 'user', content: combinedText }];
  }

  if (typeof body?.input === 'string') {
    return [{ role: 'user', content: body.input }];
  }

  return [];
};

const buildApp = (apiKey, debugEnabled) => {
  const app = express();
  app.use(express.json({ limit: '50mb' }));

  const port = Number(process.env.PORT || DEFAULT_PORT);
  const baseUrl = process.env.ZAI_BASE_URL || DEFAULT_ZAI_BASE_URL;

  const handleChatCompletions = async (req, res) => {
    try {
      logRequest(req, debugEnabled);

      const body = cleanRequestBody(req.body);
      const transformedMessages = transformToolResults(body.messages || []);
      const transformedTools = body.tools ? transformTools(body.tools) : undefined;

      const glmRequest = {
        model: body.model || 'glm-5',
        messages: transformedMessages,
        ...(transformedTools && { tools: transformedTools }),
        ...(body.tool_choice && { tool_choice: body.tool_choice }),
      };

      console.log('Forwarding to Z.AI GLM endpoint...');

      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(glmRequest),
      });

      if (!response.ok) {
        const errorText = await response.text();
        console.error('Z.AI API error:', response.status, errorText);
        throw new Error(`Z.AI API returned ${response.status}: ${errorText}`);
      }

      const data = await response.json();
      console.log('Received response from Z.AI');

      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');

      const message = data?.choices?.[0]?.message;

      if (message?.content) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { content: message.content } }],
          })}\n\n`,
        );
      }

      if (Array.isArray(message?.tool_calls) && message.tool_calls.length > 0) {
        res.write(
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: message.tool_calls } }],
          })}\n\n`,
        );
      }

      res.write('data: [DONE]\n\n');
      res.end();
    } catch (err) {
      console.error('Proxy error:', err);
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.write(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: `Proxy error: ${err.message}` } }],
        })}\n\n`,
      );
      res.write('data: [DONE]\n\n');
      res.end();
    }
  };

  app.post('/v1/chat/completions', handleChatCompletions);

  app.post('/v1/responses', async (req, res) => {
    const body = cleanRequestBody(req.body);
    const normalizedMessages = normalizeMessagesFromResponses(body);
    req.body = {
      ...body,
      messages: normalizedMessages,
    };
    return handleChatCompletions(req, res);
  });

  app.get('/healthz', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.all('*', (req, res) => {
    logRequest(req, debugEnabled);
    res.status(404).json({
      error: 'NOT_FOUND',
      message: `Route not handled: ${req.method} ${req.path}`,
    });
  });

  return { app, port, baseUrl };
};

const start = async () => {
  const args = parseArgs();
  const debugEnabled = Boolean(args.debug || process.env.DEBUG);
  const apiKey = await resolveApiKey();
  if (!apiKey) {
    console.error('❌ Missing Z.AI API key.');
    console.error('Provide via:');
    console.error('  - CLI: node proxy.js --api-key YOUR_KEY');
    console.error('  - Env: ZAI_API_KEY=YOUR_KEY node proxy.js');
    console.error('  - Prompt: node proxy.js --prompt');
    process.exit(1);
  }

  const { app, port, baseUrl } = buildApp(apiKey, debugEnabled);

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`🚀 GLM Cursor proxy running on http://0.0.0.0:${port}`);
    console.log(`🎯 Forwarding to: ${baseUrl}`);
    console.log('\n⚙️  Configuration:');
    console.log(`   - Override Cursor URL: http://0.0.0.0:${port}/v1/chat/completions`);
    console.log('   - API Key: *** (provided securely)');
    console.log(`   - Z.AI Base URL: ${baseUrl}`);
    console.log('\n📝 Next steps:');
    console.log('   1. Run: cloudflared tunnel --url http://0.0.0.0:' + port);
    console.log('   2. Update Cursor: Override OpenAI Base URL → https://<your-tunnel>/v1');
    console.log('   3. Model Name: GLM 5 or GLM 5.1');
    console.log(`   4. Debug logging: ${debugEnabled ? 'on' : 'off'}`);
    console.log('\n✅ Ready! Proxy is live.\n');
  });

  server.on('error', (error) => {
    console.error('❌ Server error:', error);
  });
};

start();
